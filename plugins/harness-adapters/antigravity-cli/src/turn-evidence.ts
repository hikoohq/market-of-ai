import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  conflict, type HarnessSession, type HarnessTurnEvent, type HarnessTurnResult, type HarnessTurnUsage,
} from "@hikoo-core/ai-law-contracts";
import { isPathWithin, readJsonlWindow } from "@hikoo-core/ai-tide-core";
import { checkNativeSessionId } from "@hikoo-core/ai-tide-core/adapter";

export const ANTIGRAVITY_CLI_TURN_USAGE_SOURCE = "antigravity_cli_native_transcript_planner_steps" as const;

const MAX_NATIVE_BYTES = 32 * 1024 * 1024;
const CURSOR_WINDOW_BYTES = 512 * 1024;
const RETRY = Symbol("retry transcript read");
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

export async function readAntigravityCliBaseline(
  conversationId: string, dataDir: string,
): Promise<AntigravityCliTranscriptCursor | undefined> {
  const cursor = await withTranscript(conversationId, dataDir, async (file, info) => {
    const offset = info.size;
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
  return cursor === RETRY ? undefined : cursor;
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

function nativeUsage(planners: Step[]): HarnessTurnUsage | undefined {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  for (const { row } of planners) {
    const { input_tokens: input, cache_read_tokens: cached, cache_write_tokens: written, output_tokens: output } = row;
    if (!isCount(input) || !isCount(cached) || !isCount(output) || (written !== undefined && written !== 0)) return;
    inputTokens += input + cached;
    cachedInputTokens += cached;
    outputTokens += output;
  }
  if (!isCount(inputTokens) || !isCount(cachedInputTokens) || !isCount(outputTokens)) return;
  return { source: ANTIGRAVITY_CLI_TURN_USAGE_SOURCE, responseIds: planners.map(({ step }) => `step-${step}`),
    inputTokens, cachedInputTokens, outputTokens };
}

function evidenceFor(steps: Step[], userText: string): AntigravityCliTurnEvidence | typeof RETRY | undefined {
  const inputs = steps.filter(({ row }) => row.type === "USER_INPUT");
  const [input] = inputs;
  if (steps.some(({ row, step }) => (!input || step < input.step) && (row.type === "PLANNER_RESPONSE" || row.type === "GENERIC"))) return;
  if (!input) return RETRY;
  const submitted = submittedText(input.row);
  if (inputs.length !== 1 || (submitted !== userText && !submitted.endsWith(`\n\n${userText}`))) return;

  const after = steps.filter(({ step }) => step > input.step);
  const planners = after.filter(({ row }) => row.type === "PLANNER_RESPONSE");
  if (planners.some(({ row }) => row.status !== "DONE" && row.status !== "RUNNING" && row.status !== "PENDING")) return;
  if (!planners.length || planners.some(({ row }) => row.status !== "DONE")) return RETRY;

  const model = string(planners[0].row.model)?.trim();
  const observedModel = model && planners.every(({ row }) => string(row.model)?.trim() === model) ? model : undefined;
  const turnUsage = after.some(({ row }) => row.type === "CHECKPOINT") ? undefined : nativeUsage(planners);
  return { ...(observedModel && { observedModel }), ...(turnUsage && { turnUsage }) };
}

export async function readAntigravityCliTurnEvidence(
  conversationId: string, dataDir: string, userText: string, cursor: AntigravityCliTranscriptCursor | undefined,
  { maxAttempts = 5, retryDelayMs = 25 }: ReadTurnEvidenceOptions = {},
): Promise<AntigravityCliTurnEvidence> {
  const offset = cursor?.offset ?? 0;
  let previousFingerprint: string | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const candidate = await withTranscript(conversationId, dataDir, async (file, info) => {
      if (info.size < offset || info.size - offset > MAX_NATIVE_BYTES) return;
      if (cursor && (info.dev !== cursor.device || info.ino !== cursor.inode ||
          digest(await readBytes(file, cursor.prefixOffset, offset)) !== cursor.prefixDigest)) return;
      if (info.size === offset) return RETRY;
      const bytes = await readBytes(file, offset, info.size);
      if (bytes.at(-1) !== 0x0a) return RETRY;
      const text = decode(bytes);
      const steps = text === undefined ? undefined : nativeSteps(text, cursor?.lastStep ?? -1);
      const evidence = steps && evidenceFor(steps, userText);
      if (evidence === undefined || evidence === RETRY) return evidence;
      return { evidence, fingerprint: `${info.dev}:${info.ino}:${info.size}:${digest(bytes)}` };
    });
    if (candidate === undefined) return {};
    if (candidate !== RETRY && (maxAttempts <= 1 || candidate.fingerprint === previousFingerprint)) return candidate.evidence;
    previousFingerprint = candidate === RETRY ? undefined : candidate.fingerprint;
    if (attempt < maxAttempts) await delay(retryDelayMs);
  }
  return {};
}

type SessionClosed = Extract<HarnessTurnEvent, { type: "session-closed" }>;
type ActiveTurn = {
  finished: Promise<void>;
  rawDispatched?: true;
  preDispatchCancelled?: true;
  heldTurnCompleted?: true;
  deferredClosed?: SessionClosed;
};

export function wrapAntigravityCliSession(
  session: HarnessSession,
  { dataDir, evidenceOptions }: { dataDir: string; evidenceOptions?: ReadTurnEvidenceOptions },
): HarnessSession {
  let inFlight: ActiveTurn | undefined;
  let closedEvent: SessionClosed | undefined;
  let sawTranscript = false;
  let lastUnconfirmed: { userText: string; cursorKey: string } | undefined;
  const listeners = new Set<(event: HarnessTurnEvent) => void>();
  let unsubscribe: (() => void) | undefined;
  function emit(event: HarnessTurnEvent): void {
    for (const listener of listeners) {
      try { listener(event); } catch { /* A subscriber cannot break the session. */ }
    }
  }
  function finishClose(event: SessionClosed): void {
    closedEvent = event;
    emit(event);
    listeners.clear();
    unsubscribe?.();
  }
  unsubscribe = session.onEvent(event => {
    if (event.type === "turn-completed" && inFlight) {
      inFlight.heldTurnCompleted = true;
      return;
    }
    if (event.type === "session-closed") {
      if (inFlight?.heldTurnCompleted) inFlight.deferredClosed = event;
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
      if (inFlight) throw conflict("Antigravity CLI session already has an active turn.");
      const userText = text.trim();
      const messageId = options.messageId ?? randomUUID();
      let finishTurn!: () => void;
      const turn: ActiveTurn = { finished: new Promise<void>(resolve => { finishTurn = resolve; }) };
      inFlight = turn;
      try {
        const nativeSessionId = session.nativeSessionId ?? "";
        const baseline = await readAntigravityCliBaseline(nativeSessionId, dataDir);
        const cursorKey = baseline ? `${baseline.device}:${baseline.inode}:${baseline.offset}:${baseline.lastStep}:${baseline.prefixDigest}` : "";
        const skipEvidence = (!baseline && sawTranscript) ||
          (lastUnconfirmed?.userText === userText && lastUnconfirmed.cursorKey === cursorKey);
        if (baseline) sawTranscript = true;
        if (turn.preDispatchCancelled) {
          const error = "Turn interrupted.";
          emit({ type: "turn-failed", messageId, error });
          return { messageId, nativeSessionId, accepted: false, complete: false, error };
        }

        turn.rawDispatched = true;
        lastUnconfirmed = { userText, cursorKey };
        const result = await session.send(text, { ...options, messageId });
        if (!result.complete || result.error) return result;
        lastUnconfirmed = undefined;

        const evidence = skipEvidence ? {} : await readAntigravityCliTurnEvidence(nativeSessionId, dataDir, userText, baseline, evidenceOptions);
        if (evidence.observedModel || evidence.turnUsage) sawTranscript = true;
        const enriched = { ...result, ...evidence };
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
    steer: session.steer?.bind(session),
    history: session.history?.bind(session),
    fileSize: session.fileSize?.bind(session),
    async close() {
      if (inFlight?.heldTurnCompleted) await inFlight.finished;
      return session.close();
    },
  };
}
