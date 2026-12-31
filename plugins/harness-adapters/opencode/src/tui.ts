import { resolve } from "node:path";
import { failedPrecondition, type HarnessSessionOptions, type HarnessTuiPrepareOptions,
  type HarnessTuiPreparedLaunch } from "@hikoo-core/ai-law-contracts";
import { prepareStandardCliTuiLaunch, resolveMcpPairs } from "@hikoo-core/ai-tide-core/adapter";
import { openCodeGatewayModel, openCodeGatewayModels, openCodeV1Permission } from "./launch.js";
import { configureOpenCodeV2, HIKOO_AGENT } from "./v2/launch.js";

function configureOpenCode(options: HarnessSessionOptions, env: Record<string, string>, major: 1 | 2) {
  const { configDir, dataDir, stateDir, cacheDir } = options.environment ?? {};
  for (const [key, value] of Object.entries({
    XDG_CONFIG_HOME: configDir, XDG_DATA_HOME: dataDir, XDG_STATE_HOME: stateDir, XDG_CACHE_HOME: cacheDir,
  })) {
    if (value) env[key] = resolve(value);
  }
  if (major === 2) return configureOpenCodeV2(options, env);
  const content: Record<string, unknown> = {};
  const prompt = !options.nativeSessionId && options.systemPrompt;
  if (prompt) {
    content.agent = { [HIKOO_AGENT]: { mode: "primary", prompt } };
    content.default_agent = HIKOO_AGENT;
  }
  const permission = openCodeV1Permission(options);
  if (permission) content.permission = permission;
  const endpoint = options.modelEndpoint;
  if (endpoint) {
    const provider = endpoint.providerId?.trim() || "vortex-gateway";
    const model = openCodeGatewayModel(endpoint, options.model);
    content.provider = { [provider]: {
      npm: endpoint.protocol === "anthropic-messages" ? "@ai-sdk/anthropic"
        : endpoint.protocol === "openai-responses" ? "@ai-sdk/openai" : "@ai-sdk/openai-compatible",
      options: { baseURL: endpoint.baseUrl, apiKey: "{env:VORTEX_OPENCODE_MODEL_KEY}" },
      models: openCodeGatewayModels(endpoint, model, options.contextWindowTokens, 1),
    } };
    content.enabled_providers = [provider];
    if (model) content.model = provider + "/" + model;
    env.VORTEX_OPENCODE_MODEL_KEY = endpoint.apiKey;
  } else if (options.model) content.model = options.model;
  if (options.skills?.length) content.skills = { paths: [...new Set(options.skills.map(skill => resolve(skill.dirPath)))] };
  if (options.mcpServers?.length) content.mcp = Object.fromEntries(options.mcpServers.map(server => [
    server.name, server.transport === "stdio"
      ? { type: "local", command: ["/bin/sh", "-c",
        'cd "$1" || exit; shift; unset OPENCODE_CONFIG_CONTENT VORTEX_OPENCODE_MODEL_KEY OPENCODE_SERVER_USERNAME OPENCODE_SERVER_PASSWORD; exec "$@"',
        "hikoo-mcp", resolve(options.cwd, server.cwd ?? "."), server.command, ...(server.args ?? [])], environment: resolveMcpPairs(server.env) }
      : { type: "remote", url: server.url, headers: resolveMcpPairs(server.headers) },
  ]));
  if (Object.keys(content).length) {
    const json = JSON.stringify(content);
    // OpenCode expands {env:...} and {file:...} before parsing JSON. Keep the prompt literal.
    env.OPENCODE_CONFIG_CONTENT = prompt ? json.replace(JSON.stringify(prompt), value => value.replaceAll("{", "\\u007b")) : json;
  }
}

export async function prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions, major: 1 | 2 = 1): Promise<HarnessTuiPreparedLaunch> {
  const { options, connection } = prepareOptions;
  const id = options.nativeSessionId;
  if (connection) {
    if (!id) throw failedPrecondition("OpenCode attach requires a native session ID.");
    const prepared = await prepareStandardCliTuiLaunch({
      prepareOptions, mode: "attach", args: ["attach", connection.url, "--session", id, "--dir", resolve(options.cwd)],
    });
    Object.assign(prepared.env, connection.env);
    return prepared;
  }
  const prepared = await prepareStandardCliTuiLaunch({ prepareOptions, args: id ? ["--session", id] : [] });
  configureOpenCode(options, prepared.env, major);
  return prepared;
}
