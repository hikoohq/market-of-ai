import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { HarnessReadUsageOptions, HarnessTurnUsage } from "@hikoo-core/ai-law-contracts";
import { checkNativeSessionId, collectExtraUsageTargets, scanLocalUsage, usageCount, usageId, usageJsonLines,
  usageText, usageTime } from "@hikoo-core/ai-tide-core/adapter";

export const ANTIGRAVITY_CLI_TURN_USAGE_SOURCE = "antigravity_cli_native_transcript_planner_steps";
const MAX_USAGE_BYTES = 64 * 1024 * 1024;
type Row = Record<string, unknown>;

function usageStep(row: Row) {
  if (row.type !== "PLANNER_RESPONSE" && row.type !== "CHECKPOINT") return;
  const step = usageCount(row.step_index);
  const freshInputTokens = usageCount(row.input_tokens);
  const cacheReadTokens = usageCount(row.cache_read_tokens);
  const cacheWriteTokens = usageCount(row.cache_write_tokens);
  const outputTokens = usageCount(row.output_tokens);
  if (step === undefined || freshInputTokens === undefined || cacheReadTokens === undefined || outputTokens === undefined ||
      (row.cache_write_tokens !== undefined && cacheWriteTokens === undefined)) return;
  const inputTokens = freshInputTokens + cacheReadTokens + (cacheWriteTokens ?? 0);
  if (!Number.isSafeInteger(inputTokens) || (row.status !== "DONE" && inputTokens === 0 && outputTokens === 0)) return;
  return { responseId: `step-${step}`, freshInputTokens, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens };
}

export function nativeTurnUsage(rows: Row[], { allowIncomplete = false } = {}): HarnessTurnUsage | undefined {
  const responseIds: string[] = [];
  let inputTokens = 0, cachedInputTokens = 0, outputTokens = 0;
  let cacheWriteInputTokens: number | undefined;
  for (const row of rows) {
    if (row.type !== "PLANNER_RESPONSE" && row.type !== "CHECKPOINT") continue;
    const step = row.status === "RUNNING" || row.status === "PENDING" ? undefined : usageStep(row);
    if (!step) {
      if (!allowIncomplete) return;
      continue;
    }
    responseIds.push(step.responseId);
    inputTokens += step.inputTokens;
    cachedInputTokens += step.cacheReadTokens;
    outputTokens += step.outputTokens;
    if (step.cacheWriteTokens !== undefined) cacheWriteInputTokens = (cacheWriteInputTokens ?? 0) + step.cacheWriteTokens;
  }
  if (!responseIds.length || ![inputTokens, cachedInputTokens, outputTokens, cacheWriteInputTokens ?? 0].every(Number.isSafeInteger)) return;
  return { source: ANTIGRAVITY_CLI_TURN_USAGE_SOURCE, responseIds, inputTokens, cachedInputTokens, outputTokens,
    ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }) };
}

export async function readUsage(targetId: string, dataDir: string, options: HarnessReadUsageOptions = {}) {
  const targets = await collectExtraUsageTargets(dataDir, options.extraDirs, async (root, extra) => {
    const brains = extra ? [join(root, ".gemini", "antigravity-cli", "brain"), join(root, "brain")] : [join(root, "brain")];
    const canonicalRoot = await realpath(root).catch(() => undefined);
    if (!canonicalRoot) return [];
    const sessions = new Map<string, string>();
    for (const brain of brains) {
      const canonicalBrain = join(canonicalRoot, relative(root, brain));
      if (await realpath(brain).catch(() => undefined) !== canonicalBrain) continue;
      const entries = await readdir(brain, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || sessions.has(entry.name)) continue;
        let sessionId: string;
        try { sessionId = checkNativeSessionId(entry.name); } catch { continue; }
        const logs = join(brain, sessionId, ".system_generated", "logs");
        for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
          const path = join(logs, name);
          const info = await lstat(path).catch(() => undefined);
          if (!info?.isFile() || await realpath(path).catch(() => undefined) !== join(canonicalBrain, sessionId, ".system_generated", "logs", name)) continue;
          sessions.set(sessionId, path);
          break;
        }
      }
    }
    return [...sessions.values()];
  });
  return scanLocalUsage(targetId, targets, options, async function* (file, path, size, target) {
    if (size <= 0 || size > MAX_USAGE_BYTES) return;
    const nativeSessionId = basename(dirname(dirname(dirname(path))));
    let model: string | undefined, workspacePath: string | undefined;
    for await (const row of usageJsonLines(file, size)) {
      model = usageText(row.model)?.trim() ?? model;
      if (typeof row.cwd === "string" && isAbsolute(row.cwd)) workspacePath = row.cwd;
      const step = usageStep(row);
      if (!step) continue;
      const ts = usageTime(row.created_at);
      const id = usageId(target.root, nativeSessionId, step.responseId);
      if (ts && id) yield { id, ts, nativeSessionId, model, workspacePath, ...step };
    }
  });
}
