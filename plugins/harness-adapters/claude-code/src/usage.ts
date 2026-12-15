import { basename, join } from "node:path";
import type { HarnessReadUsageOptions } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageId, usageJsonLines } from "@hikoo-core/ai-tide-core/adapter";
import { CLAUDE_TARGET_ID } from "./location.js";
import { claudeConfigDir } from "./native.js";
import { asRecord, asString } from "./transcript.js";

const parserVersion = 3;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

export async function readUsage(options: HarnessReadUsageOptions = {}) {
  const override = process.env.HIKOO_NATIVE_CLAUDE_DIR;
  const targets = await collectExtraUsageTargets(override ?? claudeConfigDir(), options.extraDirs,
    (root, extra) => walkFiles(override !== undefined && !extra ? root : join(root, "projects"), ".jsonl"));
  return scanLocalUsage(CLAUDE_TARGET_ID, targets, options, async function* (file, path, size, { root }) {
    let index = 0;
    for await (const row of usageJsonLines(file, size)) {
      index++;
      const message = asRecord(row.message), usage = asRecord(message?.usage);
      if (!message || !usage || (row.type !== "assistant" && message.role !== "assistant")) continue;
      const stamp = row.timestamp, date = new Date(typeof stamp === "number" || typeof stamp === "string" ? stamp : NaN);
      const freshInputTokens = count(usage.input_tokens) ?? count(usage.prompt_tokens);
      const reasoningTokens = count(asRecord(usage.output_tokens_details)?.thinking_tokens)
        ?? count(asRecord(usage.completion_tokens_details)?.thinking_tokens);
      const outputTokens = count(usage.output_tokens) ?? count(usage.completion_tokens);
      if (!Number.isFinite(date.getTime()) || freshInputTokens === undefined || (outputTokens === undefined && reasoningTokens === undefined)) continue;
      const creation = asRecord(usage.cache_creation), responseId = asString(message.id) ?? undefined;
      const nativeSessionId = asString(row.sessionId) ?? basename(path, ".jsonl");
      const id = usageId(root, responseId ?? `${path}:${index}`);
      if (!id) continue;
      yield { id, nativeSessionId, responseId,
        ts: date.toISOString(), model: asString(message.model) ?? undefined, workspacePath: asString(row.cwd) ?? undefined,
        freshInputTokens, outputTokens, reasoningTokens, cacheReadTokens: count(usage.cache_read_input_tokens),
        cacheWriteTokens: count(usage.cache_creation_input_tokens) ?? (creation
          ? (count(creation.ephemeral_5m_input_tokens) ?? 0) + (count(creation.ephemeral_1h_input_tokens) ?? 0) : undefined),
      };
    }
  }, parserVersion);
}
