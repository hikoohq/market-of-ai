import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "INTERRUPT_STILL_QUEUED", ref: "MK-1808", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "LOGOUT_FAILED", ref: "MK-1936", categories: ["FAILED_PRECONDITION"], retryable: false },
];
