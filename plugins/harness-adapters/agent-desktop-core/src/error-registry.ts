import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "DESKTOP_APP_NOT_INSTALLED", ref: "MK-1136", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "DESKTOP_DISPATCH_BLOCKED", ref: "MK-1144", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "DESKTOP_MCP_BINDING_CONFLICT", ref: "MK-1154", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "DESKTOP_WINDOW_AMBIGUOUS", ref: "MK-1179", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "DESKTOP_WINDOW_NOT_FOCUSED", ref: "MK-1182", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "DESKTOP_WINDOW_NOT_FOUND", ref: "MK-1194", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "DESKTOP_WINDOW_PATTERN_INVALID", ref: "MK-1206", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MACOS_PERMISSION_DENIED", ref: "MK-1942", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "MCP_NAME_CONFLICT", ref: "MK-1972", categories: ["FAILED_PRECONDITION"], retryable: false },
];
