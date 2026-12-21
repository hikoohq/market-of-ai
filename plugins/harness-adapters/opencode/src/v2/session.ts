import { randomUUID } from "node:crypto";
import {
  HARNESS_STEER_REASONS, VortexError, conflict, invalidArgument, isVortexError, notSupported, timeoutError, unavailable,
  type HarnessHistoryOptions, type HarnessNativeCommand, type HarnessReadHistoryOptions, type HarnessSendOptions, type HarnessSession,
  type HarnessSessionStatus, type HarnessSteerOptions, type HarnessSteerResult, type HarnessTurnEvent, type HarnessTurnResult,
} from "@hikoo-core/ai-law-contracts";
import { acpCommandsUpdate, createActivityWatchdog, DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS, readAcpPermissionOptions,
  type AcpSessionOpenOptions, type ActivityWatchdog } from "@hikoo-core/ai-tide-core/adapter";
import { asRecord, asString, OPENCODE_TARGET_ID } from "../shared.js";
import type { OpenCodeAcpConnection } from "./connection.js";
import { exportOpenCodeV2Turn, readOpenCodeV2History } from "./history.js";
import { readOpenCodeTurnEvidence } from "./turn-evidence.js";
import { OpenCodeAcpTurn } from "./transcript.js";
import { openCodeSessionSize } from "../file-size.js";

type Turn = {
  messageId: string;
  stream: OpenCodeAcpTurn;
  response: Promise<unknown>;
  finished: Promise<void>;
  submitted: boolean;
  toolCallNames: Map<string, string>;
  watchdog?: ActivityWatchdog;
  cancellation?: Promise<void>;
};

const turnEnded = { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED } as const;
const prompt = (text: string) => [{ type: "text", text }];
const completeStops = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal"]);

export class OpenCodeAcpSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = OPENCODE_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private activeTurn?: Turn;
  private closing?: Promise<void>;
  private servedModel?: string;

  constructor(
    private readonly connection: OpenCodeAcpConnection,
    readonly nativeSessionId: string,
    private readonly historyOptions: HarnessReadHistoryOptions,
    configOptions: unknown,
    private readonly sizeEnv: Record<string, string>,
    private commands?: readonly HarnessNativeCommand[],
    permissions: Pick<AcpSessionOpenOptions, "permissionPolicy" | "approvePermissionOnce"> = {},
    private readonly idleTimeoutMs = DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS,
  ) {
    this.updateModel(configOptions);
    connection.peer.onNotification("session/update", params => {
      if (params.sessionId !== this.nativeSessionId) return;
      const update = asRecord(params.update);
      if (!update || !asString(update.sessionUpdate)) return;
      if (!this.activeTurn?.cancellation && !this.closing) this.activeTurn?.watchdog?.touch();
      if (update.sessionUpdate === "config_option_update") this.updateModel(update.configOptions);
      const commands = acpCommandsUpdate(update);
      if (commands) {
        this.commands = commands;
        this.emit({ type: "commands", commands });
      }
      const names = this.activeTurn?.toolCallNames;
      if (names && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
        const id = asString(update.toolCallId);
        const name = id && (asString(update.name) ?? asString(asRecord(update._meta)?.toolName) ?? names.get(id) ?? asString(update.title));
        if (id && name) names.set(id, name);
      }
      this.activeTurn?.stream.update(update);
    });
    connection.peer.onRequest("session/request_permission", params => {
      const turn = this.activeTurn;
      if (!turn?.submitted || turn.cancellation || this.closing || (params.sessionId != null && params.sessionId !== this.nativeSessionId)) {
        return { outcome: { outcome: "cancelled" } };
      }
      const options = readAcpPermissionOptions(params.options);
      if (!options.length) return { outcome: { outcome: "cancelled" } };
      if (params.sessionId === this.nativeSessionId) turn.watchdog?.touch();
      const call = asRecord(params.toolCall);
      const callId = asString(call?.toolCallId);
      const trackedName = callId ? turn.toolCallNames.get(callId) : undefined;
      const enriched = call && trackedName && !asString(call.name) ? { ...params, toolCall: { ...call, name: trackedName } } : params;
      const allowed = permissions.permissionPolicy === "allow-once" || permissions.approvePermissionOnce?.(enriched) === true;
      const optionId = options.find(option => option.kind === (allowed ? "allow_once" : "reject_once"))?.optionId;
      if (!allowed || !optionId) {
        this.emit({ type: "notice", messageId: turn.messageId, level: "warn",
          text: "OpenCode requested a tool permission that could not be approved in this session." });
      }
      return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
    });
    connection.peer.onClose(error => {
      const turn = this.activeTurn;
      turn?.watchdog?.clear();
      const reason = this.closing ? undefined : [error?.message ?? "OpenCode ACP disconnected.", connection.failureContext()].filter(Boolean).join(" ");
      const closed = () => {
        this.emit({ type: "session-closed", reason });
        this.listeners.clear();
      };
      if (turn) void turn.finished.then(closed);
      else closed();
    });
  }

  async fileSize(): Promise<number | null> {
    if (this.closing || this.connection.peer.isClosed) return null;
    const size = await openCodeSessionSize(this.sizeEnv, this.nativeSessionId, 2);
    return this.closing || this.connection.peer.isClosed ? null : size;
  }

  private updateModel(options: unknown) {
    if (!Array.isArray(options)) return;
    const model = asString(options.map(asRecord).find(option => option?.id === "model")?.currentValue);
    if (model) this.servedModel = model.slice(model.indexOf("/") + 1);
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.connection.peer.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    return { state, nativeSessionId: this.nativeSessionId, ...(this.commands && { availableCommands: this.commands }) };
  }

  async invokeCommand(name: string, args = "", options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    const trimmed = args.trim();
    if (name === "compact") {
      if (trimmed) throw invalidArgument("OpenCode /compact does not accept arguments.");
      return this.send("/compact", options);
    }
    // A project command can arrive through the version-neutral RPC entry point before the ACP picker refreshes.
    const command = this.commands?.find(command => command.name === name);
    if (!command) throw notSupported("Unknown OpenCode native command.");
    return this.send(`/${command.name}${trimmed ? ` ${trimmed}` : ""}`, options);
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (this.activeTurn) throw conflict("OpenCode session already has an active turn.");
    if (this.closing || this.connection.peer.isClosed) {
      throw unavailable("消息没发出，因为 OpenCode 服务已退出。请先重启该成员或会话，再重新发送。", {
        code: "PROCESS_EXITED",
        engineName: "OpenCode",
        deliveryUncertain: false,
      });
    }
    const messageId = options.messageId ?? randomUUID();
    const stream = new OpenCodeAcpTurn(messageId, event => this.emit(event));
    const before = exportOpenCodeV2Turn(this.historyOptions).catch(() => undefined);
    let finish!: () => void;
    const turn: Turn = {
      messageId, stream, submitted: false, toolCallNames: new Map(),
      finished: new Promise<void>(resolve => { finish = resolve; }),
      response: before.then(() => {
        if (turn.cancellation || this.closing || options.signal?.aborted) return { stopReason: "cancelled" };
        turn.submitted = true;
        const request = this.connection.peer.call("session/prompt", {
          sessionId: this.nativeSessionId, prompt: prompt(text.trim()),
        }, 0);
        const idle = new Promise<never>((_, reject) => {
          turn.watchdog = createActivityWatchdog(this.idleTimeoutMs, () => reject(timeoutError(
            `OpenCode ACP prompt timed out after ${this.idleTimeoutMs} ms without session activity.`, { method: "session/prompt" },
          )));
        });
        return Promise.race([request, idle]).finally(() => turn.watchdog?.clear());
      }),
    };
    this.activeTurn = turn;
    const onAbort = () => { void this.interrupt().catch(() => {}); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const readEvidence = async (allowIncomplete: boolean) => {
      const prior = turn.submitted ? await before : undefined;
      if (prior) return readOpenCodeTurnEvidence(prior, await exportOpenCodeV2Turn(this.historyOptions).catch(() => undefined),
        text.trim(), { allowIncomplete });
    };
    const fail = (error: string, evidence: Awaited<ReturnType<typeof readEvidence>>) => {
      this.emit({ type: "turn-failed", messageId, error,
        ...(evidence?.turnUsage && { turnUsage: evidence.turnUsage, nativeSessionId: this.nativeSessionId,
          nativeTurnId: evidence.nativeTurnId, servedModel: this.servedModel }) });
    };
    try {
      this.emit({ type: "turn-started", messageId });
      const response = asRecord(await turn.response);
      const reason = asString(response?.stopReason);
      const error = reason === "cancelled" ? "Turn interrupted." :
        !reason || !completeStops.has(reason) ? "OpenCode did not report a completed turn." : undefined;
      const evidence = await readEvidence(Boolean(error));
      const result: HarnessTurnResult = {
        messageId, nativeSessionId: this.nativeSessionId, accepted: true, complete: !error,
        text: stream.text.join("") || undefined, servedModel: this.servedModel, ...evidence, ...(error ? { error } : {}),
      };
      if (error) fail(error, evidence);
      else this.emit({ type: "turn-completed", result });
      return result;
    } catch (error) {
      const wrapped = isVortexError(error)
        ? new VortexError(error.code, error.message, {
          ...error.details,
          ...(turn.submitted
            ? error.details?.deliveryUncertain === false
              ? {}
              : { ...(error.details?.code == null && { code: "DELIVERY_UNVERIFIED" }), engineName: "OpenCode", deliveryUncertain: true }
            : { deliveryUncertain: false }),
        })
        : unavailable(
          turn.submitted
            ? "OpenCode 没有返回确认，暂时无法判断消息是否送达。请先查看 OpenCode 会话记录，确认没收到再重发。"
            : "消息没发出，OpenCode 服务未能接收请求。请先检查或重启该成员，再重新发送。",
          turn.submitted
            ? { code: "DELIVERY_UNVERIFIED", engineName: "OpenCode", deliveryUncertain: true }
            : { deliveryUncertain: false },
        );
      if ((error as { code?: string })?.code === "TIMEOUT") await this.connection.stop().catch(() => undefined);
      fail(wrapped.message, await readEvidence(true));
      throw wrapped;
    } finally {
      turn.watchdog?.clear();
      options.signal?.removeEventListener("abort", onAbort);
      this.activeTurn = undefined;
      finish();
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (!this.activeTurn?.submitted || this.activeTurn.cancellation || this.closing || this.connection.peer.isClosed) return turnEnded;
    if (!this.connection.steering) return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.STATE_UNKNOWN };
    try {
      const result = asRecord(await this.connection.peer.call("_session/steering", { sessionId: this.nativeSessionId, prompt: prompt(text.trim()) }));
      if (result?.outcome === "injected") return { accepted: true, mode: "native" };
      if (result?.outcome === "promptRequired") return turnEnded;
    } catch (error) {
      if ((error as { code?: string })?.code === "NOT_SUPPORTED") {
        return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.STATE_UNKNOWN };
      }
    }
    return { accepted: false, outcome: "unverified", reason: HARNESS_STEER_REASONS.UNVERIFIED };
  }

  async interrupt() {
    const turn = this.activeTurn;
    if (!turn || this.closing || this.connection.peer.isClosed) return;
    return turn.cancellation ??= this.cancelTurn(turn);
  }

  private async cancelTurn(turn: Turn) {
    turn.watchdog?.clear();
    if (turn.submitted) this.connection.peer.notify("session/cancel", { sessionId: this.nativeSessionId });
    let timer: NodeJS.Timeout | undefined;
    try {
      // A rejected prompt still ended the in-flight turn. send() reports the prompt's own error.
      await Promise.race([turn.response.catch(() => undefined), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError("OpenCode did not acknowledge the interruption.")), 5_000);
        timer.unref();
      })]);
    } catch (error) {
      await this.connection.stop();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  history(options: HarnessHistoryOptions = {}) {
    return readOpenCodeV2History({ ...this.historyOptions, ...options, nativeSessionId: this.nativeSessionId });
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close() {
    return this.closing ??= this.closeConnection();
  }

  private async closeConnection() {
    const turn = this.activeTurn;
    turn?.watchdog?.clear();
    const { peer, closeSession, stop } = this.connection;
    try {
      if (!peer.isClosed && closeSession) await peer.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
    } catch {
      // Always release the owned process, including a hung ACP server.
    } finally {
      await stop();
      await turn?.finished;
    }
  }

  private emit(event: HarnessTurnEvent) {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* A subscriber cannot break the session. */ }
    }
  }
}
