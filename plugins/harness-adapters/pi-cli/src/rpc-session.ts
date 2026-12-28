import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  HARNESS_STEER_REASONS,
  failedPrecondition,
  notSupported,
  unavailable,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessMessage,
  type HarnessNativeCommand,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionStatus,
  type HarnessSteerOptions,
  type HarnessSteerResult,
  type HarnessTurnEvent,
  type HarnessTurnResult,
} from "@hikoo-core/ai-law-contracts";
import { createActivityWatchdog, DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS, pageHistory, type ActivityWatchdog } from "@hikoo-core/ai-tide-core/adapter";
import { isPathWithin, type prepareSpawn, stopOwned } from "@hikoo-core/ai-tide-core";

const AGENT_END_GRACE_MS = 25;
const ASSISTANT_MESSAGE_EVENTS = new Set([
  "start", "text_start", "text_end", "thinking_start", "thinking_end", "toolcall_start", "toolcall_end", "done", "error",
]);

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isCompactionActivity(record: Record<string, unknown>): boolean {
  if (record.type === "auto_compaction_start") return nonempty(record.reason);
  return record.type === "auto_compaction_end" && typeof record.aborted === "boolean";
}

function isPromptActivity(record: Record<string, unknown>): boolean {
  switch (record.type) {
    case "agent_start":
    case "turn_start":
      return true;
    case "message_start":
    case "message_end":
    case "turn_end":
      return nonempty(asRecord(record.message)?.role);
    case "message_update": {
      const event = asRecord(record.assistantMessageEvent);
      if (event?.type === "text_delta" || event?.type === "thinking_delta" || event?.type === "toolcall_delta")
        return typeof event.delta === "string" && event.delta.length > 0;
      return typeof event?.type === "string" && ASSISTANT_MESSAGE_EVENTS.has(event.type);
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end":
      return nonempty(record.toolName);
    case "agent_end":
      return (record.messages === undefined || Array.isArray(record.messages)) &&
        (record.willRetry === undefined || typeof record.willRetry === "boolean");
    case "agent_settled":
      return record.aborted === undefined || typeof record.aborted === "boolean";
    case "auto_retry_start":
    case "auto_retry_end":
      return typeof record.attempt === "number";
    default:
      return isCompactionActivity(record);
  }
}

interface PendingCommand {
  type: unknown;
  resolve: (data: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ActiveTurn {
  kind: "prompt" | "compact";
  requestId: string;
  messageId: string;
  textParts: string[];
  finalText?: string;
  previousError?: string;
  error?: string;
  watchdog: ActivityWatchdog;
  interrupted?: boolean;
  interruptTimer?: NodeJS.Timeout;
  agentEndTimer?: NodeJS.Timeout;
  resolve: (result: HarnessTurnResult) => void;
}

type TurnOutcome = { turn: ActiveTurn; error?: string };
type TurnCommand = { type: "prompt"; message: string } | { type: "compact"; customInstructions?: string };

/**
 * Bidirectional JSONL RPC session for `pi --mode rpc`.
 * Per Pi's `docs/rpc.md`, frames are split strictly on LF (`\n`), never via Node's `readline`
 * which splits on U+2028/U+2029 inside JSON string payloads.
 */
export class PiRpcSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId: string;
  nativeSessionId: string | null = null;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly nativeListeners = new Set<(nativeSessionId: string) => void>();
  private readonly messages: HarnessMessage[] = [];
  private commands?: HarnessNativeCommand[];
  private activeTurn?: ActiveTurn;
  private closed = false;
  private closing?: Promise<void>;
  private stdoutBuf = "";
  private stderrTail = "";
  private cleanupPromise?: Promise<void>;
  private readonly sessionsDir: string;

  constructor(
    targetId: string,
    plan: Awaited<ReturnType<typeof prepareSpawn>> & { cwd: string },
    private readonly cleanup: () => Promise<void>,
    private readonly idleTimeoutMs = DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS,
  ) {
    this.targetId = targetId;
    this.sessionsDir = join(plan.env.PI_CODING_AGENT_DIR!, "sessions");
    this.child = spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      windowsVerbatimArguments: plan.windowsVerbatimArguments,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-8192);
    });
    this.child.on("error", error => this.retire(error.message));
    this.child.stdin.on("error", error => this.retire(error.message));
    this.child.on("close", (code, signal) => {
      this.retire(this.stderrTail.trim() || `Pi RPC exited (${code ?? signal ?? "unknown"}).`);
      void this.shutdown();
    });
  }

  async initialize(timeoutMs = 15_000): Promise<void> {
    const res = await this.command({ type: "get_state" }, timeoutMs);
    const data = asRecord(res.data);
    const sid = typeof data?.sessionId === "string" && data.sessionId.trim() ? data.sessionId.trim() : undefined;
    if (sid) {
      this.nativeSessionId = sid;
      for (const listener of this.nativeListeners) listener(sid);
    }
    const catalog = await this.command({ type: "get_commands" }, Math.min(timeoutMs, 2_000)).catch(() => undefined);
    const commands = asRecord(catalog?.data)?.commands;
    if (catalog?.success !== true || !Array.isArray(commands)) return;
    const seen = new Set(["compact"]);
    this.commands = [];
    for (const entry of commands) {
      const row = asRecord(entry);
      const name = typeof row?.name === "string" ? row.name : "";
      if (!name || name.length > 128 || /[\s/\p{Cc}]/u.test(name) || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      const description = typeof row?.description === "string" ? row.description.replace(/[\p{Cc}\s]+/gu, " ").trim() : "";
      const source = row?.source === "skill" ? "skill" : row?.source === "prompt" || row?.source === "template" ? "project" : undefined;
      this.commands.push({ name, dispatch: "prompt", ...(description && { description }), ...(source && { source }) });
    }
  }

  async command(payload: Record<string, unknown>, timeoutMs = 15_000, id = `hikoo-${randomUUID()}`): Promise<Record<string, unknown>> {
    if (this.closed) throw unavailable("Pi RPC session is closed.");
    return new Promise<Record<string, unknown>>((resolveCmd, rejectCmd) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        rejectCmd(unavailable(`Pi RPC command "${String(payload.type)}" timed out.`));
      }, timeoutMs).unref() : undefined;
      this.pending.set(id, { type: payload.type, resolve: resolveCmd, reject: rejectCmd, timer });
      const line = JSON.stringify({ id, ...payload }) + "\n";
      this.child.stdin.write(line, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          rejectCmd(unavailable(`Failed to write Pi RPC command: ${err.message}`));
        }
      });
    });
  }

  async fileSize(): Promise<number | null> {
    if (this.closed) return null;
    try {
      const data = asRecord((await this.command({ type: "get_state" })).data);
      const file = typeof data?.sessionFile === "string" ? resolve(data.sessionFile) : undefined;
      const root = await realpath(this.sessionsDir);
      if (file && isPathWithin(root, await realpath(file))) {
        const info = await lstat(file);
        if (!this.closed && info.isFile()) return info.size;
      }
    } catch { /* Session file may not be written yet. */ }
    return null;
  }

  async status(): Promise<HarnessSessionStatus> {
    return {
      state: this.closed ? "exited" : this.activeTurn ? "running" : "idle",
      nativeSessionId: this.nativeSessionId,
      ...(this.commands && { availableCommands: this.commands }),
    };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    const trimmed = text.trim();
    if (!trimmed) throw failedPrecondition("Message text must not be empty.");
    return this.executeTurn(trimmed, { type: "prompt", message: trimmed }, options);
  }

  async invokeCommand(name: string, args = "", options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    if (name !== "compact") throw notSupported("Unknown Pi native RPC command.");
    const instructions = args.trim();
    return this.executeTurn(instructions ? `/compact ${instructions}` : "/compact", {
      type: "compact", ...(instructions && { customInstructions: instructions }),
    }, options);
  }

  private async executeTurn(text: string, payload: TurnCommand, options: HarnessSendOptions): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (this.closed) throw unavailable("Pi RPC session is closed.");
    if (this.activeTurn) throw failedPrecondition("Pi RPC session already has an active turn.");

    const messageId = options.messageId ?? randomUUID();
    this.messages.push({
      id: `${messageId}:user`,
      role: "user",
      createdAt: new Date().toISOString(),
      parts: [{ type: "text", text }],
    });

    let settle!: ActiveTurn["resolve"];
    const result = new Promise<HarnessTurnResult>(resolveTurn => { settle = resolveTurn; });
    const turn: ActiveTurn = {
      kind: payload.type, requestId: `hikoo-${randomUUID()}`, messageId, textParts: [], resolve: settle,
      watchdog: createActivityWatchdog(this.idleTimeoutMs, () => {
        void this.shutdown({ turn, error: `Pi did not report a terminal event and was silent for ${this.idleTimeoutMs} ms. Reopen the session to continue.` });
      }),
    };
    this.activeTurn = turn;
    const compact = payload.type === "compact";
    const onAbort = () => { void this.interrupt().catch(() => undefined); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const request = this.command(payload, compact ? 0 : 30_000, turn.requestId);
    this.emit({ type: "turn-started", messageId });
    void request.then(res => {
      if (this.activeTurn !== turn) return;
      const data = asRecord(res.data);
      if (res.success === false) {
        const error = typeof res.error === "string" ? res.error : `Pi rejected ${payload.type}.`;
        this.finishTurn(turn, error, !compact);
      } else if (compact) {
        if (typeof data?.summary === "string") turn.finalText = data.summary;
        this.finishTurn(turn);
      } else if (data?.disposition === "handled") {
        this.finishTurn(turn);
      }
    }, error => {
      if (this.activeTurn === turn) {
        void this.shutdown({ turn, error: error instanceof Error ? error.message : String(error) });
      }
    });
    return result.finally(() => options.signal?.removeEventListener("abort", onAbort));
  }

  async steer(text: string, _options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    const trimmed = text.trim();
    if (!trimmed) throw failedPrecondition("Steer text must not be empty.");
    if (this.closed || this.activeTurn?.kind !== "prompt") {
      return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED };
    }
    try {
      const res = await this.command({ type: "steer", message: trimmed }, 10_000);
      if (res.success === true) {
        return { accepted: true, mode: "native" };
      }
      return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.UNVERIFIED };
    } catch {
      return { accepted: false, outcome: "unverified", reason: HARNESS_STEER_REASONS.UNVERIFIED };
    }
  }

  async interrupt(): Promise<void> {
    if (this.closed) return;
    const turn = this.activeTurn;
    if (turn?.interrupted) return;
    if (turn) {
      turn.interrupted = true;
      turn.watchdog.clear();
      turn.interruptTimer = setTimeout(() => {
        void this.shutdown({ turn, error: "Turn interrupted." });
      }, 10_000).unref();
    }
    const reply = await this.command({ type: "abort" }, 10_000).catch(() => undefined);
    if (reply?.success !== true && this.activeTurn === turn) {
      await this.shutdown(turn && { turn, error: "Turn interrupted." });
    }
  }

  async history(options: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult> {
    return pageHistory(this.messages, options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onNativeSession(listener: (nativeSessionId: string) => void): () => void {
    this.nativeListeners.add(listener);
    if (this.nativeSessionId) listener(this.nativeSessionId);
    return () => this.nativeListeners.delete(listener);
  }

  close(): Promise<void> {
    return this.shutdown();
  }

  private shutdown(outcome?: TurnOutcome): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = Promise.resolve().then(() => this.closeProcess());
    this.retire(undefined, outcome);
    return this.closing;
  }

  private retire(reason?: string, outcome?: TurnOutcome): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(unavailable(reason ?? "Pi RPC process closed."));
    }
    this.pending.clear();
    const turn = this.activeTurn;
    if (turn) this.finishTurn(turn, outcome?.turn === turn ? outcome.error : reason ?? "Pi RPC process closed during turn.");
    this.emit({ type: "session-closed", ...(reason ? { reason } : {}) });
    this.listeners.clear();
    this.nativeListeners.clear();
  }

  private async closeProcess(): Promise<void> {
    if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.stdin.end();
      await new Promise<void>((resolveClose) => {
        const finish = () => {
          clearTimeout(timer);
          this.child.off("close", finish);
          resolveClose();
        };
        const timer = setTimeout(finish, 1_500);
        timer.unref();
        this.child.once("close", finish);
      });
    }
    await stopOwned(this.child);
    await this.runCleanup();
  }

  private runCleanup(): Promise<void> {
    this.cleanupPromise ??= this.cleanup().catch(() => undefined);
    return this.cleanupPromise;
  }

  private onStdout(chunk: Buffer): void {
    if (this.closed) return;
    this.stdoutBuf += chunk.toString("utf8");
    let lf = this.stdoutBuf.indexOf("\n");
    while (lf >= 0) {
      const line = this.stdoutBuf.slice(0, lf).replace(/\r$/, "");
      this.stdoutBuf = this.stdoutBuf.slice(lf + 1);
      if (line.trim()) this.handleRecord(line);
      lf = this.stdoutBuf.indexOf("\n");
    }
  }

  private handleRecord(line: string): void {
    if (this.closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const rec = asRecord(parsed);
    if (!rec) return;

    if (rec.type === "response" && typeof rec.id === "string") {
      if (typeof rec.success !== "boolean") return;
      const pending = this.pending.get(rec.id);
      if (pending) {
        if (rec.command !== undefined && rec.command !== pending.type) return;
        if (rec.id === this.activeTurn?.requestId) this.activeTurn.watchdog?.touch();
        clearTimeout(pending.timer);
        this.pending.delete(rec.id);
        pending.resolve(rec);
      } else if (rec.command === "prompt" && rec.success === false) {
        // Older Pi can acknowledge a prompt before reporting a rejection for the same request.
        const turn = this.activeTurn;
        if (turn?.kind === "prompt" && turn.requestId === rec.id) {
          this.finishTurn(turn, typeof rec.error === "string" ? rec.error : "Pi rejected prompt.");
        }
      }
      return;
    }

    const turn = this.activeTurn;
    if (!turn || (rec.requestId !== undefined && rec.requestId !== turn.requestId)) return;
    if (turn.kind === "compact") {
      if (isCompactionActivity(rec)) turn.watchdog.touch();
      return;
    }
    if (!isPromptActivity(rec)) return;
    turn.watchdog.touch();
    if (rec.type !== "agent_end" || rec.willRetry === true) {
      clearTimeout(turn.agentEndTimer);
      turn.agentEndTimer = undefined;
    }

    if (rec.type === "auto_retry_start" || (rec.type === "agent_end" && rec.willRetry === true)) {
      turn.previousError = turn.error ?? turn.previousError;
      turn.error = turn.finalText = undefined;
      turn.textParts.length = 0;
    } else if (rec.type === "auto_retry_end" && rec.success === false) {
      turn.error = nonempty(rec.finalError) ? rec.finalError : turn.error ?? turn.previousError ?? "Pi retry failed.";
    } else if (rec.type === "message_update") {
      const ev = asRecord(rec.assistantMessageEvent);
      if (!ev) return;
      if (ev.type === "text_delta" && typeof ev.delta === "string" && ev.delta) {
        // Text deltas are append-only. Pi can still discard this attempt and retry.
        turn.textParts.push(ev.delta);
      } else if (ev.type === "thinking_delta" && typeof ev.delta === "string" && ev.delta) {
        this.emit({ type: "reasoning-delta", messageId: turn.messageId, delta: ev.delta });
      } else if (ev.type === "error") {
        turn.error = typeof ev.error === "string" ? ev.error : "Pi provider stream error.";
      }
    } else if (rec.type === "tool_execution_start" && typeof rec.toolName === "string") {
      this.emit({
        type: "tool-update",
        messageId: turn.messageId,
        callId: typeof rec.toolCallId === "string" ? rec.toolCallId : undefined,
        name: rec.toolName,
        status: "running",
        input: rec.args !== undefined ? JSON.stringify(rec.args) : undefined,
      });
    } else if (rec.type === "tool_execution_end" && typeof rec.toolName === "string") {
      this.emit({
        type: "tool-update",
        messageId: turn.messageId,
        callId: typeof rec.toolCallId === "string" ? rec.toolCallId : undefined,
        name: rec.toolName,
        status: rec.isError === true ? "error" : "completed",
        output: rec.result !== undefined ? JSON.stringify(rec.result) : undefined,
      });
    } else if (rec.type === "message_end") {
      const msg = asRecord(rec.message);
      if (msg?.role === "assistant") {
        if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
          turn.error = msg.errorMessage.trim();
        }
        const content = Array.isArray(msg.content) ? msg.content : [];
        const extracted = content
          .map((block) => {
            const b = asRecord(block);
            return b?.type === "text" && typeof b.text === "string" ? b.text : "";
          })
          .join("");
        if (extracted) turn.finalText = extracted;
      }
    } else if (rec.type === "agent_settled") {
      const err = turn.error ?? (rec.aborted === true || turn.interrupted ? "Pi turn aborted." : undefined);
      this.finishTurn(turn, err);
    } else if (rec.type === "agent_end" && rec.willRetry !== true) {
      // A legacy agent_end can precede continuation on this untagged stream.
      turn.agentEndTimer ??= setTimeout(() => {
        const error = turn.error ?? (turn.interrupted ? "Turn interrupted." : undefined);
        void this.shutdown({ turn, error });
      }, AGENT_END_GRACE_MS).unref();
    }
  }

  private finishTurn(turn: ActiveTurn, error?: string, accepted = true): void {
    if (this.activeTurn !== turn) return;
    this.activeTurn = undefined;
    turn.watchdog.clear();
    clearTimeout(turn.interruptTimer);
    clearTimeout(turn.agentEndTimer);
    const pending = this.pending.get(turn.requestId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(turn.requestId);
      pending.reject(unavailable("Pi turn ended before the command response."));
    }
    const text = turn.textParts.length ? turn.textParts.join("") : (turn.finalText ?? "");
    if (error) {
      this.emit({ type: "turn-failed", messageId: turn.messageId, error });
      turn.resolve({
        messageId: turn.messageId,
        nativeSessionId: this.nativeSessionId ?? this.id,
        accepted,
        complete: false,
        error,
      });
      return;
    }
    if (!turn.textParts.length && text) turn.textParts.push(text);
    for (const delta of turn.textParts) {
      this.emit({ type: "text-delta", messageId: turn.messageId, delta });
    }
    const assistantMessage: HarnessMessage = {
      id: `${turn.messageId}:assistant`,
      role: "assistant",
      createdAt: new Date().toISOString(),
      parts: [{ type: "text", text }],
    };
    this.messages.push(assistantMessage);
    const result: HarnessTurnResult = {
      messageId: turn.messageId,
      nativeSessionId: this.nativeSessionId ?? this.id,
      accepted: true,
      complete: true,
      text,
      messages: [assistantMessage],
    };
    this.emit({ type: "turn-completed", result });
    turn.resolve(result);
  }

  private emit(event: HarnessTurnEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures.
      }
    }
  }
}
