import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  conflict, type HarnessQuotaUpdate, type HarnessSession, type HarnessTurnEvent, type HarnessTurnResult,
} from "@hikoo-core/ai-law-contracts";
import { isPathWithin, readJsonlWindow } from "@hikoo-core/ai-tide-core";
import { checkNativeSessionId, type AcpSendOptions } from "@hikoo-core/ai-tide-core/adapter";

import { nativeTurnUsage } from "./usage.js";
export { ANTIGRAVITY_CLI_TURN_USAGE_SOURCE } from "./usage.js";

const MAX_NATIVE_BYTES = 32 * 1024 * 1024;
const CURSOR_WINDOW_BYTES = 512 * 1024;
const RETRY = Symbol("retry transcript read");
const TURN_ERRORS = new Set(["ERROR", "ERROR_MESSAGE", "STEP_ERROR", "RESOURCE_EXHAUSTED"]);
const THIRD_PARTY_QUOTA_WARNING = /^(⚠[ \t]*)?Third-party quota reached\.( Please switch to Gemini models or upgrade your subscription to increase your limits\.)?(?: Resets in (?=\d)(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\.)?$/;
type Row = Record<string, unknown>;
type Step = { row: Row; step: number };

export interface AntigravityCliTranscriptCursor {
  offset: number;
  lastStep: number;
  prefixOffset: number;
  prefixDigest: string;
  device: number;
  inode: number;
}

export type AntigravityCliTurnEvidence = Pick<HarnessTurnResult, "observedModel" | "turnUsage">;

export interface ReadTurnEvidenceOptions {
  maxAttempts?: number;
  retryDelayMs?: number;
  allowIncomplete?: boolean;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readBytes(file: FileHandle, start: number, end: number): Promise<Buffer> {
  const bytes = Buffer.alloc(end - start);
  for (let read = 0; read < bytes.length;) {
    const { bytesRead } = await file.read(bytes, read, bytes.length - read, start + read);
    if (!bytesRead) throw RETRY;
    read += bytesRead;
  }
  return bytes;
}

async function withTranscript<T>(
  conversationId: string, dataDir: string, read: (file: FileHandle, info: Stats) => Promise<T | typeof RETRY | undefined>,
): Promise<T | typeof RETRY | undefined> {
  try {
    const sessionId = checkNativeSessionId(conversationId);
    const root = join(dataDir, "brain");
    if (!(await lstat(root)).isDirectory()) return;
    const canonicalRoot = await realpath(root);
    const path = join(canonicalRoot, sessionId, ".system_generated", "logs", "transcript_full.jsonl");
    if (!isPathWithin(canonicalRoot, path) || await realpath(path) !== path) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile()) return;
      const value = await read(file, info);
      const current = await lstat(path);
      if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size ||
          current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs || await realpath(path) !== path) return RETRY;
      return value;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error === RETRY || (error as NodeJS.ErrnoException).code === "ENOENT") return RETRY;
  }
}

function decode(bytes: Buffer): string | undefined {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
}

function parseRow(line: string): Row | undefined {
  try {
    const row: unknown = JSON.parse(line);
    if (row && typeof row === "object" && !Array.isArray(row)) return row as Row;
  } catch {}
}

async function transcriptBaseline(
  conversationId: string, dataDir: string,
) {
  let hasTranscript = false;
  const cursor = await withTranscript(conversationId, dataDir, async (file, info) => {
    const offset = info.size;
    hasTranscript = offset > 0;
    if (!offset || (await readBytes(file, offset - 1, offset))[0] !== 0x0a) return;
    let window = await readJsonlWindow(file, offset, CURSOR_WINDOW_BYTES);
    if (!window.lines.length) window = await readJsonlWindow(file, offset, MAX_NATIVE_BYTES);
    const last = window.lines.at(-1);
    if (!last) return;
    const prefixOffset = window.previousEnd === 0 ? 0 : last.offset;
    const prefix = await readBytes(file, prefixOffset, offset);
    const line = decode(prefix.subarray(last.offset - prefixOffset, -1));
    const lastStep = line === undefined ? undefined : parseRow(line)?.step_index;
    if (!isCount(lastStep)) return;
    return { offset, lastStep, prefixOffset, prefixDigest: digest(prefix), device: info.dev, inode: info.ino };
  });
  return { cursor: cursor === RETRY ? undefined : cursor, hasTranscript };
}

export async function readAntigravityCliBaseline(
  conversationId: string, dataDir: string,
): Promise<AntigravityCliTranscriptCursor | undefined> {
  return (await transcriptBaseline(conversationId, dataDir)).cursor;
}

function nativeSteps(text: string, lastStep: number): Step[] | undefined {
  const steps: Step[] = [];
  for (const line of text.slice(0, -1).split("\n")) {
    const row = parseRow(line);
    const step = row?.step_index;
    if (!row || !isCount(step) || step <= lastStep) return;
    steps.push({ row, step });
    lastStep = step;
  }
  return steps;
}

function string(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }

function submittedText(row: Row): string {
  const content = (string(row.content) ?? string(row.text) ?? "").trim();
  const openingTag = "<USER_REQUEST>";
  const end = content.lastIndexOf("</USER_REQUEST>");
  return content.startsWith(openingTag) && end >= openingTag.length ? content.slice(openingTag.length, end).trim() : content;
}

function turnStepsAfterInput(steps: Step[], userText: string, allowIncomplete: boolean) {
  const inputs = steps.filter(({ row }) => row.type === "USER_INPUT");
  const [input, nextInput] = inputs;
  if (steps.some(({ row, step }) => (!input || step < input.step) && (row.type === "PLANNER_RESPONSE" || row.type === "GENERIC"))) return;
  if (!input) return RETRY;
  const submitted = submittedText(input.row);
  if ((!allowIncomplete && nextInput) || (submitted !== userText && !submitted.endsWith(`\n\n${userText}`))) return;

  return steps.filter(({ step }) => step > input.step && step < (nextInput?.step ?? Infinity));
}

function watchTurnActivity(
  sessionId: string, dataDir: string, userText: string, baseline: AntigravityCliTranscriptCursor | undefined, touch: () => void,
) {
  const offset = baseline?.offset ?? 0;
  let lastCheckedSize = offset, lastTouchedStep = baseline?.lastStep ?? -1;
  const schedule = () => setTimeout(sample, 30_000).unref();
  let timer: NodeJS.Timeout | undefined = schedule();

  async function sample() {
    const progress = await withTranscript(sessionId, dataDir, async (file, info) => {
      if (info.size <= lastCheckedSize || info.size - offset > MAX_NATIVE_BYTES) return;
      if (baseline && (info.dev !== baseline.device || info.ino !== baseline.inode ||
          digest(await readBytes(file, baseline.prefixOffset, offset)) !== baseline.prefixDigest)) return;
      const bytes = await readBytes(file, offset, info.size);
      if (bytes.at(-1) !== 0x0a) return;
      const text = decode(bytes);
      const steps = text && nativeSteps(text, baseline?.lastStep ?? -1);
      if (!steps) return;
      const after = turnStepsAfterInput(steps, userText, true);
      return { size: info.size, step: after === RETRY ? undefined : after?.at(-1)?.step };
    });
    if (!timer) return;
    if (progress && progress !== RETRY) {
      lastCheckedSize = progress.size;
      if (progress.step !== undefined && progress.step > lastTouchedStep) {
        lastTouchedStep = progress.step;
        touch();
      }
    }
    timer = schedule();
  }

  return () => { clearTimeout(timer); timer = undefined; };
}

function evidenceFor(steps: Step[], userText: string, allowIncomplete: boolean) {
  const after = turnStepsAfterInput(steps, userText, allowIncomplete);
  if (after === undefined || after === RETRY) return after;
  const planners = after.filter(({ row }) => row.type === "PLANNER_RESPONSE");
  let failed = false;
  for (const { row } of after) {
    if (row.type === "PLANNER_RESPONSE" && row.status === "DONE") failed = false;
    else if ((row.type === "PLANNER_RESPONSE" && typeof row.status === "string" && row.status !== "RUNNING" && row.status !== "PENDING") ||
        (row.type === "CHECKPOINT" && (row.status === "CANCELED" || row.status === "ERROR")) ||
        (typeof row.type === "string" && TURN_ERRORS.has(row.type))) failed = true;
  }
  const complete = planners.length > 0 && planners.every(({ row }) => row.status === "DONE") &&
    !after.some(({ row }) => row.type === "CHECKPOINT" && (row.status === "CANCELED" || row.status === "ERROR"));
  const pending = after.some(({ row }) => (row.type === "PLANNER_RESPONSE" || row.type === "CHECKPOINT") &&
    (row.status === "RUNNING" || row.status === "PENDING"));
  const model = string(planners[0]?.row.model)?.trim();
  const observedModel = !allowIncomplete && !failed && !pending && complete && model &&
    planners.every(({ row }) => string(row.model)?.trim() === model) ? model : undefined;
  const turnUsage = nativeTurnUsage(after.map(({ row }) => row), { allowIncomplete: allowIncomplete || failed });
  return {
    evidence: { ...(observedModel && { observedModel }), ...(turnUsage && { turnUsage }) },
    failed,
    pending: pending || (!allowIncomplete && !failed && !planners.length),
  };
}

export async function readAntigravityCliTurnEvidence(
  conversationId: string, dataDir: string, userText: string, cursor: AntigravityCliTranscriptCursor | undefined,
  options?: ReadTurnEvidenceOptions,
): Promise<AntigravityCliTurnEvidence> {
  return (await scanTurn(conversationId, dataDir, userText, cursor, options)).evidence;
}

async function scanTurn(
  conversationId: string, dataDir: string, userText: string, cursor: AntigravityCliTranscriptCursor | undefined,
  { maxAttempts = 5, retryDelayMs = 25, allowIncomplete = false }: ReadTurnEvidenceOptions = {},
): Promise<{ evidence: AntigravityCliTurnEvidence; matchedInput: boolean; failed?: boolean }> {
  const offset = cursor?.offset ?? 0;
  let previousFingerprint: string | undefined;
  let matchedInput = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const candidate = await withTranscript(conversationId, dataDir, async (file, info) => {
      if (info.size < offset || info.size - offset > MAX_NATIVE_BYTES) return;
      if (cursor && (info.dev !== cursor.device || info.ino !== cursor.inode ||
          digest(await readBytes(file, cursor.prefixOffset, offset)) !== cursor.prefixDigest)) return;
      if (info.size === offset) return RETRY;
      const bytes = await readBytes(file, offset, info.size);
      const end = bytes.lastIndexOf(0x0a) + 1;
      if (!end || (!allowIncomplete && end !== bytes.length)) return RETRY;
      const text = decode(bytes.subarray(0, end));
      const steps = text === undefined ? undefined : nativeSteps(text, cursor?.lastStep ?? -1);
      const snapshot = steps && evidenceFor(steps, userText, allowIncomplete);
      if (snapshot === undefined || snapshot === RETRY) return snapshot;
      return { ...snapshot, fingerprint: `${info.dev}:${info.ino}:${info.size}:${digest(bytes)}` };
    });
    if (candidate === undefined) return { evidence: {}, matchedInput };
    if (candidate !== RETRY) {
      matchedInput = true;
      const stable = maxAttempts <= 1 || candidate.fingerprint === previousFingerprint;
      if ((stable && !candidate.pending) || (attempt === maxAttempts && (allowIncomplete || (stable && candidate.failed))))
        return { evidence: candidate.evidence, matchedInput, failed: candidate.failed };
    }
    previousFingerprint = candidate === RETRY ? undefined : candidate.fingerprint;
    if (attempt < maxAttempts) await delay(retryDelayMs);
  }
  return { evidence: {}, matchedInput };
}

type SessionClosed = Extract<HarnessTurnEvent, { type: "session-closed" }>;
type TurnFailed = Extract<HarnessTurnEvent, { type: "turn-failed" }>;

function thirdPartyQuotaWarning(text: string, servedModel?: string): (HarnessQuotaUpdate & { message: string }) | undefined {
  const message = text.trim();
  const match = THIRD_PARTY_QUOTA_WARNING.exec(message);
  if (!match || (!match[1] && !match[2])) return;
  const [, , , days, hours, minutes, seconds] = match;
  const durationMs = (Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 +
    Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1_000;
  const now = Date.now(), reset = new Date(now + durationMs);
  const resetsAt = (reset.getTime() > now ? reset : new Date(now + 60_000)).toISOString();
  return {
    source: "runtime-error", state: "exhausted", checkedAt: new Date(now).toISOString(), message, bucket: "3p", updatedWindowBucket: "3p", resetsAt,
    ...(servedModel && { servedModel }),
    windows: [{ key: "3p-weekly", label: "3P 7d", bucket: "3p", status: "exhausted", usedPercent: 100, resetsAt }],
  };
}

type ActiveTurn = {
  messageId: string;
  finished: Promise<void>;
  toolCallCount: number;
  postToolText: string;
  rawDispatched?: true;
  preDispatchCancelled?: true;
  accepted?: true;
  heldTurnCompleted?: true;
  heldTurnFailed?: TurnFailed;
  deferredClosed?: SessionClosed;
};

export function wrapAntigravityCliSession(
  session: HarnessSession,
  { dataDir, evidenceOptions }: { dataDir: string; evidenceOptions?: ReadTurnEvidenceOptions },
): HarnessSession {
  let inFlight: ActiveTurn | undefined;
  let closedEvent: SessionClosed | undefined;
  let closing: Promise<void> | undefined;
  let sawTranscript = false;
  let lastUnconfirmed: { userText: string; cursorKey: string } | undefined;
  const listeners = new Set<(event: HarnessTurnEvent) => void>();
  const quotaListeners = new Set<(quota: HarnessQuotaUpdate) => void>();
  let unsubscribe: (() => void) | undefined;
  function emit(event: HarnessTurnEvent): void {
    for (const listener of listeners) {
      try { listener(event); } catch { /* A subscriber cannot break the session. */ }
    }
  }
  function emitQuota(quota: HarnessQuotaUpdate): void {
    for (const listener of quotaListeners) {
      try { listener(quota); } catch { /* A subscriber cannot break the session. */ }
    }
  }
  const offQuota = session.onQuota?.(emitQuota);
  function finishClose(event: SessionClosed): void {
    closedEvent = event;
    emit(event);
    listeners.clear();
    quotaListeners.clear();
    offQuota?.();
    unsubscribe?.();
  }
  unsubscribe = session.onEvent(event => {
    const turn = inFlight;
    if (turn?.rawDispatched) {
      if (event.type === "turn-completed" && event.result.messageId === turn.messageId) {
        turn.heldTurnCompleted = turn.accepted = true;
        return;
      }
      if ("messageId" in event && event.messageId === turn.messageId) {
        if (event.type === "tool-update") {
          turn.toolCallCount++;
          turn.postToolText = "";
        } else if (event.type === "text-delta") {
          turn.postToolText += event.delta;
        }
        if (event.type === "turn-started" || event.type === "text-delta" || event.type === "reasoning-delta" ||
            event.type === "tool-update" || event.type === "turn-failed") turn.accepted = true;
        if (event.type === "turn-failed") {
          turn.heldTurnFailed = event;
          return;
        }
      }
    }
    if (event.type === "session-closed") {
      if (inFlight?.rawDispatched) inFlight.deferredClosed = event;
      else finishClose(event);
      return;
    }
    emit(event);
  });
  if (closedEvent) unsubscribe();

  return {
    id: session.id,
    targetId: session.targetId,
    get nativeSessionId() { return session.nativeSessionId; },
    async status() {
      const status = await session.status();
      return status.state === "idle" && inFlight ? { ...status, state: "running" } : status;
    },
    async send(text, options = {}) {
      if (closing) throw conflict("Antigravity CLI session is closing.");
      if (inFlight) throw conflict("Antigravity CLI session already has an active turn.");
      const userText = text.trim();
      const messageId = options.messageId ?? randomUUID();
      let finishTurn!: () => void;
      const turn: ActiveTurn = {
        messageId, finished: new Promise<void>(resolve => { finishTurn = resolve; }), toolCallCount: 0, postToolText: "",
      };
      inFlight = turn;
      try {
        const nativeSessionId = session.nativeSessionId ?? "";
        const { cursor: baseline, hasTranscript } = await transcriptBaseline(nativeSessionId, dataDir);
        sawTranscript ||= hasTranscript;
        const cursorKey = baseline ? `${baseline.device}:${baseline.inode}:${baseline.offset}:${baseline.lastStep}:${baseline.prefixDigest}` : "";
        const skipEvidence = (!baseline && sawTranscript) ||
          (lastUnconfirmed?.userText === userText && lastUnconfirmed.cursorKey === cursorKey);
        if (turn.preDispatchCancelled) {
          const error = "Turn interrupted.";
          emit({ type: "turn-failed", messageId, error });
          return { messageId, nativeSessionId, accepted: false, complete: false, error };
        }

        turn.rawDispatched = true;
        const previousUnconfirmed = lastUnconfirmed;
        lastUnconfirmed = { userText, cursorKey };
        const readEvidence = async (allowIncomplete: boolean, sessionId = nativeSessionId) => {
          if (skipEvidence) return;
          const snapshot = await scanTurn(sessionId, dataDir, userText, baseline, { ...evidenceOptions, allowIncomplete });
          if (snapshot.matchedInput) {
            sawTranscript = true;
            lastUnconfirmed = undefined;
          }
          return snapshot;
        };
        const fail = (error: string, sessionId: string, evidence: AntigravityCliTurnEvidence, servedModel?: string) => {
          emit({ ...turn.heldTurnFailed, type: "turn-failed", messageId, error,
            nativeSessionId: sessionId, ...(servedModel && { servedModel }), ...(evidence.turnUsage && { turnUsage: evidence.turnUsage }) });
        };
        let result: HarnessTurnResult;
        try {
          const sendOptions: AcpSendOptions = {
            ...options, messageId,
            watchPromptActivity: skipEvidence ? undefined : touch => watchTurnActivity(nativeSessionId, dataDir, userText, baseline, touch),
          };
          result = await session.send(text, sendOptions);
        } catch (error) {
          if (!turn.accepted) {
            lastUnconfirmed = previousUnconfirmed;
            throw error;
          }
          const sessionId = session.nativeSessionId ?? nativeSessionId;
          const snapshot = await readEvidence(true, sessionId);
          fail(turn.heldTurnFailed?.error ?? (error instanceof Error ? error.message : String(error)), sessionId, snapshot?.evidence ?? {});
          throw error;
        }
        if (!result.accepted && !turn.accepted) {
          lastUnconfirmed = previousUnconfirmed;
          return result;
        }
        const incomplete = !result.accepted || !result.complete || Boolean(result.error);
        const candidateText = turn.toolCallCount > 0 ? turn.postToolText : (result.text ?? turn.postToolText);
        const quota = !incomplete ? thirdPartyQuotaWarning(candidateText, result.servedModel) : undefined;
        const snapshot = result.accepted ? await readEvidence(incomplete || quota !== undefined, result.nativeSessionId) : undefined;
        const enriched = { ...result, ...snapshot?.evidence };
        if (quota || incomplete || snapshot?.failed) {
          const error = quota ? `Quota exhausted (rate_limit): ${quota.message}` : result.error ?? turn.heldTurnFailed?.error ??
            (snapshot?.failed ? "Antigravity CLI transcript reported a failed turn." : "Turn interrupted.");
          if (quota) emitQuota(quota);
          fail(error, result.nativeSessionId, snapshot?.evidence ?? {}, result.servedModel);
          const { observedModel: _model, toolObservable: _observable, toolCalls: _calls, ...failed } = enriched;
          return { ...failed, complete: false, error };
        }
        emit({ type: "turn-completed", result: enriched });
        return enriched;
      } finally {
        inFlight = undefined;
        finishTurn();
        if (turn.deferredClosed) finishClose(turn.deferredClosed);
      }
    },
    async interrupt() {
      if (inFlight && !inFlight.rawDispatched) inFlight.preDispatchCancelled = true;
      else await session.interrupt?.();
    },
    onEvent(listener) {
      if (closedEvent) {
        try { listener(closedEvent); } catch { /* A subscriber cannot break the session. */ }
        return () => {};
      }
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onQuota(listener) {
      if (!closedEvent) quotaListeners.add(listener);
      return () => { quotaListeners.delete(listener); };
    },
    steer: session.steer?.bind(session),
    history: session.history?.bind(session),
    fileSize: session.fileSize?.bind(session),
    async close() {
      return closing ??= (async () => {
        const turn = inFlight;
        if (turn?.rawDispatched && !turn.heldTurnCompleted && !turn.heldTurnFailed) {
          let interrupted = false;
          try {
            if (session.interrupt) {
              await session.interrupt();
              interrupted = true;
            }
          } catch { /* Closing the transport settles an interrupted or unsupported prompt. */ }
          if (!interrupted) {
            await session.close();
            await turn.finished;
            return;
          }
        }
        if (turn && !turn.rawDispatched) turn.preDispatchCancelled = true;
        await turn?.finished;
        await session.close();
      })();
    },
  };
}
