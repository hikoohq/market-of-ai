import { codexHistoryHome, codexTurnMessages, codexTurnModels } from "./history.js";
import { setTimeout as delay } from "node:timers/promises";
import { unavailable, type HarnessLaunchPlan, type HarnessTurnEvent, type HarnessTurnResult, type HarnessTurnUsage } from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer, runProcess } from "@hikoo-core/ai-tide-core";
import { asRecord, asString } from "./app-server.js";
import { codexTurnEvidence } from "./turn-evidence.js";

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

export async function readQueuedTurn(
  peer: JsonRpcPeer, launch: HarnessLaunchPlan, nativeSessionId: string, trimmed: string, messageId: string,
  pollIntervalMs: number, signal: AbortSignal | undefined, isClosed: () => boolean, onQueued: () => void,
  emit: (event: HarnessTurnEvent) => void,
  onFailure: (error: string, turnId: string, turnUsage?: HarnessTurnUsage) => void,
): Promise<{ result: HarnessTurnResult; interrupted: boolean }> {
  const before = asRecord(
    await peer.call("thread/read", { threadId: nativeSessionId, includeTurns: true }),
  );
  const beforeTurns = Array.isArray(asRecord(before?.thread)?.turns)
    ? (asRecord(before?.thread)?.turns as unknown[]).length
    : 0;

  if (isClosed()) throw unavailable("Codex session is closed.");
  await queueCodexMessage(launch, nativeSessionId, trimmed, signal);
  onQueued();

  const streamed = new Map<string, string>();
  const tools = new Map<string, string>();
  const home = codexHistoryHome({ env: launch.env });
  let match: { id: string; path?: string } | undefined;
  let hasText = false;
  const onAbort = () => peer.close();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (!isClosed() && !peer.isClosed) {
      signal?.throwIfAborted();
      await delay(pollIntervalMs, undefined, { signal });
      if (isClosed() || peer.isClosed) break;
      const raw = asRecord(await peer.call("thread/read", { threadId: nativeSessionId, includeTurns: true }));
      const thread = asRecord(raw?.thread);
      const turns = Array.isArray(thread?.turns) ? thread.turns : [];
      const candidates = turns.slice(beforeTurns).map(asRecord).filter((turn): turn is Record<string, unknown> => turn !== null);
      const matching = candidates.filter(turn => turnHasUserText(turn, trimmed));
      const matchedId = match?.id;
      const matched = matchedId ? matching.find(turn => asString(turn.id) === matchedId) : matching.length === 1 ? matching[0] : undefined;
      if (!matched) continue;
      const turnId = asString(matched.id);
      const path = asString(thread?.path) ?? match?.path;
      if (turnId) match = { id: turnId, path };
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
          emit({ type: part.type === "text" ? "text-delta" : "reasoning-delta", messageId, delta });
        } else if (part.type === "tool") {
          const revision = JSON.stringify(part);
          if (tools.get(id) === revision) continue;
          tools.set(id, revision);
          const { callId, name, status, input, output } = part;
          emit({ type: "tool-update", messageId, callId, name, status: status ?? "running", input, output });
        }
      }
      const status = asString(matched.status);
      // An external reader reports an active turn as "interrupted" until the writer flushes its completion.
      const definitelyInterrupted = status === "interrupted" && candidates.indexOf(matched) < candidates.length - 1;
      if (status !== "completed" && status !== "failed" && !definitelyInterrupted) continue;

      const complete = status === "completed";
      const interrupted = status === "interrupted";
      const replyText = turnAgentText(matched);
      const errDetail = asString(asRecord(matched.error)?.message);
      const error = complete ? undefined : interrupted ? "Turn interrupted." : errDetail ?? "Codex turn failed.";
      const models = complete && turnId ? await codexTurnModels(home, path, nativeSessionId) : undefined;
      const { turnUsage } = turnId
        ? await codexTurnEvidence(home, path, nativeSessionId, turnId, undefined, { allowIncomplete: !complete }) : {};
      signal?.throwIfAborted();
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

    throw unavailable("Could not match the queued turn in Codex Desktop; delivery status is unverified.", {
      code: "DELIVERY_UNVERIFIED",
      engineName: "Codex",
      deliveryUncertain: true,
    });
  } catch (error) {
    const failure = signal?.aborted ? signal.reason : match && isClosed() ? unavailable("Codex session is closed.") : error;
    if (match) {
      const { turnUsage } = await codexTurnEvidence(home, match.path, nativeSessionId, match.id, undefined, { allowIncomplete: true });
      onFailure(failure instanceof Error ? failure.message : String(failure), match.id, turnUsage);
    }
    throw failure;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
