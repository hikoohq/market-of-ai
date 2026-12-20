import { createServer, type AddressInfo } from "node:net";
import { resolve } from "node:path";
import { HOST_MCP_BY_SCOPE, unavailable, type HarnessModelEndpoint, type HarnessSessionOptions } from "@hikoo-core/ai-law-contracts";
import { effectiveSessionPermissionMode, gatewayBaseUrl } from "@hikoo-core/ai-tide-core/adapter";
import { buildOpenCodeMcpConfig } from "./mcp-config.js";

export const LOOPBACK_HOST = "127.0.0.1";
export const SERVER_USERNAME = "opencode";
export const MODEL_KEY_ENV = "VORTEX_OPENCODE_MODEL_KEY";

export function openCodeHostMcpNames(options: HarnessSessionOptions) {
  return Object.values(HOST_MCP_BY_SCOPE).filter(name => options.mcpServers?.some(server => server.name === name));
}

export function openCodeV1Permission(options: HarnessSessionOptions) {
  const mode = effectiveSessionPermissionMode(options);
  if (mode === "inherit") return undefined;
  if (mode === "full-access") return { "*": "allow" };
  return {
    "*": "deny", read: "allow", glob: "allow", grep: "allow", list: "allow",
    ...(mode === "edits" && { edit: "allow" }),
    ...Object.fromEntries(openCodeHostMcpNames(options).map(name => [`${name}_*`, "allow"])),
  };
}

export function openCodeGatewayModel(endpoint: HarnessModelEndpoint, requestedModel?: string) {
  return requestedModel ?? endpoint.defaultModelId ?? endpoint.models?.[0]?.id;
}

function positiveTokens(value?: number) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function openCodeGatewayModels(endpoint: HarnessModelEndpoint, modelId: string | undefined, tokens: number | undefined, major: 1 | 2) {
  const rows = new Map(endpoint.models?.map(model => [model.id, model]));
  if (modelId && !rows.has(modelId)) rows.set(modelId, { id: modelId });
  return Object.fromEntries([...rows].map(([id, model]) => {
    const context = (id === modelId ? positiveTokens(tokens) : undefined) ?? positiveTokens(model.contextLength);
    const output = positiveTokens(model.maxOutputTokens);
    if (context === undefined && output === undefined) return [id, { name: id }];
    // v1 requires both numbers and uses zero for an unspecified limit on a custom model.
    const limit = major === 1 ? { context: context ?? 0, output: output ?? 0 }
      : { ...(context !== undefined && { context }), ...(output !== undefined && { output }) };
    return [id, { name: id, limit }];
  }));
}

export function chooseLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", (err) => {
      server.close();
      rejectPort(unavailable(`Could not allocate loopback port: ${err.message}`));
    });
    server.listen(0, LOOPBACK_HOST, () => {
      const address = server.address() as AddressInfo | null;
      const port = address?.port;
      server.close((closeErr) => {
        if (closeErr || !port) {
          rejectPort(unavailable("Could not release allocated loopback port."));
          return;
        }
        resolvePort(port);
      });
    });
  });
}

export function buildOpenCodeConfigContent(
  options: HarnessSessionOptions,
  envOverrides: Record<string, string | undefined>,
): Record<string, unknown> | null {
  const content: Record<string, unknown> = {};
  let hasContent = false;
  const permission = openCodeV1Permission(options);
  if (permission) {
    content.permission = permission;
    hasContent = true;
  }

  if (options.modelEndpoint) {
    const providerId = options.modelEndpoint.providerId?.trim() || "vortex-gateway";
    const defaultModel = openCodeGatewayModel(options.modelEndpoint, options.model);
    content.provider = {
      [providerId]: {
        npm:
          options.modelEndpoint.protocol === "anthropic-messages"
            ? "@ai-sdk/anthropic"
            : options.modelEndpoint.protocol === "openai-responses"
              ? "@ai-sdk/openai"
              : "@ai-sdk/openai-compatible",
        options: {
          baseURL: gatewayBaseUrl(options.modelEndpoint.baseUrl, true),
          apiKey: `{env:${MODEL_KEY_ENV}}`,
        },
        models: openCodeGatewayModels(options.modelEndpoint, defaultModel, options.contextWindowTokens, 1),
      },
    };
    content.enabled_providers = [providerId];
    if (defaultModel) content.model = `${providerId}/${defaultModel}`;
    envOverrides[MODEL_KEY_ENV] = options.modelEndpoint.apiKey;
    hasContent = true;
  } else if (options.model) {
    content.model = options.model;
    hasContent = true;
  }

  if (options.skills && options.skills.length > 0) {
    const paths = Array.from(new Set(options.skills.map((skill) => resolve(skill.dirPath))));
    content.skills = { paths };
    hasContent = true;
  }

  if (options.mcpServers && options.mcpServers.length > 0) {
    content.mcp = buildOpenCodeMcpConfig(options);
    hasContent = true;
  }

  return hasContent ? content : null;
}
