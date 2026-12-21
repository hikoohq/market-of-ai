import type { HarnessTurnResult, HarnessTurnToolCall, HarnessTurnUsage } from "@hikoo-core/ai-law-contracts";
import { usageCount } from "@hikoo-core/ai-tide-core/adapter";
import { asRecord, asString } from "../shared.js";

type NativeMessage = Record<string, unknown>;
const tokenFields = [
  ["inputTokens", "input"], ["outputTokens", "output"], ["totalTokens", "total"],
  ["reasoningOutputTokens", "reasoning"], ["cachedInputTokens", "read"], ["cacheWriteInputTokens", "write"],
] as const;

export function readOpenCodeTurnEvidence(before: unknown[], after: unknown[] | undefined, prompt: string, { allowIncomplete = false } = {}):
  Pick<HarnessTurnResult, "nativeTurnId" | "observedModel" | "turnUsage" | "toolObservable" | "toolCalls"> | undefined {
  const priorIds = before.map(message => asString(asRecord(message)?.id));
  const rows = after?.map(asRecord);
  if (!rows || rows.length <= priorIds.length ||
      !priorIds.every((id, index) => id && rows[index]?.id === id)) return;

  const ids = rows.map(row => asString(row?.id));
  if (ids.includes(null) || new Set(ids).size !== ids.length) return;
  const turn = rows.slice(priorIds.length);
  const users = turn.filter(row => row?.type === "user");
  const user = users[0];
  const nativeTurnId = asString(user?.id);
  if (!nativeTurnId || (!allowIncomplete && users.length !== 1) || user?.text !== prompt) return;

  const userIndex = turn.indexOf(user);
  if (turn.slice(0, userIndex).some(row => row?.type === "assistant")) return;
  const steps = turn.slice(userIndex + 1, users[1] ? turn.indexOf(users[1]) : undefined);
  const assistants = steps.filter((row): row is NativeMessage => row?.type === "assistant");
  if (allowIncomplete) {
    const billable = assistants.filter(row => tokenCount(row, "input") !== undefined &&
      (tokenCount(row, "output") !== undefined || tokenCount(row, "reasoning") !== undefined) &&
      tokenFields.some(([, key]) => (tokenCount(row, key) ?? 0) > 0));
    const turnUsage = readUsage(billable, false);
    return { nativeTurnId, ...(turnUsage && { turnUsage }) };
  }
  if (assistants.some(row => {
    const completed = asRecord(row.time)?.completed;
    return typeof completed !== "number" || !Number.isFinite(completed) || completed <= 0 || row.error != null;
  })) return;
  if (assistants.length === 0) return;

  const model = asRecord(assistants.at(-1)?.model);
  const observedModel = asString(model?.id) ?? asString(model?.modelID);
  const onlyObservedSteps = userIndex === 0 &&
    steps.every(row => row?.type === "assistant" || row?.type === "idle");
  const turnUsage = readUsage(assistants, onlyObservedSteps);
  const toolCalls = readCalls(assistants);
  return {
    nativeTurnId,
    ...(observedModel ? { observedModel } : {}),
    ...(turnUsage ? { turnUsage } : {}),
    ...(toolCalls ? { toolObservable: true, toolCalls } : {}),
  };
}

function readNativeEstimate(assistants: NativeMessage[]): HarnessTurnUsage["estimatedCost"] {
  let amount = 0;
  const responseIds: string[] = [];
  for (const assistant of assistants) {
    const id = asString(assistant.id);
    const cost = assistant.cost;
    if (!id || typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return;
    amount += cost;
    responseIds.push(id);
  }
  if (Number.isFinite(amount)) {
    return { amount, currency: "USD", source: "opencode_assistant_message_cost", responseIds };
  }
}

function tokenCount(assistant: NativeMessage, key: typeof tokenFields[number][1]) {
  const tokens = asRecord(assistant.tokens);
  return usageCount(key === "read" || key === "write" ? asRecord(tokens?.cache)?.[key] : tokens?.[key]);
}

function stepOutput(assistant: NativeMessage) {
  const output = tokenCount(assistant, "output"), reasoning = tokenCount(assistant, "reasoning");
  if (output === undefined && reasoning === undefined) return;
  const included = Math.max(output ?? 0, reasoning ?? 0);
  const total = tokenCount(assistant, "total"), input = tokenCount(assistant, "input");
  if (total === undefined || input === undefined) return included;
  const context = input + (tokenCount(assistant, "read") ?? 0) + (tokenCount(assistant, "write") ?? 0);
  const separate = (output ?? 0) + (reasoning ?? 0);
  return Math.abs(context + separate - total) < Math.abs(context + included - total) ? separate : included;
}

function readUsage(assistants: NativeMessage[], onlyObservedSteps: boolean): HarnessTurnUsage | undefined {
  if (!assistants.length) return;
  const usage: HarnessTurnUsage = { source: "opencode_native_completed_assistant_messages" };
  for (const [field, key] of tokenFields) {
    const values = assistants.map(assistant => key === "output" ? stepOutput(assistant) : tokenCount(assistant, key))
      .filter(value => value !== undefined);
    const requireAll = key === "input" || key === "output" || key === "total";
    if (!values.length || (requireAll && values.length !== assistants.length)) continue;
    const total = values.reduce((sum, value) => sum + value, 0);
    if (Number.isSafeInteger(total)) usage[field] = total;
  }
  if (onlyObservedSteps) {
    const estimate = readNativeEstimate(assistants);
    if (estimate) usage.estimatedCost = estimate;
  }
  if (Object.keys(usage).length > 1) return { ...usage, responseIds: assistants.map(assistant => asString(assistant.id)!) };
}

function readCalls(assistants: NativeMessage[]): HarnessTurnToolCall[] | undefined {
  const calls = new Map<string, HarnessTurnToolCall>();
  for (const assistant of assistants) {
    if (!Array.isArray(assistant.content)) return;
    for (const value of assistant.content) {
      const part = asRecord(value);
      if (!part || !asString(part.type)) return;
      if (part.type !== "tool") continue;
      const state = asRecord(part.state);
      const callId = asString(part.id), name = asString(part.name), status = state?.status;
      if (!callId || !name || calls.has(callId) || !asRecord(state?.input)) return;
      const result = status === "completed"
        ? Array.isArray(state?.content) && state.content.length > 0
        : status === "error" && asRecord(state?.error);
      if (!result || (status !== "completed" && status !== "error")) return;
      calls.set(callId, { callId, name, status });
    }
  }
  return [...calls.values()];
}
