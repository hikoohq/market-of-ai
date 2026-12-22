import { randomUUID } from "node:crypto";
import {
  HARNESS_STEER_REASONS, conflict, failedPrecondition, invalidArgument, isVortexError, notSupported, unavailable,
  type HarnessHistoryOptions, type HarnessNativeCommand, type HarnessSendOptions, type HarnessSession,
  type HarnessSessionMetrics, type HarnessSessionStatus, type HarnessSteerOptions,
  type HarnessSteerResult, type HarnessTurnEvent, type HarnessTurnResult,
} from "@hikoo-core/ai-law-contracts";
import { buildSessionMetrics, cachedFileSize, createActivityWatchdog, DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS, pageHistory,
  type ActivityWatchdog } from "@hikoo-core/ai-tide-core/adapter";
import type { ZcodeProtocolClient } from "./protocol.js";
import { asRecord, asString, ZCODE_TARGET_ID } from "./shared.js";
import { mapZcodeMessages } from "./transcript.js";
import { nativeCount, ZcodeTurnEvidence } from "./turn-evidence.js";

const NATIVE_PROMPT_COMMANDS = new Set(["init", "workflow"]);
const NATIVE_RPC_COMMANDS = new Set(["compact", "goal"]);

export function zcodeNativeCommands(snapshot: Record<string, unknown> | null): HarnessNativeCommand[] | undefined {
  if (!Array.isArray(snapshot?.slashCommands)) return;
  const commands = new Map<string, HarnessNativeCommand>();
  for (const raw of snapshot.slashCommands) {
    const entry = asRecord(raw), name = asString(entry?.name);
    if (!name || name.length > 128 || /[\s/\p{Cc}]/u.test(name)) continue;
    const builtin = entry?.source === "builtin";
    const rpc = builtin && NATIVE_RPC_COMMANDS.has(name);
    if (!rpc && entry?.source !== "custom" && !(builtin && NATIVE_PROMPT_COMMANDS.has(name))) continue;
    const description = asString(entry?.description)?.replace(/[\s\p{Cc}]+/gu, " ").trim();
    const hint = asString(entry?.inputHint)?.replace(/[\s\p{Cc}]+/gu, " ").trim();
    const argHint = hint?.startsWith(`/${name} `) ? hint.slice(name.length + 2).trim() : undefined;
    const key = name.toLowerCase();
    if (!commands.has(key)) commands.set(key, {
      name, dispatch: rpc ? "rpc" : "prompt", source: builtin ? "builtin" : "project",
      ...(description && { description }), ...(argHint && { argHint }),
    });
  }
  return [...commands.values()];
}

type GoalAction = "show" | "set" | "replace" | "pause" | "resume" | "clear";
type GoalParams = { action: GoalAction; objective?: string };
type ZcodeCommand = { kind: "compact"; instructions: string } | { kind: "goal"; params: GoalParams };

function goalParams(args: string): GoalParams {
  if (!args) return { action: "show" };
  const action = args.split(/\s/u, 1)[0];
  const rest = args.slice(action.length).trim();
  if (action === "pause" || action === "resume" || action === "clear") {
    if (rest) throw invalidArgument(`ZCode /goal ${action} does not accept arguments.`);
    return { action };
  }
  if (action === "replace") {
    if (!rest) throw invalidArgument("ZCode /goal replace requires an objective.");
    return { action, objective: rest };
  }
  return { action: "set", objective: args };
}

type Terminal = { payload: Record<string, unknown> } | { error: string };
interface UnpairedCompletion {
  requestId: string;
  inputTokens: number;
  model?: string;
  usageEventId?: string;
  metrics?: HarnessSessionMetrics;
}

interface ActiveTurn {
  messageId: string;
  inputId: string;
  resolve: (result: HarnessTurnResult) => void;
  accepted: boolean;
  acceptedRevision?: number;
  stateRevision?: number;
  failedRevision?: number;
  failedTurnId?: string;
  nativeTurnId?: string;
  nativeQueryId?: string;
  terminal?: Terminal;
  commandCompletion?: { revision: number; outcome: Terminal };
  kind: "prompt" | ZcodeCommand["kind"];
  evidence: ZcodeTurnEvidence;
  seenEvents: Set<string>;
  text: string[];
  firstDeltaAt?: number;
  lastDeltaAt?: number;
  stepSnapshot?: Record<string, unknown>;
  unpairedCompletion?: UnpairedCompletion;
  metrics?: HarnessSessionMetrics;
  watchdog: ActivityWatchdog;
  timeoutError?: string;
  stopping?: Promise<void>;
}

export class ZcodeSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = ZCODE_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private activeTurn?: ActiveTurn;
  private closing?: Promise<void>;
  private restoreOnce?: Promise<void>;
  private lastMetrics?: HarnessSessionMetrics;
  private readonly readFileSize: () => Promise<number | null>;

  private modelSelection?: { providerId: string; modelId: string; options?: { reasoningLevel: string } };

  constructor(
    private readonly client: ZcodeProtocolClient,
    readonly nativeSessionId: string,
    modelSelection?: { providerId: string; modelId: string; options?: { reasoningLevel: string } },
    private readonly restore?: () => Promise<void>,
    locateFile?: () => Promise<string | undefined>,
    private firstTurnSystemPrompt?: string,
    private readonly commands?: readonly HarnessNativeCommand[],
    private readonly idleTimeoutMs = DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS,
  ) {
    this.readFileSize = cachedFileSize(() => locateFile?.() ?? Promise.resolve(undefined));
    this.modelSelection = modelSelection;
    client.onNotification((method, params) => {
      const turn = this.activeTurn;
      if (!turn || this.closing || turn.timeoutError || (turn.terminal && turn.kind === "prompt") ||
          params.sessionId !== this.nativeSessionId || (params.inputId !== undefined && params.inputId !== turn.inputId)) return;
      if (method === "session/event" && turn.kind !== "compact") this.handleSessionEvent(turn, params);
      if (method === "v4/telemetry/event" && params.kind === "usage.delta") this.observeUsageDelta(turn, params);
      if (method === "state.updated" && params.scope === "session") {
        const revision = nativeCount(params.revision);
        const reason = asString(params.reason);
        if (revision === undefined || !reason || revision < (turn.acceptedRevision ?? 0) || revision <= (turn.stateRevision ?? -1)) return;
        const promptFailed = turn.kind === "prompt" && reason === "prompt_failed";
        const nativeTurnId = asString(params.turnId) ?? undefined;
        if (params.turnId !== undefined && params.turnId !== turn.nativeTurnId &&
            (!promptFailed || turn.nativeTurnId || !nativeTurnId)) return;
        if (promptFailed) {
          if (params.inputId === turn.inputId || (nativeTurnId && nativeTurnId === turn.nativeTurnId)) {
            turn.nativeTurnId ??= nativeTurnId;
            turn.terminal = { error: "ZCode app-server reported that the prompt failed." };
            if (turn.accepted) this.finishTurn(turn, turn.terminal);
          } else if (revision > (turn.failedRevision ?? -1)) {
            turn.failedRevision = revision;
            turn.failedTurnId = nativeTurnId;
            this.resolveStateFailure(turn);
          }
          return;
        }
        turn.stateRevision = revision;
        if (turn.acceptedRevision !== undefined || params.inputId === turn.inputId) turn.watchdog.touch();
        if (turn.kind !== "prompt") {
          let outcome: Terminal | undefined;
          if (turn.kind === "compact") {
            if (reason === "session_compacted") outcome = { payload: {} };
            if (reason === "session_compact_failed") outcome = { error: "ZCode compaction failed." };
            if (reason === "session_compact_cancelled") outcome = { error: "Turn interrupted." };
          } else {
            if (reason === "goal_continuation_completed") outcome = turn.terminal ?? { payload: {} };
            if (reason === "goal_continuation_failed") outcome = { error: "ZCode goal continuation failed." };
          }
          if (outcome && (!turn.commandCompletion || revision > turn.commandCompletion.revision)) {
            turn.commandCompletion = { revision, outcome };
            this.resolveCommandCompletion(turn);
          }
        }
      }
    });
    client.onClose((error) => {
      if (this.activeTurn) this.finishTurn(this.activeTurn, { error: this.activeTurn.timeoutError ?? error?.message ?? "ZCode app-server disconnected." });
      void this.runRestore();
      this.emit({ type: "session-closed", reason: this.closing ? undefined : error?.message ?? "ZCode disconnected." });
      this.listeners.clear();
    });
  }

  async fileSize(): Promise<number | null> {
    if (this.closing || this.client.isClosed) return null;
    const size = await this.readFileSize();
    return this.closing || this.client.isClosed ? null : size;
  }

  private handleSessionEvent(turn: ActiveTurn, event: Record<string, unknown>) {
    const nativeTurnId = asString(event.turnId);
    const payload = asRecord(event.payload);
    if (!nativeTurnId || !payload || (payload.sessionId !== undefined && payload.sessionId !== this.nativeSessionId)
        || (payload.turnId !== undefined && payload.turnId !== nativeTurnId)
        || (payload.inputId !== undefined && payload.inputId !== turn.inputId)) return;

    const kind = asString(event.type);
    const isTerminal = kind === "turn.completed" || kind === "turn.failed";
    if (!kind || (!isTerminal && !Object.keys(payload).length)) return;
    if (kind === "model.streaming") {
      const streamKind = asString(payload.kind);
      if (!streamKind || ((streamKind === "text_delta" || streamKind === "reasoning_delta") &&
          (typeof payload.delta !== "string" || !payload.delta))) return;
    }
    if (kind === "tool.updated" && (!asString(payload.kind) || !asString(payload.toolCallId))) return;
    if (!turn.nativeTurnId && (kind === "turn.started" || isTerminal) && (payload.inputId ?? event.inputId) === turn.inputId) {
      turn.nativeTurnId = nativeTurnId;
      turn.nativeQueryId = asString(payload.queryId) ?? undefined;
    }
    if (turn.nativeTurnId !== nativeTurnId) return;
    const eventId = asString(event.eventId);
    if (eventId) {
      if (turn.seenEvents.has(eventId)) return;
      turn.seenEvents.add(eventId);
    }
    turn.watchdog.touch();
    if (isTerminal) {
      turn.terminal = kind === "turn.completed"
        ? { payload }
        : { error: asString(asRecord(payload.error)?.message) ?? asString(payload.error) ?? "ZCode turn failed." };
      if (turn.accepted && turn.kind === "prompt") this.finishTurn(turn, turn.terminal);
      return;
    }
    if (kind === "session.updated" && payload.querySource === "main_turn") this.observeStep(turn, payload, eventId);
    if (kind === "model.streaming") {
      if (payload.kind === "text_delta" || payload.kind === "reasoning_delta") this.emitDelta(turn, payload);
      if (payload.kind === "tool_call" || payload.kind === "tool_input_start") this.emitTool(turn, payload);
    }
    if (kind === "tool.updated") this.emitTool(turn, payload);
  }

  private resolveStateFailure(turn: ActiveTurn) {
    // A prompt can fail before ZCode assigns a turn ID. The accepted revision identifies its fallback failure.
    if (!turn.terminal && turn.acceptedRevision !== undefined && turn.failedRevision === turn.acceptedRevision + 1 &&
        (!turn.nativeTurnId || !turn.failedTurnId || turn.nativeTurnId === turn.failedTurnId)) {
      turn.nativeTurnId ??= turn.failedTurnId;
      this.finishTurn(turn, { error: "ZCode app-server reported that the prompt failed." });
    }
  }

  private resolveCommandCompletion(turn: ActiveTurn) {
    if (!turn.accepted || turn.acceptedRevision === undefined || !turn.commandCompletion) return;
    // The terminal mutation can be broadcast while the accepted snapshot is still being built.
    const { revision, outcome } = turn.commandCompletion;
    if (revision === turn.acceptedRevision || revision === turn.acceptedRevision + 1) this.finishTurn(turn, outcome);
  }

  private observeUsageDelta(turn: ActiveTurn, params: Record<string, unknown>) {
    const inputTokens = nativeCount(params.inputTokens);
    if (!turn.nativeTurnId || params.turnId !== turn.nativeTurnId || !asString(params.requestId) || inputTokens === undefined) return;
    const eventId = asString(params.eventId);
    if (eventId) {
      const key = `telemetry:${eventId}`;
      if (turn.seenEvents.has(key)) return;
      turn.seenEvents.add(key);
    }
    turn.watchdog.touch();
    const completion = turn.unpairedCompletion;
    if (!completion || params.requestId !== completion.requestId || inputTokens !== completion.inputTokens
        || (completion.model && params.modelId !== undefined && params.modelId !== completion.model)) return;
    completion.usageEventId = eventId ?? undefined;
  }

  private observeStep(turn: ActiveTurn, payload: Record<string, unknown>, eventId: string | null) {
    if (turn.nativeQueryId && payload.queryId !== undefined && payload.queryId !== turn.nativeQueryId) return;
    if (payload.type === "model_request_started") {
      if (turn.evidence.startRequest(payload)) {
        turn.stepSnapshot = undefined;
        turn.unpairedCompletion = undefined;
        turn.metrics = undefined;
      }
      return;
    }
    if (payload.type === "model_request_completed") {
      if (!turn.evidence.recordRequest(payload)) {
        turn.stepSnapshot = undefined;
        turn.metrics = undefined;
        const requestId = asString(payload.requestId);
        const inputTokens = nativeCount(asRecord(payload.usage)?.inputTokens);
        turn.unpairedCompletion = requestId && inputTokens !== undefined
          ? { requestId, inputTokens, model: asString(payload.modelId) ?? undefined }
          : undefined;
      }
      return;
    }
    if (payload.type !== undefined) return;
    const unpaired = turn.unpairedCompletion;
    if (!turn.evidence.latestCompletion) {
      // The usage delta and its context snapshot share a native event ID.
      if (!unpaired || !eventId || eventId !== unpaired.usageEventId
          || nativeCount(asRecord(payload.usage)?.inputTokens) !== unpaired.inputTokens) return;
      unpaired.metrics = buildSessionMetrics({
        model: unpaired.model,
        contextUsedTokens: unpaired.inputTokens,
        contextWindowTokens: nativeCount(payload.contextWindow),
      });
    }
    turn.stepSnapshot = payload;
    turn.metrics = this.stepMetrics(turn);
    if (turn.metrics) this.emit({ type: "metrics", messageId: turn.messageId, metrics: turn.metrics });
  }

  private stepMetrics(turn: ActiveTurn) {
    const step = turn.evidence.latestCompletion;
    if (!step) return turn.unpairedCompletion?.metrics;
    const snapshot = turn.stepSnapshot;
    const sample = asRecord(snapshot?.usage);
    const { inputTokens, outputTokens, totalTokens } = step.usage;
    // A snapshot without a request ID can fill missing input only when it corroborates this step.
    const snapshotMatches = totalTokens !== undefined && outputTokens !== undefined
      && sample?.totalTokens === totalTokens && sample?.outputTokens === outputTokens;
    const durationMs = !turn.evidence.hasTools && nativeCount(snapshot?.toolCallCount) === 0
      && turn.firstDeltaAt !== undefined && turn.lastDeltaAt !== undefined
      ? turn.lastDeltaAt - turn.firstDeltaAt : undefined;
    return buildSessionMetrics({
      model: step.model,
      contextUsedTokens: inputTokens ?? (snapshotMatches ? nativeCount(sample?.inputTokens) : undefined),
      contextWindowTokens: nativeCount(snapshot?.contextWindow),
      outputTokens,
      reasoningAccounting: "included",
      durationMs,
      speedBasis: "stream",
    });
  }

  private emitDelta(turn: ActiveTurn, { kind, delta }: Record<string, unknown>) {
    if (typeof delta !== "string" || !delta.length) return;
    const now = Date.now();
    turn.firstDeltaAt ??= now;
    turn.lastDeltaAt = now;
    if (kind === "text_delta") turn.text.push(delta);
    this.emit({ type: kind === "text_delta" ? "text-delta" : "reasoning-delta", messageId: turn.messageId, delta });
  }

  private emitTool(turn: ActiveTurn, payload: Record<string, unknown>) {
    const update = turn.evidence.recordTool(payload);
    if (update) this.emit({ type: "tool-update", messageId: turn.messageId, ...update });
  }

  private finishTurn(turn: ActiveTurn, outcome: Terminal) {
    if (this.activeTurn !== turn) return;
    this.activeTurn = undefined;
    turn.watchdog.clear();
    const result: HarnessTurnResult = {
      messageId: turn.messageId,
      nativeSessionId: this.nativeSessionId,
      ...(turn.nativeTurnId && { nativeTurnId: turn.nativeTurnId }),
      accepted: turn.accepted,
      complete: "payload" in outcome,
    };
    if ("error" in outcome) {
      result.error = outcome.error;
      const turnUsage = turn.accepted ? turn.evidence.partialUsage() : undefined;
      if (turnUsage) result.turnUsage = turnUsage;
      this.emit({ type: "turn-failed", messageId: turn.messageId, error: outcome.error,
        ...(turnUsage && { turnUsage, nativeSessionId: this.nativeSessionId, nativeTurnId: turn.nativeTurnId }) });
    } else {
      const { payload } = outcome;
      const final = typeof payload.response === "string" ? payload.response : undefined;
      const text = final || turn.text.join("");
      if (text) result.text = text;
      if (text && !turn.text.length) this.emitDelta(turn, { kind: "text_delta", delta: text });
      this.lastMetrics = this.stepMetrics(turn);
      if (this.lastMetrics) result.metrics = this.lastMetrics;
      Object.assign(result, turn.evidence.result(payload));
      this.emit({ type: "turn-completed", result });
    }
    turn.resolve(result);
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.client.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    const metrics = this.activeTurn ? this.activeTurn.metrics : this.lastMetrics;
    return { state, nativeSessionId: this.nativeSessionId, ...(metrics && { metrics }),
      ...(state !== "exited" && this.commands && { availableCommands: this.commands }) };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    const content = text.trim();
    if (!content) throw invalidArgument("Message text must not be empty.");
    return this.executeTurn(content, options);
  }

  async invokeCommand(name: string, args = "", options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    if (!this.commands?.some(command => command.name === name && command.dispatch === "rpc")) {
      throw notSupported("Unknown ZCode native RPC command.");
    }
    const text = args.trim();
    const command: ZcodeCommand = name === "compact" ? { kind: "compact", instructions: text }
      : { kind: "goal", params: goalParams(text) };
    return this.executeTurn(`/${name}`, options, command);
  }

  private async setNativeModel(selection: NonNullable<ZcodeSession["modelSelection"]>) {
    await this.client.call("session/setModel", {
      sessionId: this.nativeSessionId, model: { providerId: selection.providerId, modelId: selection.modelId },
    });
    if (selection.options?.reasoningLevel) {
      await this.client.call("session/setThoughtLevel", {
        sessionId: this.nativeSessionId, thoughtLevel: selection.options.reasoningLevel,
      }).catch(() => undefined);
    }
  }

  private async executeTurn(text: string, options: HarnessSendOptions, command?: ZcodeCommand): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (this.activeTurn) throw conflict("ZCode session already has an active turn.");
    if (this.closing || this.client.isClosed) throw unavailable("ZCode session is closed.");
    if (this.firstTurnSystemPrompt && text.startsWith("/")) {
      const name = text.slice(1).split(/\s/u, 1)[0].toLowerCase();
      if (this.commands?.some(command => command.name.toLowerCase() === name)) {
        throw failedPrecondition(`ZCode requires an initial regular message before running /${name}.`, { deliveryUncertain: false });
      }
    }

    let resolve!: ActiveTurn["resolve"];
    const result = new Promise<HarnessTurnResult>(done => { resolve = done; });
    const turn: ActiveTurn = {
      messageId: options.messageId ?? randomUUID(), inputId: randomUUID(), resolve,
      kind: command?.kind ?? "prompt",
      accepted: false, evidence: new ZcodeTurnEvidence(), seenEvents: new Set(), text: [],
      watchdog: createActivityWatchdog(this.idleTimeoutMs, () => {
        void this.stopTurn(turn, `ZCode was silent for ${this.idleTimeoutMs} ms. Reopen the session to continue.`, true).catch(() => undefined);
      }),
    };
    this.activeTurn = turn;
    const onAbort = () => { void this.stopTurn(turn, "Turn interrupted."); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      this.emit({ type: "turn-started", messageId: turn.messageId });
      if (command) {
        if (this.modelSelection && (command.kind === "compact" || ["set", "replace", "resume"].includes(command.params.action)))
          await this.setNativeModel(this.modelSelection);
        options.signal?.throwIfAborted();
        if (this.activeTurn !== turn || turn.timeoutError) return await result;
        const ack = asRecord(await this.client.call(`session/${command.kind}`, {
          sessionId: this.nativeSessionId, inputId: turn.inputId,
          ...(command.kind === "goal" ? command.params : command.instructions ? { instructions: command.instructions } : {}),
        }));
        if (this.activeTurn !== turn || turn.timeoutError) return await result;
        const snapshot = asRecord(ack?.snapshot);
        if (command.kind === "compact") {
          const compact = asRecord(ack?.compact);
          if (compact?.state === "already_running") throw conflict("ZCode session is already compacting.");
          if (compact?.state !== "accepted" || compact.inputId !== turn.inputId) throw unavailable("ZCode did not confirm the compaction request.");
        } else if (asRecord(snapshot?.session)?.sessionId !== this.nativeSessionId || typeof ack?.response !== "string") {
          throw unavailable("ZCode did not confirm the goal request.");
        }
        turn.accepted = true;
        turn.acceptedRevision = nativeCount(asRecord(snapshot?.runtime)?.stateRevision);
        if (command.kind === "goal" && ack?.startedTurn === false) {
          this.finishTurn(turn, { payload: { response: ack.response } });
        } else if (turn.acceptedRevision === undefined) {
          this.finishTurn(turn, { error: `ZCode accepted /${command.kind} without reporting the command revision.` });
        } else {
          this.resolveCommandCompletion(turn);
          if (command.kind === "goal" && ack?.startedTurn !== true && this.activeTurn === turn) {
            this.finishTurn(turn, { error: "ZCode did not confirm whether /goal started a continuation." });
          }
        }
        return await result;
      }
      const sendPayload = {
        sessionId: this.nativeSessionId,
        inputId: turn.inputId,
        content: this.firstTurnSystemPrompt ? `[System Instructions]\n${this.firstTurnSystemPrompt}\n\n${text}` : text,
      };
      let rawAck: unknown;
      try {
        rawAck = await this.client.call("session/send", {
          ...sendPayload,
          ...(this.modelSelection && { modelSelection: this.modelSelection }),
        });
      } catch (err) {
        if (this.activeTurn !== turn || turn.timeoutError) return await result;
        if (this.modelSelection && /Unrecognized key.*modelSelection/i.test(err instanceof Error ? err.message : String(err))) {
          await this.setNativeModel(this.modelSelection);
          if (this.activeTurn !== turn || turn.timeoutError) return await result;
          this.modelSelection = undefined;
          rawAck = await this.client.call("session/send", sendPayload);
        } else {
          throw err;
        }
      }
      const ack = asRecord(rawAck);
      if (this.activeTurn === turn && !turn.timeoutError) {
        if (ack?.accepted !== true || ack.sessionId !== this.nativeSessionId) {
          if (this.firstTurnSystemPrompt && (ack?.accepted !== false || ack.sessionId !== this.nativeSessionId)) {
            await this.close();
            throw unavailable("ZCode did not confirm the first prompt. Reopen the session before retrying.", { deliveryUncertain: true });
          }
          throw unavailable("ZCode did not accept the prompt for this session.");
        }
        this.firstTurnSystemPrompt = undefined;
        turn.accepted = true;
        turn.acceptedRevision = nativeCount(ack.stateRevision);
        if (turn.terminal) this.finishTurn(turn, turn.terminal);
        else this.resolveStateFailure(turn);
      }
      return await result;
    } catch (error) {
      if (turn.timeoutError) return await result;
      if (this.firstTurnSystemPrompt && isVortexError(error) && error.code === "TIMEOUT") await this.close();
      this.finishTurn(turn, { error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      turn.watchdog.clear();
      options.signal?.removeEventListener("abort", onAbort);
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

  private async stopTurn(turn: ActiveTurn, error: string, closeAfterStop = false) {
    if (this.activeTurn !== turn || this.closing || this.client.isClosed) return;
    turn.watchdog.clear();
    if (closeAfterStop) turn.timeoutError = error;
    if (!closeAfterStop && this.firstTurnSystemPrompt && !turn.accepted) return this.close();
    await (turn.stopping ??= this.client.call("session/stop", { sessionId: this.nativeSessionId }, 5_000)
      .catch(() => undefined).then(async () => {
        if (this.activeTurn !== turn) return;
        const closing = turn.timeoutError ? this.close() : undefined;
        this.finishTurn(turn, { error: turn.timeoutError ?? error });
        await closing;
      }));
  }

  async interrupt() {
    if (this.activeTurn) await this.stopTurn(this.activeTurn, "Turn interrupted.");
  }

  async history(options: HarnessHistoryOptions = {}) {
    const res = asRecord(await this.client.call("session/messages", {
      sessionId: this.nativeSessionId,
      ...(options.limit ? { limit: options.limit } : {}),
    }, 10_000));
    return pageHistory(mapZcodeMessages(Array.isArray(res?.messages) ? res.messages : []), options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private runRestore() {
    return this.restoreOnce ??= this.restore?.().catch(() => undefined) ?? Promise.resolve();
  }

  close() {
    this.activeTurn?.watchdog.clear();
    return this.closing ??= (async () => {
      try {
        if (!this.client.isClosed) await this.client.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
      } catch {}
      finally {
        await this.client.stop();
        await this.runRestore();
      }
    })();
  }

  private emit(event: HarnessTurnEvent) {
    for (const listener of this.listeners) {
      try { listener(event); } catch {}
    }
  }
}
