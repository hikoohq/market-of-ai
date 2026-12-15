import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { HarnessReadUsageOptions } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@hikoo-core/ai-tide-core/adapter";

export async function findCodebuddySessionFile(configDir: string, sessionId: string): Promise<string | undefined> {
  const root = join(resolve(configDir), "projects");
  const paths = (await walkFiles(root, ".jsonl"))
    .filter(path => dirname(dirname(path)) === root && basename(path, ".jsonl") === sessionId);
  return paths.length === 1 ? paths[0] : undefined;
}

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const targets = await collectExtraUsageTargets(configDir, options.extraDirs, async root => {
    const profiles = basename(root) === "hikoo-profile" ? [root] : [root, join(root, "hikoo-profile")];
    const files = await Promise.all(profiles.map(async profile => {
      const projects = join(profile, "projects");
      return (await walkFiles(projects, ".jsonl")).filter(path => dirname(dirname(path)) === projects);
    }));
    return files.flat();
  });
  return scanLocalUsage(targetId, targets, options, async function* (file, path, size) {
    const profileDir = dirname(dirname(dirname(path)));
    const profileRoot = await realpath(profileDir).catch(() => profileDir);
    for await (const row of usageJsonLines(file, size)) {
      if (row.type !== "message" || row.role !== "assistant" || row.sessionId !== basename(path, ".jsonl")) continue;
      const message = usageObject(row.message), usage = usageObject(message?.usage);
      const id = usageId(profileRoot, row.sessionId, row.id), ts = usageTime(row.timestamp);
      const freshInputTokens = usageCount(usage?.input_tokens), outputTokens = usageCount(usage?.output_tokens);
      if (!id || !ts || (freshInputTokens === undefined && outputTokens === undefined)) continue;
      yield { id, ts, nativeSessionId: usageText(row.sessionId), responseId: usageText(message?.id), model: usageText(message?.model),
        freshInputTokens, outputTokens, cacheReadTokens: usageCount(usage?.cache_read_input_tokens),
        cacheWriteTokens: usageCount(usage?.cache_creation_input_tokens) };
    }
  });
}
