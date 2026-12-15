import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "TELEGRAM_CONFLICT", ref: "MK-2362", categories: ["CONFLICT"], retryable: false },
];
