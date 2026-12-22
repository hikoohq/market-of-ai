import { resolve } from "node:path";
import { type HarnessSessionOptions, type HarnessLaunchPlan } from "@hikoo-core/ai-law-contracts";
import { ensureDir } from "@hikoo-core/ai-tide-core";
import { effectiveSessionPermissionMode, gatewayBaseUrl } from "@hikoo-core/ai-tide-core/adapter";
import { openCodeGatewayModel, openCodeGatewayModels, openCodeHostMcpNames } from "../launch.js";
import { buildOpenCodeMcpConfig } from "../mcp-config.js";
import { asRecord, MODEL_KEY_ENV, openCodeEnv } from "../shared.js";

export const HIKOO_AGENT = "hikoo";

const packages = {
  "openai-chat": "aisdk:@ai-sdk/openai-compatible",
  "openai-responses": "aisdk:@ai-sdk/openai",
  "anthropic-messages": "aisdk:@ai-sdk/anthropic",
} as const;

export function openCodeV2Model(options: HarnessSessionOptions) {
  const endpoint = options.modelEndpoint;
  if (!endpoint) return options.model;
  const model = openCodeGatewayModel(endpoint, options.model);
  return model ? `${endpoint.providerId?.trim() || "vortex-gateway"}/${model}` : undefined;
}

export async function prepareOpenCodeV2(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
  const environment = options.environment;
  for (const dir of new Set([environment?.homeDir, environment?.configDir,
    environment?.dataDir, environment?.stateDir, environment?.cacheDir, environment?.tempDir])) {
    if (dir) await ensureDir(dir);
  }
  const env = openCodeEnv(environment);
  configureOpenCodeV2(options, env);
  return { command: resolve(options.entryPath), args: ["acp"], cwd: resolve(options.cwd), env };
}

export function configureOpenCodeV2(options: HarnessSessionOptions, env: Record<string, string>) {
  const config: Record<string, unknown> = {};
  const permissionMode = effectiveSessionPermissionMode(options);
  if (permissionMode !== "inherit") {
    const allowed = permissionMode === "full-access" ? [] : ["read", "glob", "grep", "list"];
    if (permissionMode === "edits") allowed.push("edit");
    if (permissionMode !== "full-access") allowed.push(...openCodeHostMcpNames(options).map(name => `${name}_*`));
    config.permissions = [
      { action: "*", resource: "*", effect: permissionMode === "full-access" ? "allow" : "deny" },
      ...allowed.map(action => ({ action, resource: "*", effect: "allow" })),
    ];
  }
  const endpoint = options.modelEndpoint;
  const model = openCodeV2Model(options);
  const effort = options.reasoningEffort;
  if (model) config.model = model;
  if (endpoint) {
    const providerId = endpoint.providerId?.trim() || "vortex-gateway";
    const modelRows = openCodeGatewayModels(endpoint, openCodeGatewayModel(endpoint, options.model), options.contextWindowTokens, 2);
    config.providers = {
      [providerId]: {
        name: providerId,
        package: packages[endpoint.protocol ?? "openai-chat"],
        settings: { baseURL: gatewayBaseUrl(endpoint.baseUrl, true), apiKey: `{env:${MODEL_KEY_ENV}}` },
        models: Object.fromEntries(Object.entries(modelRows).map(([id, row]) => [id, {
          ...row,
          capabilities: {
            tools: true, input: ["text", "image"], output: ["text"],
            ...(effort && effort !== "default" ? { reasoning: { supported: true, effort: [effort] } } : {}),
          },
        }])),
      },
    };
    config.policies = [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: providerId, effect: "allow" },
    ];
    env[MODEL_KEY_ENV] = endpoint.apiKey;
  }
  if (options.systemPrompt) {
    config.agents = { [HIKOO_AGENT]: { mode: "primary", system: options.systemPrompt } };
    config.default_agent = HIKOO_AGENT;
  }
  if (options.skills?.length) config.skills = [...new Set(options.skills.map(skill => resolve(skill.dirPath)))];
  if (options.mcpServers?.length) {
    const servers = buildOpenCodeMcpConfig(options);
    for (const server of Object.values(servers)) server.codemode = false;
    config.mcp = { servers };
  }
  let inherited: Record<string, unknown> | null = null;
  if (env.OPENCODE_CONFIG_CONTENT) {
    try { inherited = asRecord(JSON.parse(env.OPENCODE_CONFIG_CONTENT)); }
    catch { /* The adapter's explicit settings still apply. */ }
    if (!inherited) delete env.OPENCODE_CONFIG_CONTENT;
  }
  if (Object.keys(config).length) env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...inherited, ...config });
}
