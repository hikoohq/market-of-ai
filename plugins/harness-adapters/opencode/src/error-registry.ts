import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "DELIVERY_UNVERIFIED", ref: "MK-1112", categories: ["UNAVAILABLE"], retryable: false },
  { code: "PROCESS_EXITED", ref: "MK-2055", categories: ["UNAVAILABLE"], retryable: false },
];
