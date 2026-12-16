import type { ErrorRegistryEntry } from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: "DESKTOP_APP_NOT_INSTALLED", ref: "MK-1136", categories: ["FAILED_PRECONDITION"], retryable: false },
  { code: "DESKTOP_QUIT_TIMEOUT", ref: "MK-1166", categories: ["FAILED_PRECONDITION"], retryable: false },
];
