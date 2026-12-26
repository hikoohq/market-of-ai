import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { invalidArgument, type HarnessSessionOptions, type HarnessTuiPrepareOptions, type HarnessTuiPreparedLaunch } from "@hikoo-core/ai-law-contracts";
import { ensureDir } from "@hikoo-core/ai-tide-core";
import { createTuiTempDir, mountSkillDirectory, prepareStandardCliTuiLaunch, resolveMcpPairs } from "@hikoo-core/ai-tide-core/adapter";
import { buildClaudeEnv, claudeLaunchContext } from "./artifacts.js";
import { claudeSessionTarget, restoreClaudeHistory } from "./transcript.js";

async function mountClaudeTools(args: string[], dir: string, options: HarnessSessionOptions) {
  if (options.mcpServers?.length) {
    const mcpServers = Object.fromEntries(options.mcpServers.map(server => [server.name, server.transport === "stdio"
      ? { command: server.command, args: server.args ?? [], cwd: server.cwd, env: resolveMcpPairs(server.env) }
      : { type: server.transport, url: server.url, headers: resolveMcpPairs(server.headers) }]));
    const file = join(dir, "mcp.json");
    await writeFile(file, JSON.stringify({ mcpServers }), { mode: 0o600 });
    args.push("--mcp-config", file, "--strict-mcp-config", "--allowedTools", options.mcpServers.map(s => "mcp__" + s.name + "__*").join(","));
  }
  if (options.systemPrompt?.trim()) {
    const file = join(dir, "system-prompt.md");
    await writeFile(file, options.systemPrompt, { mode: 0o600 });
    args.push("--append-system-prompt-file", file);
  }
  if (options.skills?.length) {
    const plugin = join(dir, "skills-plugin");
    await mkdir(join(plugin, ".claude-plugin"), { recursive: true });
    await writeFile(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "hikoo-frozen-skills", version: "1.0.0" }));
    const skills = await ensureDir(join(plugin, "skills"));
    for (const skill of options.skills) {
      if (!skill.name || /[\\/]|^\.\.?$/.test(skill.name)) throw invalidArgument("Claude Code received an invalid Skill name.");
      await mountSkillDirectory(resolve(skill.dirPath), join(skills, skill.name));
    }
    args.push("--plugin-dir", plugin);
  }
}

export async function prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions): Promise<HarnessTuiPreparedLaunch> {
  const { options, sandboxTempRoot } = prepareOptions;
  const spec = options.environment;
  const launchEnv = buildClaudeEnv(options);
  launchEnv.HOME = spec?.env?.HOME ?? spec?.homeDir ?? launchEnv.HOME;
  const prepared = await prepareStandardCliTuiLaunch({ prepareOptions, env: launchEnv });
  const { env, args } = prepared;
  const configDir = resolve(spec?.configDir ?? spec?.homeDir ?? env.CLAUDE_CONFIG_DIR ?? join(env.HOME, ".claude"));
  env.CLAUDE_CONFIG_DIR = configDir;
  if (spec?.env?.TMPDIR && spec.env.TMPDIR === spec.env.TMP && spec.env.TMPDIR === spec.env.TEMP)
    env.CLAUDE_CODE_TMPDIR = spec.env.TMPDIR;
  const historyDir = spec?.accountDir ? spec.stateDir : undefined;
  const { nativeSessionId, resume } = await claudeSessionTarget(configDir, options.nativeSessionId, historyDir);
  if (resume && historyDir) await restoreClaudeHistory(configDir, historyDir, nativeSessionId);
  args.push(resume ? "--resume" : "--session-id", nativeSessionId);
  const permissionMode = options.omitTools ? undefined : options.permissionMode;
  if (permissionMode && permissionMode !== "inherit") {
    const mode = { "read-only": "plan", edits: "acceptEdits", "full-access": "bypassPermissions" }[permissionMode];
    args.push("--permission-mode", mode);
  }
  const context = claudeLaunchContext(options);
  if (context.model) args.push("--model", context.model);
  if (options.reasoningEffort) args.push("--effort", options.reasoningEffort);
  let cleanup: (() => Promise<void>) | undefined;
  if (options.modelEndpoint || options.mcpServers?.length || options.systemPrompt?.trim() || options.skills?.length) {
    const material = await createTuiTempDir(sandboxTempRoot ?? spec?.tempDir);
    cleanup = material.cleanup;
    try {
      if (options.modelEndpoint) {
        const settingsPath = join(material.dir, "settings.json");
        await writeFile(settingsPath, JSON.stringify({ env: {
          ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
          ...(options.modelEndpoint.apiKey && { ANTHROPIC_AUTH_TOKEN: "" }),
        } }), { mode: 0o600 });
        args.push("--settings", settingsPath);
      }
      await mountClaudeTools(args, material.dir, options);
    } catch (error) {
      await cleanup().catch(() => {});
      throw error;
    }
  }
  for (const dir of new Set(options.extraDirs?.map(path => resolve(options.cwd, path)))) args.push("--add-dir", dir);
  return { ...prepared, nativeSessionId, cleanup };
}
