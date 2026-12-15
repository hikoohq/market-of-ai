import { formatVortexError } from "@hikoo-core/ai-weaver-ui/react";

export function errorText(error: unknown): string {
  return formatVortexError(error);
}
