import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "DELIVERY_UNCONFIRMED", ref: "MK-1106", categories: ["UNAVAILABLE"], retryable: false },
  { code: "DESKTOP_QUIT_TIMEOUT", ref: "MK-1166", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "ECONNREFUSED", ref: "MK-1217", categories: ["UNAVAILABLE"], retryable: false },
  { code: "HOST_MCP_NAME_CONFLICT", ref: "MK-1766", categories: ["CONFLICT"], retryable: false },
  { code: "NOT_SENT", ref: "MK-2013", categories: ["UNAVAILABLE"], retryable: false },
  { code: "QUOTA_EXHAUSTED", ref: "MK-2195", categories: ["UNAVAILABLE"], retryable: false },
];
