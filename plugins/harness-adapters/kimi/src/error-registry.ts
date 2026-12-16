import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "ADAPTER_SKILLS_UNSUPPORTED", ref: "MK-1018", categories: ["NOT_SUPPORTED"], retryable: false },
  { code: "DESKTOP_APP_NOT_INSTALLED", ref: "MK-1136", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "DESKTOP_QUIT_TIMEOUT", ref: "MK-1166", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "KIMI_GATEWAY_HISTORY_UNAVAILABLE", ref: "MK-1871", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MCP_NAME_CONFLICT", ref: "MK-1972", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MODEL_REQUIRED", ref: "MK-1997", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "PROCESS_EXITED", ref: "MK-2055", categories: ["UNAVAILABLE"], retryable: false },
  { code: "REPLY_UNVERIFIED", ref: "MK-2210", categories: ["UNAVAILABLE"], retryable: false },
];
