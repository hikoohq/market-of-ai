import { pageHistory } from "@hikoo-core/ai-tide-core/adapter";
import type { ZcodeProtocolClient } from "./protocol.js";
import type { HarnessHistoryOptions, HarnessMessage, HarnessMessagePart } from "@hikoo-core/ai-law-contracts";
import { asRecord, asString } from "./shared.js";
import { wireText } from "./turn-evidence.js";

function dateTime(value: unknown): string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}

export function mapZcodeMessages(rawMessages: unknown[]): HarnessMessage[] {
  const messages: HarnessMessage[] = [];
  for (const item of rawMessages) {
    const row = asRecord(item);
    const info = asRecord(row?.info) ?? row;
    const id = asString(info?.id);
    const role = info?.role;
    if (!id || (role !== "user" && role !== "assistant" && role !== "system")) continue;
    if (info?.synthetic === true || asRecord(info?.semantics)?.uiVisibility === "hidden") continue;

    const rawParts = Array.isArray(row?.parts) ? row.parts : Array.isArray(info?.parts) ? info.parts : [];
    const parts: HarnessMessagePart[] = [];
    for (const raw of rawParts) {
      const part = asRecord(raw);
      if (!part) continue;
      if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
        parts.push({ type: part.type, text: part.text });
      } else if (part.type === "tool" || part.type === "tool-call") {
        const state = asRecord(part.state);
        const status = state?.status;
        parts.push({
          type: "tool",
          name: asString(part.tool) ?? asString(part.name) ?? "tool",
          callId: asString(part.callID) ?? asString(part.toolCallId) ?? undefined,
          ...((status === "pending" || status === "running" || status === "completed" || status === "error") && { status }),
          input: wireText(state?.input),
          output: wireText(state?.output ?? state?.error),
        });
      }
    }
    if (parts.length > 0) {
      const model = role === "assistant" && !info?.error && asString(info?.modelId);
      messages.push({
        id,
        role,
        createdAt: dateTime(asRecord(info?.time)?.created ?? info?.createdAt),
        ...(model && { modelId: model, observedModel: model }),
        parts,
      });
    }
  }
  return messages;
}

export async function readZcodeHistory(
  client: ZcodeProtocolClient, sessionId: string, options: HarnessHistoryOptions, timeoutMs?: number,
) {
  const { limit, beforeId } = options;
  const maxWindow = 4096;
  let window = Math.min(maxWindow, limit ? limit * (beforeId ? 2 : 1) + 1 : maxWindow);
  let previous = 0;
  // session/messages returns the newest rows. Include the cursor and an extra visible row.
  for (let attempt = 1; ; attempt++) {
    const res = asRecord(await client.call("session/messages", { sessionId, limit: window }, timeoutMs));
    const rows = Array.isArray(res?.messages) ? res.messages : [];
    const messages = mapZcodeMessages(rows);
    const end = beforeId ? messages.findIndex(message => message.id === beforeId) : messages.length;
    const more = res?.truncated ?? res?.hasMore ?? (rows.length >= window);
    const canGrow = rows.length > previous && window < maxWindow && attempt < 4;
    if (!more || !canGrow || (limit && end > limit)) {
      return pageHistory(messages, options, Boolean(more && end > 0 && (!beforeId || canGrow)));
    }
    previous = rows.length;
    window = Math.min(maxWindow, window * 4);
  }
}
