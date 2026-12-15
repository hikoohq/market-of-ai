import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { HarnessReadUsageOptions } from "@hikoo-core/ai-law-contracts";
import { isPathWithin, walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@hikoo-core/ai-tide-core/adapter";
import { KIMI_TARGET_ID, nativeKimiDir } from "./shared.js";

async function readSessionWorkDir(root: string, sessionDir: string): Promise<string | undefined> {
  // Layout: <root>/sessions/<wd>/<session>/agents/<agent>/wire.jsonl -> state.json is 2 levels up
  const statePath = join(sessionDir, "state.json");
  if (!isPathWithin(root, statePath)) return;
  try {
    const file = await open(statePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 1024 * 1024) return;
      return usageText(usageObject(JSON.parse(await file.readFile("utf8")))?.workDir);
    } finally { await file.close(); }
  } catch {
    return undefined;
  }
}

export async function readKimiUsage(options: HarnessReadUsageOptions = {}) {
  const home = resolve(process.env.HIKOO_NATIVE_KIMI_DIR || nativeKimiDir());
  const targets = await collectExtraUsageTargets(home, options.extraDirs, async root =>
    (await walkFiles(join(root, "sessions"), ".jsonl")).filter(path => basename(path) === "wire.jsonl"));
  return scanLocalUsage(KIMI_TARGET_ID, targets, options, async function* (file, filePath, size, target) {
    const actual = await realpath(filePath).catch(() => filePath);
    const agents = dirname(dirname(actual));
    const sessionDir = dirname(agents);
    const workspacePath = await readSessionWorkDir(target.root, sessionDir);
    let lineIndex = 0;
    for await (const row of usageJsonLines(file, size)) {
      lineIndex += 1;
      if (row.type !== "usage.record") continue;
      const usage = usageObject(row.usage);
      const ts = usageTime(row.time);
      const freshInputTokens = usageCount(usage?.inputOther);
      const outputTokens = usageCount(usage?.output);
      const id = usageId(target.root, filePath, usageText(row.agentId) ?? "main", String(row.time ?? ""), String(lineIndex));
      if (!id || !ts || (freshInputTokens === undefined && outputTokens === undefined)) continue;
      const rawModel = usageText(row.model);
      const slash = rawModel?.indexOf("/") ?? -1;
      const model = rawModel && slash > 0 ? rawModel.slice(slash + 1) : rawModel;
      yield {
        id,
        ts,
        nativeSessionId: basename(agents) === "agents" ? basename(sessionDir) : undefined,
        model,
        upstreamModel: rawModel && slash > 0 ? rawModel : undefined,
        ...(workspacePath && { workspacePath }),
        freshInputTokens,
        outputTokens,
        cacheReadTokens: usageCount(usage?.inputCacheRead),
        cacheWriteTokens: usageCount(usage?.inputCacheCreation),
      };
    }
  });
}
