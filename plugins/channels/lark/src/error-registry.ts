import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "LARK_ACCOUNT_DISABLED", ref: "MK-2510", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "LARK_CREDENTIALS_MISSING", ref: "MK-2520", categories: ["FAILED_PRECONDITION"], retryable: false },
];
