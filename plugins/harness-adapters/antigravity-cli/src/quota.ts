import type { HarnessQuotaUpdate } from "@hikoo-core/ai-law-contracts";

const QUOTA_WARNING = /^(?:⚠[ \t]*)?(Third-party|Model|Gemini|Antigravity) quota reached\.(?: Please switch to Gemini models or upgrade your subscription to increase your limits\.)?(?: Resets in ([^\r\n\u2028\u2029.]{1,240})\.)?$/i;
const RESET_DURATION = /^(?:(\d+)d *)?(?:(\d+)h *)?(?:(\d+)m *)?(?:(\d+)s)?$/i;

export function resolveAgyModelQuotaBuckets(model: string): readonly string[] | undefined {
  const base = model.trim();
  if (/^gemini-(?:\d+(?:\.\d+)?-)?argon(?:$|[-_])/i.test(base)) return ["gemini-argon"];
  if (/^gemini(?:$|[-_.])/i.test(base)) return ["gemini"];
  if (/^(?:claude|gpt|o[134](?:$|[-_])|chatgpt|oss-|anthropic\/|openai\/)/i.test(base)) return ["3p"];
}

export function detectAntigravityPlainTextQuotaError(
  text: string,
  { toolCallCount, model, nowMs = Date.now() }: { toolCallCount: number; model?: string; nowMs?: number },
): HarnessQuotaUpdate | undefined {
  if (toolCallCount !== 0) return;
  const message = text.trim();
  const warning = QUOTA_WARNING.exec(message);
  if (!warning) return;

  const [, days, hours, minutes, seconds] = RESET_DURATION.exec(warning[2]?.trim() ?? "") ?? [];
  const durationMs = (Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 +
    Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1_000;
  const reset = new Date(nowMs + durationMs);
  const resetsAt = (reset.getTime() > nowMs ? reset : new Date(nowMs + 60_000)).toISOString();
  const bucket = warning[1].toLowerCase() === "third-party" ? "3p" : model && resolveAgyModelQuotaBuckets(model)?.[0];
  return {
    source: "runtime-error", state: "exhausted", checkedAt: new Date(nowMs).toISOString(), resetsAt, message,
    ...(model && { servedModel: model }),
    ...(bucket && { bucket, windows: [{ key: bucket === "3p" ? "3p-weekly" : `${bucket}-runtime`,
      ...(bucket === "3p" && { label: "3P 7d" }), bucket, status: "exhausted", usedPercent: 100, resetsAt }] }),
  };
}
