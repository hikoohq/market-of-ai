import type { FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { HarnessReadUsageOptions } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageId, usageJsonLines, type LocalUsageScanTarget } from "@hikoo-core/ai-tide-core/adapter";
import { asRecord, asString } from "./app-server.js";
import { codexHistoryHome } from "./history.js";
import { CODEX_TARGET_ID } from "./location.js";

const countFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

function tokenUsage(raw: unknown): Partial<Record<(typeof countFields)[number], number>> | undefined {
  const usage = asRecord(raw);
  const input = count(usage?.input_tokens) ?? count(usage?.prompt_tokens);
  const output = count(usage?.output_tokens) ?? count(usage?.completion_tokens);
  const inputDetails = asRecord(usage?.input_tokens_details ?? usage?.prompt_tokens_details);
  const outputDetails = asRecord(usage?.output_tokens_details ?? usage?.completion_tokens_details);
  const cacheReadTokens = count(inputDetails?.cached_tokens) ?? count(inputDetails?.cached_input_tokens)
    ?? count(usage?.cached_tokens) ?? count(usage?.cached_input_tokens);
  const cacheWriteTokens = count(inputDetails?.cache_creation_tokens) ?? count(inputDetails?.cache_write_tokens)
    ?? count(inputDetails?.cache_write_input_tokens) ?? count(usage?.cache_creation_tokens)
    ?? count(usage?.cache_write_tokens) ?? count(usage?.cache_write_input_tokens);
  const reasoningTokens = count(outputDetails?.reasoning_tokens) ?? count(outputDetails?.reasoning_output_tokens)
    ?? count(usage?.reasoning_tokens) ?? count(usage?.reasoning_output_tokens);
  if (input === undefined || (output === undefined && reasoningTokens === undefined)) return;
  return { inputTokens: Math.max(input, (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)),
    outputTokens: Math.max(output ?? 0, reasoningTokens ?? 0), cacheReadTokens, cacheWriteTokens, reasoningTokens };
}

async function* readRows(file: FileHandle, path: string, size: number, { root }: LocalUsageScanTarget) {
  let cwd: string | undefined, model: string | undefined, nativeSessionId: string | undefined;
  let previous: ReturnType<typeof tokenUsage>, index = 0;
  for await (const row of usageJsonLines(file, size)) {
    index++;
    const payload = asRecord(row.payload) ?? row;
    if (row.type === "session_meta" || row.type === "turn_context") {
      cwd = asString(payload.cwd) ?? cwd;
      model = asString(payload.model) ?? model;
      if (row.type === "session_meta") {
        nativeSessionId = asString(payload.id) ?? nativeSessionId;
        previous = undefined;
      }
      continue;
    }
    if (payload.type !== "token_count") continue;
    const info = asRecord(payload.info), total = tokenUsage(info?.total_token_usage);
    let usage = tokenUsage(info?.last_token_usage);
    if (total) {
      const prior = previous;
      previous = total;
      if (prior) {
        const delta = countFields.map(field => (total[field] ?? 0) - (prior[field] ?? 0));
        if (delta.every(value => value === 0)) continue;
        if (delta.every(value => value >= 0)) usage = Object.fromEntries(countFields.flatMap((field, at) =>
          total[field] !== undefined || prior[field] !== undefined ? [[field, delta[at]]] : []));
      }
    }
    const stamp = row.timestamp ?? payload.timestamp;
    const date = new Date(typeof stamp === "number" || typeof stamp === "string" ? stamp : NaN);
    const id = usageId(root, nativeSessionId ?? path, String(index));
    if (usage && id && Number.isFinite(date.getTime())) yield { ...usage, id, nativeSessionId, ts: date.toISOString(),
      model: asString(payload.model) ?? asString(info?.model) ?? model, workspacePath: asString(payload.cwd) ?? cwd };
  }
}

export async function readUsage(options: HarnessReadUsageOptions = {}) {
  const overrideDir = process.env.HIKOO_NATIVE_CODEX_DIR;
  const home = resolve(process.env.CODEX_HOME || codexHistoryHome());
  const targets = await collectExtraUsageTargets(overrideDir || home, options.extraDirs, async (root, extra) => {
    if (overrideDir && !extra) return walkFiles(root, ".jsonl");
    return (await Promise.all(["sessions", "archived_sessions"].map(dir => walkFiles(join(root, dir), ".jsonl")))).flat();
  });
  return scanLocalUsage(CODEX_TARGET_ID, targets, options, readRows);
}
