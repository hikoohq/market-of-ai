import { randomUUID } from "node:crypto";
import {
  HARNESS_STEER_REASONS, conflict, failedPrecondition, invalidArgument, isVortexError, timeoutError, unavailable,
  type HarnessHistoryOptions, type HarnessLaunchPlan,
  type HarnessMessage, type HarnessMessagePart, type HarnessNativeCommand, type HarnessSendOptions,
  type HarnessSession, type HarnessSessionMetrics, type HarnessSessionStatus, type HarnessSteerOptions,
  type HarnessSteerResult, type HarnessTurnEvent, type HarnessTurnResult,
} from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer, LineTransport, spawnOwned, stopOwned } from "@hikoo-core/ai-tide-core";
import {
  acpCommandsUpdate, buildSessionMetrics, extractAcpPromptUsage, extractAcpUsageUpdate, extractServedModel,
  cachedFileSize, createActivityWatchdog, DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS, mergeSessionMetrics, pageHistory, readAcpPermissionOptions,
  type AcpSessionOpenOptions, type AcpUsageUpdate, type ActivityWatchdog,
} from "@hikoo-core/ai-tide-core/adapter";
import { asRecord, asString, KIMI_TARGET_ID } from "./shared.js";

const METRICS_THROTTLE_MS = 500;

function stripSpeed(metrics: HarnessSessionMetrics | undefined): HarnessSessionMetrics | undefined {
  if (!metrics || (metrics.tokensPerSec === undefined && metrics.speedBasis === undefined)) return metrics;
  const { tokensPerSec: _t, speedBasis: _b, ...rest } = metrics;
  return rest.model !== undefined || rest.contextUsedTokens !== undefined || rest.contextWindowTokens !== undefined ? rest : undefined;
}

type ToolPart = Extract<HarnessMessagePart, { type: "tool" }>;

function displayValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : value === undefined ? undefined : JSON.stringify(value);
}

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") return content || undefined;
  if (!Array.isArray(content)) return undefined;
  return content.flatMap((item) => {
    const block = asRecord(item);
    const inner = asRecord(block?.content) ?? block;
    return typeof inner?.text === "string" ? [inner.text] : [];
  }).join("\n") || undefined;
}

function toolStatus(status: unknown): ToolPart["status"] {
  switch (status) {
    case "streaming":
    case "pending": return "pending";
    case "running":
    case "in_progress": return "running";
    case "completed": return "completed";
    case "failed":
    case "error": return "error";
    default: return undefined;
  }
}

export interface KimiAcpConnection {
  peer: JsonRpcPeer;
  agentCapabilities?: Record<string, unknown>;
  closeSession: boolean;
  stop(): Promise<void>;
}

export async function connectKimiAcp(plan: HarnessLaunchPlan, timeoutMs: number): Promise<KimiAcpConnection> {
  const child = await spawnOwned(plan.command, plan.args, { cwd: plan.cwd, env: plan.env, stdio: ["pipe", "pipe", "pipe"] });
  let stopped: Promise<void> | undefined;
  const stopChild = () => stopped ??= stopOwned(child).then(() => undefined);
  if (!child.stdout || !child.stdin) {
    await stopChild();
    throw unavailable("Kimi ACP did not open its stdio pipes.");
  }
  const peer = new JsonRpcPeer(new LineTransport({ input: child.stdout, output: child.stdin }), { defaultTimeoutMs: timeoutMs });
  const stop = () => {
    peer.close();
    return stopChild();
  };
  peer.onClose(() => void stopChild());
  child.once("error", () => peer.close());
  child.once("exit", () => peer.close());
  try {
    const info = asRecord(await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} }));
    if (info?.protocolVersion !== 1) throw unavailable("Kimi did not negotiate ACP protocol version 1.");
    const capabilities = asRecord(info.agentCapabilities);
    const sessionCaps = asRecord(capabilities?.sessionCapabilities);
    return { peer, agentCapabilities: capabilities ?? undefined, stop, closeSession: asRecord(sessionCaps?.close) !== null };
  } catch (error) {
    await stop();
    throw error;
  }
}

export class KimiAcpSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = KIMI_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly transcript: HarnessMessage[] = [];
  private activeTurn?: {
    messageId: string;
    text: string[];
    tools: Map<string, ToolPart>;
    toolCallNames: Map<string, string>;
    response: Promise<unknown>;
    watchdog: ActivityWatchdog;
    cancellation?: Promise<void>;
    firstDeltaAt?: number;
    lastDeltaAt?: number;
    sawUsageUpdate?: boolean;
  };
  private closing?: Promise<void>;
  private servedModel?: string;
  private nativeContextWindow?: number;
  private lastMetrics?: HarnessSessionMetrics;
  private lastMetricsEmitAt = 0;
  private metricsDirty = false;
  private metricsTimer?: NodeJS.Timeout;
  private metricsPendingMessageId?: string;
  private commands?: readonly HarnessNativeCommand[];
  private readonly approvePermissionOnce?: (params: Record<string, unknown>) => boolean;
  private readonly idleTimeoutMs: number;
  private readonly cleanup?: () => Promise<void>;
  private cleanupOnce?: Promise<void>;
  private readonly readFileSize: () => Promise<number | null>;
  private firstTurnSystemPrompt?: string;

  constructor(
    private readonly connection: KimiAcpConnection,
    readonly nativeSessionId: string,
    options?: {
      model?: string;
      firstTurnSystemPrompt?: string;
      configOptions?: unknown;
      initialUsage?: AcpUsageUpdate;
      initialCommands?: readonly HarnessNativeCommand[];
      idleTimeoutMs?: number;
      permissionPolicy?: AcpSessionOpenOptions["permissionPolicy"];
      approvePermissionOnce?: (params: Record<string, unknown>) => boolean;
      cleanup?: () => Promise<void>;
      locateFile?: () => Promise<string | undefined>;
    },
  ) {
    this.approvePermissionOnce = options?.approvePermissionOnce;
    this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS;
    this.cleanup = options?.cleanup;
    this.readFileSize = cachedFileSize(() => options?.locateFile?.() ?? Promise.resolve(undefined));
    this.servedModel = options?.model;
    this.firstTurnSystemPrompt = options?.firstTurnSystemPrompt;
    this.commands = options?.initialCommands;
    this.updateModel(options?.configOptions);
    if (options?.initialUsage) {
      if (options.initialUsage.contextWindowTokens !== undefined) this.nativeContextWindow = options.initialUsage.contextWindowTokens;
      this.lastMetrics = buildSessionMetrics({ model: this.servedModel, ...options.initialUsage });
    }
    connection.peer.onNotification("session/update", (params) => {
      if (params.sessionId !== this.nativeSessionId) return;
      const update = asRecord(params.update);
      const type = asString(update?.sessionUpdate);
      if (!update || !type) return;
      if (!this.activeTurn?.cancellation && !this.closing) this.activeTurn?.watchdog.touch();
      const commands = acpCommandsUpdate(update);
      if (commands) {
        this.commands = commands;
        this.emit({ type: "commands", commands });
        return;
      }
      if (type === "config_option_update") {
        this.updateModel(update.configOptions);
        return;
      }
      if (type === "usage_update") {
        const extracted = extractAcpUsageUpdate(update);
        if (extracted) {
          if (this.activeTurn) this.activeTurn.sawUsageUpdate = true;
          if (extracted.contextWindowTokens !== undefined) this.nativeContextWindow = extracted.contextWindowTokens;
          const window = extracted.contextWindowTokens ?? this.nativeContextWindow;
          const patch = buildSessionMetrics({
            model: this.servedModel,
            ...extracted,
            contextWindowTokens: window,
          });
          this.lastMetrics = mergeSessionMetrics(this.lastMetrics, patch, window !== undefined ? "native" : "static");
          this.scheduleMetricsEmit(this.activeTurn?.messageId);
        }
        return;
      }
      if (!this.activeTurn) return;
      if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
        const content = asRecord(update.content);
        if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return;
        const now = Date.now();
        if (this.activeTurn.firstDeltaAt === undefined) this.activeTurn.firstDeltaAt = now;
        this.activeTurn.lastDeltaAt = now;
        if (type === "agent_message_chunk") this.activeTurn.text.push(content.text);
        this.emit({
          type: type === "agent_message_chunk" ? "text-delta" : "reasoning-delta",
          messageId: this.activeTurn.messageId,
          delta: content.text,
        });
      } else if (type === "tool_call" || type === "tool_call_update") {
        const callId = asString(update.toolCallId);
        if (!callId) return;
        const name = asString(update.name) ?? asString(asRecord(update._meta)?.toolName) ??
          this.activeTurn.toolCallNames.get(callId) ?? asString(update.title);
        if (name) this.activeTurn.toolCallNames.set(callId, name);
        const prev = this.activeTurn.tools.get(callId);
        const tool: ToolPart = {
          type: "tool",
          callId,
          name: asString(update.name) ?? prev?.name ?? asString(update.kind) ?? "tool",
          title: asString(update.title) ?? prev?.title,
          status: toolStatus(update.status) ?? prev?.status ?? "pending",
          input: displayValue(update.rawInput) ?? prev?.input,
          output: contentText(update.content) ?? displayValue(update.rawOutput) ?? prev?.output,
        };
        this.activeTurn.tools.set(callId, tool);
        const { type: _t, ...fields } = tool;
        this.emit({ ...fields, type: "tool-update", messageId: this.activeTurn.messageId, status: tool.status ?? "pending" });
      }
    });
    connection.peer.onRequest("session/request_permission", (params) => {
      const turn = this.activeTurn;
      if (!turn || turn.cancellation || this.closing || (params.sessionId != null && params.sessionId !== this.nativeSessionId)) {
        return { outcome: { outcome: "cancelled" } };
      }
      const choices = readAcpPermissionOptions(params.options);
      if (!choices.length) return { outcome: { outcome: "cancelled" } };
      if (params.sessionId === this.nativeSessionId) turn.watchdog.touch();
      const call = asRecord(params.toolCall);
      const callId = asString(call?.toolCallId);
      const trackedName = callId ? turn.toolCallNames.get(callId) : undefined;
      const enriched = call && trackedName && !asString(call.name) ? { ...params, toolCall: { ...call, name: trackedName } } : params;
      const allow = options?.permissionPolicy === "allow-once" || this.approvePermissionOnce?.(enriched) === true;
      const optionId = choices.find(choice => choice.kind === (allow ? "allow_once" : "reject_once"))?.optionId;
      return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
    });
    connection.peer.onClose((error) => {
      this.activeTurn?.watchdog.clear();
      this.flushMetrics();
      void this.runCleanup();
      this.emit({ type: "session-closed", reason: this.closing ? undefined : error?.message ?? "Kimi ACP disconnected." });
      this.listeners.clear();
    });
  }

  private clearMetricsThrottle(): void {
    this.metricsDirty = false;
    this.metricsPendingMessageId = undefined;
    if (this.metricsTimer) {
      clearTimeout(this.metricsTimer);
      this.metricsTimer = undefined;
    }
  }

  private flushMetrics(): void {
    if (!this.metricsDirty || !this.lastMetrics) {
      this.clearMetricsThrottle();
      return;
    }
    const messageId = this.activeTurn?.messageId ?? this.metricsPendingMessageId;
    this.clearMetricsThrottle();
    this.lastMetricsEmitAt = Date.now();
    this.emit({ type: "metrics", messageId, metrics: this.lastMetrics });
  }

  private scheduleMetricsEmit(messageId?: string): void {
    if (!this.lastMetrics) return;
    this.metricsDirty = true;
    this.metricsPendingMessageId = messageId;
    const elapsed = Date.now() - this.lastMetricsEmitAt;
    if (elapsed >= METRICS_THROTTLE_MS) {
      this.flushMetrics();
    } else if (!this.metricsTimer) {
      this.metricsTimer = setTimeout(() => {
        this.metricsTimer = undefined;
        this.flushMetrics();
      }, METRICS_THROTTLE_MS - elapsed);
      this.metricsTimer.unref();
    }
  }

  private updateModel(options: unknown): void {
    if (!Array.isArray(options)) return;
    const raw = asString(options.map(asRecord).find((opt) => opt?.id === "model")?.currentValue);
    if (!raw) return;
    const next = extractServedModel(raw);
    if (next === this.servedModel) return;
    const switched = this.servedModel !== undefined;
    this.servedModel = next;
    this.nativeContextWindow = undefined;
    if (switched && this.lastMetrics) {
      this.clearMetricsThrottle();
      this.lastMetricsEmitAt = 0;
      this.lastMetrics = { model: next, updatedAt: new Date().toISOString() };
      this.emit({ type: "metrics", messageId: this.activeTurn?.messageId, metrics: this.lastMetrics });
    }
  }

  async fileSize(): Promise<number | null> {
    if (this.closing || this.connection.peer.isClosed) return null;
    const size = await this.readFileSize();
    return this.closing || this.connection.peer.isClosed ? null : size;
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.connection.peer.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    return { state, nativeSessionId: this.nativeSessionId, ...(this.lastMetrics && { metrics: this.lastMetrics }),
      ...(this.commands && { availableCommands: this.commands }) };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    const userText = text.trim();
    if (!userText) throw invalidArgument("Message text must not be empty.");
    if (this.activeTurn) throw conflict("Kimi session already has an active turn.");
    if (this.closing || this.connection.peer.isClosed) throw unavailable("Kimi session is closed.");
    if (this.firstTurnSystemPrompt && userText.startsWith("/")) {
      const name = userText.slice(1).split(/\s/u, 1)[0];
      const key = name.toLowerCase();
      if (this.commands?.some(command => command.name.toLowerCase() === key)) {
        throw failedPrecondition(`Kimi requires an initial regular message before running /${name}.`, { deliveryUncertain: false });
      }
    }

    const messageId = options.messageId ?? randomUUID();
    const prompt = this.firstTurnSystemPrompt ? `[System Instructions]\n${this.firstTurnSystemPrompt}\n\n${userText}` : userText;
    this.transcript.push({ id: `user-${messageId}`, role: "user", createdAt: new Date().toISOString(), parts: [{ type: "text", text: userText }] });
    const request = this.connection.peer.call("session/prompt", {
      sessionId: this.nativeSessionId,
      prompt: [{ type: "text", text: prompt }],
    }, 0);
    let rejectIdle!: (error: Error) => void;
    const idle = new Promise<never>((_, reject) => { rejectIdle = reject; });
    const watchdog = createActivityWatchdog(this.idleTimeoutMs, () => rejectIdle(timeoutError(
      `Kimi ACP prompt timed out after ${this.idleTimeoutMs} ms without session activity.`, { method: "session/prompt" },
    )));
    const turn: NonNullable<KimiAcpSession["activeTurn"]> = {
      messageId,
      text: [],
      tools: new Map<string, ToolPart>(),
      toolCallNames: new Map(),
      watchdog,
      response: Promise.race([request, idle]).finally(watchdog.clear),
    };
    this.activeTurn = turn;
    const onAbort = () => { void this.interrupt().catch(() => {}); };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.emit({ type: "turn-started", messageId });
      const res = asRecord(await turn.response);
      const reason = asString(res?.stopReason);
      const complete = reason === "end_turn" || reason === "max_tokens" || reason === "max_turn_requests" || reason === "refusal";
      if (complete || reason === "cancelled") this.firstTurnSystemPrompt = undefined;
      else if (this.firstTurnSystemPrompt) {
        await this.close().catch(() => undefined);
        throw unavailable("Kimi did not confirm the first prompt. Reopen the session before retrying.", { deliveryUncertain: true });
      }
      const reply = turn.text.join("") || undefined;
      if (reply) {
        this.transcript.push({ id: messageId, role: "assistant", createdAt: new Date().toISOString(), parts: [{ type: "text", text: reply }] });
      }
      const error = reason === "cancelled" ? "Turn interrupted." : !complete ? "Kimi did not report a completed turn." : undefined;
      if (!error) {
        const promptUsage = extractAcpPromptUsage(res);
        let patch: HarnessSessionMetrics | undefined;
        if (promptUsage) {
          if (promptUsage.contextWindowTokens !== undefined) this.nativeContextWindow = promptUsage.contextWindowTokens;
          const singleStep = turn.tools.size === 0;
          const durationMs = singleStep && turn.firstDeltaAt !== undefined && turn.lastDeltaAt !== undefined && turn.lastDeltaAt > turn.firstDeltaAt
            ? turn.lastDeltaAt - turn.firstDeltaAt
            : undefined;
          const useInputForContext = !turn.sawUsageUpdate && singleStep;
          const window = promptUsage.contextWindowTokens ?? this.nativeContextWindow;
          patch = buildSessionMetrics({
            model: this.servedModel,
            contextUsedTokens: promptUsage.contextUsedTokens,
            ...(useInputForContext ? {
              inputTokens: promptUsage.inputTokens,
              cacheReadTokens: promptUsage.cacheReadTokens,
              cacheWriteTokens: promptUsage.cacheWriteTokens,
              cacheAccounting: promptUsage.cacheAccounting,
            } : {}),
            contextWindowTokens: window,
            outputTokens: promptUsage.outputTokens,
            reasoningTokens: promptUsage.reasoningTokens,
            reasoningAccounting: promptUsage.reasoningAccounting,
            durationMs,
            speedBasis: durationMs !== undefined ? "stream" : undefined,
          });
          this.lastMetrics = mergeSessionMetrics(this.lastMetrics, patch, window !== undefined ? "native" : "static");
        }
        if (patch?.tokensPerSec === undefined) this.lastMetrics = stripSpeed(this.lastMetrics);
        this.clearMetricsThrottle();
      } else {
        this.flushMetrics();
      }
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: this.nativeSessionId,
        accepted: true,
        complete: !error,
        text: reply,
        ...(this.servedModel ? { servedModel: this.servedModel } : {}),
        ...(error ? { error } : this.lastMetrics ? { metrics: this.lastMetrics } : {}),
      };
      this.emit(error ? { type: "turn-failed", messageId, error } : { type: "turn-completed", result });
      return result;
    } catch (error) {
      const timedOut = isVortexError(error) && error.code === "TIMEOUT";
      if (!timedOut && (turn.firstDeltaAt !== undefined || turn.tools.size > 0)) {
        // Agent output confirms that the prompt reached the session even if the RPC later failed.
        this.firstTurnSystemPrompt = undefined;
      }
      this.flushMetrics();
      this.emit({ type: "turn-failed", messageId, error: error instanceof Error ? error.message : String(error) });
      if (timedOut) {
        await this.connection.stop();
        await this.runCleanup();
      }
      throw error;
    } finally {
      watchdog.clear();
      options.signal?.removeEventListener("abort", onAbort);
      this.activeTurn = undefined;
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    return {
      accepted: false,
      outcome: "not-sent",
      reason: this.activeTurn ? HARNESS_STEER_REASONS.STATE_UNKNOWN : HARNESS_STEER_REASONS.TURN_ENDED,
    };
  }

  async interrupt() {
    const turn = this.activeTurn;
    if (!turn || this.closing || this.connection.peer.isClosed) return;
    return turn.cancellation ??= (async () => {
      turn.watchdog.clear();
      this.connection.peer.notify("session/cancel", { sessionId: this.nativeSessionId });
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          turn.response.catch(() => undefined),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(timeoutError("Kimi did not acknowledge the interruption.")), 5_000);
            timer.unref();
          }),
        ]);
      } catch (error) {
        await this.connection.stop();
        throw error;
      } finally {
        clearTimeout(timer);
      }
    })();
  }

  async history(options: HarnessHistoryOptions = {}) {
    return pageHistory(this.transcript, options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private runCleanup() {
    return this.cleanupOnce ??= this.cleanup?.().catch(() => undefined) ?? Promise.resolve();
  }

  close() {
    this.activeTurn?.watchdog.clear();
    return this.closing ??= (async () => {
      try {
        if (!this.connection.peer.isClosed && this.connection.closeSession) {
          await this.connection.peer.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
        }
      } catch {}
      finally {
        await this.connection.stop();
        await this.runCleanup();
      }
    })();
  }

  private emit(event: HarnessTurnEvent) {
    for (const l of this.listeners) {
      try { l(event); } catch {}
    }
  }
}
