import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "CODEX_INLINE_MCP_SERVERS_UNSUPPORTED", ref: "MK-1075", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "COMMAND_EXTERNAL_WRITER", ref: "MK-1087", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "DELIVERY_UNVERIFIED", ref: "MK-1112", categories: ["UNAVAILABLE"], retryable: false },
  { code: "DESKTOP_APP_NOT_INSTALLED", ref: "MK-1136", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "DESKTOP_QUIT_TIMEOUT", ref: "MK-1166", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "GATEWAY_DESKTOP_CONFLICT", ref: "MK-1737", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "INTERRUPT_EXTERNAL_WRITER", ref: "MK-1794", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "SKILL_MOUNT_CONFLICT", ref: "MK-2338", categories: ["CONFLICT"], retryable: false },
];
