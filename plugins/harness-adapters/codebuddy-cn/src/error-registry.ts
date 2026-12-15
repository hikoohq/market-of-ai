import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "ACCOUNT_SOURCE_UNRESOLVED", ref: "MK-1006", categories: ["FAILED_PRECONDITION"], retryable: false },
];
