import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "TUI_MCP_UNSUPPORTED", ref: "MK-2415", categories: ["NOT_SUPPORTED"], retryable: false },
];
