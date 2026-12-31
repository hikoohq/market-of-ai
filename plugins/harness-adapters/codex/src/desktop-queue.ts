import { codexHistoryHome, codexTurnMessages, codexTurnModels } from "./history.js";
import { setTimeout as delay } from "node:timers/promises";
import { isVortexError, unavailable, type HarnessLaunchPlan, type HarnessTurnEvent, type HarnessTurnResult, type HarnessTurnUsage } from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer, runProcess } from "@hikoo-core/ai-tide-core";
import { createActivityWatchdog } from "@hikoo-core/ai-tide-core/adapter";
import { asRecord, asString } from "./app-server.js";
import { codexTurnEvidence, codexTurnSnapshot, type CodexTurnSnapshot } from "./turn-evidence.js";

function turnHasUserText(turn: Record<string, unknown>, text: string): boolean {
  const items = Array.isArray(turn.items) ? turn.items : [];
  return items.some((rawItem) => {
    const item = asRecord(rawItem);
    if (item?.type !== "userMessage" || !Array.isArray(item.content)) return false;
    const chunks = item.content.map((block) => asRecord(block)?.text);
    return chunks.filter((chunk): chunk is string => typeof chunk === "string").join("").trim() === text;
  });
}

function turnAgentText(turn: Record<string, unknown>): string {
  const items = Array.isArray(turn.items) ? turn.items : [];
  const chunks: string[] = [];
  for (const rawItem of items) {
    const item = asRecord(rawItem);
    if (item?.type === "agentMessage" && typeof item.text === "string" && item.text) {
      chunks.push(item.text);
    }
  }
  return chunks.join("\n").trim();
}

export async function queueCodexMessage(launch: HarnessLaunchPlan, nativeSessionId: string, text: string, signal?: AbortSignal): Promise<void> {
  const queued = await runProcess(
    launch.command,
    ["queue", "--thread", nativeSessionId, `--message=${text}`],
    { cwd: launch.cwd, env: launch.env, timeoutMs: 15_000, signal },
  );
  if (queued.code !== 0 || queued.error || queued.timedOut) {
    throw unavailable(`codex queue failed: ${(queued.stderr || queued.stdout || queued.error || "").trim().slice(0, 300)}`);
  }
}

function frontTurnContent(turn: Record<string, unknown> | null): string | undefined {
  if (!turn) return;
  const replies = codexTurnMessages(turn).filter(message => message.role === "assistant");
  const terminal = turn.status === "completed" || turn.status === "failed";
  return JSON.stringify([turn.id, terminal, replies.map(({ id, parts }) => [id, parts])]);
}

function deliveryUnverified() {
  return unavailable("Could not match the queued turn in Codex Desktop; delivery status is unverified.", {
    code: "DELIVERY_UNVERIFIED",
    engineName: "Codex",
    deliveryUncertain: true,
  });
}

export async function readQueuedTurn(
  peer: JsonRpcPeer, launch: HarnessLaunchPlan, nativeSessionId: string, trimmed: string, messageId: string,
  { pollIntervalMs, idleTimeoutMs, signal, localInterrupt, isClosed, onSubmitting, onQueued, emit, onFailure }: {
    pollIntervalMs: number;
    idleTimeoutMs: number;
    signal?: AbortSignal;
    localInterrupt: AbortSignal;
    isClosed: () => boolean;
    onSubmitting: (matchedTurnId: () => string | undefined) => void;
    onQueued: () => void;
    emit: (event: HarnessTurnEvent) => void;
    onFailure: (error: string, turnId: string, turnUsage?: HarnessTurnUsage) => void;
  },
): Promise<{ result: HarnessTurnResult; interrupted: boolean }> {
  const streamed = new Map<string, string>();
  const tools = new Map<string, string>();
  const home = codexHistoryHome({ env: launch.env });
  let match: { id: string; path?: string; snapshot?: CodexTurnSnapshot } | undefined;
  let hasText = false;
  let accepted = false;
  const stalled = new AbortController();
  const pollSignal = AbortSignal.any(signal ? [signal, localInterrupt, stalled.signal] : [localInterrupt, stalled.signal]);
  let watchdog: ReturnType<typeof createActivityWatchdog> | undefined;
  const readThread = async () => asRecord(asRecord(
    await peer.call("thread/read", { threadId: nativeSessionId, includeTurns: true }),
  )?.thread);
  const readSnapshot = async () => {
    if (!match) return;
    const before = match.snapshot?.turn;
    const snapshot = await codexTurnSnapshot(home, match.path, nativeSessionId, match.id, match.snapshot);
    if (!snapshot) return match.snapshot?.turn;
    match.snapshot = snapshot;
    const { turn } = snapshot;
    if (turn && (turn.observedEntries > (before?.observedEntries ?? 0) || turn.usageRecords > (before?.usageRecords ?? 0))) {
      watchdog?.touch();
    }
    return turn;
  };
  const onAbort = () => peer.close();
  pollSignal.addEventListener("abort", onAbort, { once: true });
  try {
    pollSignal.throwIfAborted();
    const before = await readThread();
    const originalTurns: unknown[] = Array.isArray(before?.turns) ? before.turns : [];
    let frontContent = frontTurnContent(asRecord(originalTurns.at(-1)));
    pollSignal.throwIfAborted();
    if (isClosed()) throw unavailable("Codex session is closed.");
    // Once the CLI starts submitting, only Desktop can confirm cancellation.
    onSubmitting(() => match?.id);
    await queueCodexMessage(launch, nativeSessionId, trimmed, signal);
    accepted = true;
    pollSignal.throwIfAborted();
    onQueued();
    watchdog = createActivityWatchdog(idleTimeoutMs, () => stalled.abort(deliveryUnverified()));
    while (!isClosed() && !peer.isClosed) {
      await delay(pollIntervalMs, undefined, { signal: pollSignal });
      if (isClosed() || peer.isClosed) break;
      const thread = await readThread().catch(error => {
        if (isVortexError(error) && error.code === "TIMEOUT" && error.details?.method === "thread/read") {
          throw deliveryUnverified();
        }
        throw error;
      });
      pollSignal.throwIfAborted();
      const turns = Array.isArray(thread?.turns) ? thread.turns : [];
      const candidates = turns.slice(originalTurns.length).map(asRecord).filter((turn): turn is Record<string, unknown> => turn !== null);
      const matching = candidates.filter(turn => turnHasUserText(turn, trimmed));
      const matchedId = match?.id;
      const matched = matchedId ? matching.find(turn => asString(turn.id) === matchedId) : matching.length === 1 ? matching[0] : undefined;
      if (!matched) {
        if (!match) {
          const nextFront = frontTurnContent(asRecord(turns.at(-1)));
          if (nextFront !== undefined && frontContent !== nextFront) {
            frontContent = nextFront;
            watchdog.touch();
          }
        }
        continue;
      }
      const turnId = asString(matched.id);
      const path = asString(thread?.path) ?? match?.path;
      if (turnId && !match) {
        match = { id: turnId, path };
        watchdog.touch();
      } else if (match) match.path = path;
      // Establish the rollout baseline on the first matched read.
      let progressed = false;
      for (const { id, role, parts } of codexTurnMessages(matched)) {
        if (role !== "assistant") continue;
        const part = parts[0];
        if (part.type === "text" || part.type === "reasoning") {
          const previous = streamed.get(id) ?? "";
          if (!part.text.startsWith(previous) || part.text === previous) continue;
          const prefix = part.type === "text" && !previous && hasText ? "\n" : "";
          const delta = prefix + part.text.slice(previous.length);
          streamed.set(id, part.text);
          if (part.type === "text") hasText = true;
          progressed = matchedId !== undefined;
          watchdog.touch();
          emit({ type: part.type === "text" ? "text-delta" : "reasoning-delta", messageId, delta });
        } else if (part.type === "tool") {
          const revision = JSON.stringify(part);
          if (tools.get(id) === revision) continue;
          tools.set(id, revision);
          progressed = matchedId !== undefined;
          watchdog.touch();
          const { callId, name, status, input, output } = part;
          emit({ type: "tool-update", messageId, callId, name, status: status ?? "running", input, output });
        }
      }
      const status = asString(matched.status);
      // An external reader reports an active turn as "interrupted" until the writer flushes its completion.
      const snapshot = status === "interrupted" || status === "inProgress" || (!progressed && status !== "completed" && status !== "failed")
        ? await readSnapshot() : undefined;
      pollSignal.throwIfAborted();
      const interrupted = status === "inProgress" && snapshot?.explicitAbort === true ||
        status === "interrupted" && (snapshot?.state === "aborted" ||
          (snapshot?.state !== "completed" && candidates.indexOf(matched) < candidates.length - 1));
      if (status !== "completed" && status !== "failed" && !interrupted) continue;

      watchdog.clear();
      const complete = status === "completed";
      const replyText = turnAgentText(matched);
      const errDetail = asString(asRecord(matched.error)?.message);
      const error = complete ? undefined : interrupted ? "Turn interrupted." : errDetail ?? "Codex turn failed.";
      const models = complete && turnId ? await codexTurnModels(home, path, nativeSessionId) : undefined;
      const turnUsage = interrupted ? snapshot?.evidence.turnUsage : turnId
        ? (await codexTurnEvidence(home, path, nativeSessionId, turnId, undefined, { allowIncomplete: !complete })).turnUsage
        : undefined;
      pollSignal.throwIfAborted();
      if (isClosed() || peer.isClosed) break;
      const observedModel = turnId ? models?.final.get(turnId) : undefined;
      const result: HarnessTurnResult = {
        messageId, nativeSessionId, accepted: true, complete,
        ...(turnId && { nativeTurnId: turnId }),
        ...(replyText && { text: replyText }),
        ...(observedModel && { observedModel }),
        ...(error && { error }),
        ...(turnUsage && { turnUsage }),
      };
      return { result, interrupted };
    }

    throw deliveryUnverified();
  } catch (error) {
    watchdog?.clear();
    if (!accepted && localInterrupt.aborted && !signal?.aborted && !isClosed() && !stalled.signal.aborted) {
      return { interrupted: true, result: {
        messageId, nativeSessionId, accepted: false, complete: false, error: "Turn interrupted.",
      } };
    }
    const failure = signal?.aborted ? signal.reason : isClosed() ? unavailable("Codex session is closed.")
      : stalled.signal.aborted ? stalled.signal.reason : error;
    if (match) {
      const turnUsage = (await readSnapshot())?.evidence.turnUsage;
      onFailure(failure instanceof Error ? failure.message : String(failure), match.id, turnUsage);
    }
    throw failure;
  } finally {
    watchdog?.clear();
    pollSignal.removeEventListener("abort", onAbort);
  }
}
