import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "WECHAT_CONTEXT_MISSING", ref: "MK-2421", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "WECHAT_CONTEXT_TOKEN_REJECTED", ref: "MK-2437", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "WECHAT_SESSION_EXPIRED", ref: "MK-2448", categories: ["FAILED_PRECONDITION"], retryable: false },
];
