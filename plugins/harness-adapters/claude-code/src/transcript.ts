import { randomUUID } from "node:crypto";
import { copyFile, link, lstat, open, readdir, readFile, realpath, rename, rm, rmdir, stat, utimes, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { failedPrecondition, type HarnessEnvironmentSpec, type HarnessHistoryOptions, type HarnessListNativeSessionsOptions,
  type HarnessMessage, type HarnessMessagePart, type HarnessTurnEvent, type HarnessTurnResult,
  type HarnessTurnToolCall, type HarnessTurnUsage } from "@hikoo-core/ai-law-contracts";
import { ensureDir, isPathWithin } from "@hikoo-core/ai-tide-core";
import { checkNativeSessionId, pageHistory } from "@hikoo-core/ai-tide-core/adapter";
import { CLAUDE_TARGET_ID } from "./location.js";
import { BlockingQuestionWatchdog, QUESTION_TOOL_WARN_DELAY_MS } from "./question-watch.js";

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function configuredDir(environment?: HarnessEnvironmentSpec) {
  return environment?.configDir ?? environment?.homeDir ?? environment?.env?.CLAUDE_CONFIG_DIR;
}
export function claudeConfigDir(environment?: HarnessEnvironmentSpec) {
  return resolve(configuredDir(environment) ??
    join(environment?.env?.HOME ?? homedir(), ".claude"));
}
export type ToolPart = Extract<HarnessMessagePart, { type: "tool" }>;
export function extractParts(content: unknown): HarnessMessagePart[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: HarnessMessagePart[] = [];
  for (const raw of content) {
    const block = asRecord(raw);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text) {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
      parts.push({ type: "reasoning", text: block.thinking });
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      parts.push({ type: "tool", name: block.name, callId: asString(block.id) ?? undefined, status: "running",
        ...(block.input !== undefined ? { input: JSON.stringify(block.input) } : {}) });
    } else if (block.type === "image" || block.type === "document") {
      const source = asRecord(block.source);
      const filename = asString(block.title) ?? asString(block.filename) ?? asString(block.name) ??
        (source?.type === "file" ? asString(source.file_id) : undefined);
      const mimeType = asString(source?.media_type) ?? asString(block.media_type) ?? asString(block.mimeType) ??
        (block.type === "image" ? "image/*" : "application/octet-stream");
      parts.push({ type: "file", ...(filename && { filename }), mimeType });
    }
  }
  return parts;
}
export function toolResults(content: unknown) {
  if (!Array.isArray(content)) return [];
  return content.flatMap((raw) => {
    const block = asRecord(raw), callId = asString(block?.tool_use_id);
    if (block?.type !== "tool_result" || !callId) return [];
    const output = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
    return [{ callId, status: block.is_error === true ? "error" as const : "completed" as const, output }];
  });
}

export interface ClaudeUsageSample {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
}

const nonNeg = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

const nativeCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function extractClaudeUsage(raw: unknown, { native = false } = {}): ClaudeUsageSample | undefined {
  const usage = asRecord(raw);
  if (!usage) return undefined;
  const count = native ? nativeCount : nonNeg;
  const creation = asRecord(usage.cache_creation);
  const shortCache = count(creation?.ephemeral_5m_input_tokens);
  const longCache = count(creation?.ephemeral_1h_input_tokens);
  const tierTotal = creation && (!native || (shortCache !== undefined && longCache !== undefined))
    ? (shortCache ?? 0) + (longCache ?? 0) : undefined;
  const inputTokens = count(usage.input_tokens ?? usage.prompt_tokens);
  const cacheReadTokens = count(usage.cache_read_input_tokens);
  const cacheWriteTokens = count(usage.cache_creation_input_tokens) ?? count(tierTotal);
  const outputTokens = count(usage.output_tokens ?? usage.completion_tokens);
  const thinkingTokens = count(asRecord(usage.output_tokens_details)?.thinking_tokens)
    ?? count(asRecord(usage.completion_tokens_details)?.thinking_tokens);
  const sample = { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}) };
  return Object.values(sample).some(value => value !== undefined) ? sample : undefined;
}

export function extractClaudeModelWindows(msg: Record<string, unknown>): Map<string, number> {
  const out = new Map<string, number>();
  const modelUsage = asRecord(msg.modelUsage);
  if (!modelUsage) return out;
  for (const [model, raw] of Object.entries(modelUsage)) {
    const win = nonNeg(asRecord(raw)?.contextWindow);
    if (win && win > 0) out.set(model, win);
  }
  return out;
}

export function claudeContextWindow(windows: ReadonlyMap<string, number>, model: string): number | undefined {
  const normalized = (name: string) => name.replace(/\[[^\[\]\r\n]+\]$/, "");
  const key = normalized(model);
  const exact = windows.get(model) ?? windows.get(key);
  if (exact !== undefined) return exact;
  const candidates = new Set([...windows].filter(([name]) => normalized(name) === key).map(([, window]) => window));
  return candidates.size === 1 ? candidates.values().next().value : undefined;
}

const usageKeys = ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "thinkingTokens"] as const;
const inputKeys = ["inputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

type ClaudeStep = {
  usage: ClaudeUsageSample;
  sawDelta: boolean;
  stopped: boolean;
  expectsTool?: boolean;
};
type TurnEvidence = Pick<HarnessTurnResult, "turnUsage" | "toolObservable" | "toolCalls">;

function projectUsage(sample: ClaudeUsageSample, responseIds: string[], reconciled: boolean): HarnessTurnUsage | undefined {
  const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, thinkingTokens } = sample;
  const fullInput = inputTokens !== undefined && (!reconciled || (cacheReadTokens !== undefined && cacheWriteTokens !== undefined))
    ? nativeCount(inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)) : undefined;
  if ([fullInput, cacheReadTokens, cacheWriteTokens, outputTokens, thinkingTokens].every(value => value === undefined)) return;
  return {
    source: reconciled ? "claude_stream_message_dedup_verified_result" : "claude_stream_message_dedup",
    responseIds,
    ...(fullInput !== undefined ? { inputTokens: fullInput } : {}),
    ...(cacheReadTokens !== undefined ? { cachedInputTokens: cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteInputTokens: cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thinkingTokens !== undefined ? { reasoningOutputTokens: thinkingTokens } : {}),
  };
}

function mergeUsageSample(sample: ClaudeUsageSample, usage: ClaudeUsageSample | undefined) {
  for (const key of usageKeys) {
    const count = usage?.[key];
    if (count !== undefined) sample[key] = Math.max(sample[key] ?? 0, count);
  }
}

class ClaudeTurnEvidence {
  private readonly steps = new Map<string, ClaudeStep>();
  private readonly usageSteps = new Map<string, { sample: ClaudeUsageSample; settled: boolean }>();
  private readonly usageActiveIds = new Map<string, string>();
  private readonly calls = new Map<string, { name: string; stepId: string }>();
  private readonly outcomes = new Map<string, HarnessTurnToolCall["status"]>();
  private readonly childParents = new Set<string>();
  private readonly childCalls = new Set<string>();
  private activeStepId?: string;
  private incomplete = false;
  private usageIdMismatch = false;
  private uncertainTools = false;

  consume(frame: Record<string, unknown>, turnId: string) {
    const owner = asString(frame.user_message_uuid);
    const owners = frame.user_message_uuids;
    const parent = asString(frame.parent_tool_use_id);
    if (frame.parent_tool_use_id != null) {
      if (parent) this.childParents.add(parent);
      else this.uncertainTools = true;
      if (parent && (this.calls.has(parent) || this.childCalls.has(parent))) this.consumeUsage(frame, parent);
      return;
    }
    const matchesTurn = (owner ? owner === turnId : !this.incomplete || (Array.isArray(owners) && owners.includes(turnId))) &&
      (!Array.isArray(owners) || owners.every(id => id === turnId));
    if (!matchesTurn) {
      this.incomplete = true;
      return;
    }

    this.consumeUsage(frame, "");
    if (frame.type === "stream_event") {
      const event = asRecord(frame.event);
      if (event) this.consumeStream(frame, event);
    } else if (frame.type === "assistant") {
      const message = asRecord(frame.message);
      const id = asString(message?.id);
      if (!id || !this.steps.has(id)) this.incomplete = true;
      if (Array.isArray(message?.content)) {
        for (const part of message.content) this.toolUse(asRecord(part), id);
      }
    } else if (frame.type === "user") {
      const message = asRecord(frame.message);
      if (!Array.isArray(message?.content)) return;
      for (const part of message.content) {
        const block = asRecord(part);
        if (block?.type !== "tool_result") continue;
        const id = asString(block.tool_use_id);
        if (!id || this.outcomes.has(id) || (block.is_error !== undefined && typeof block.is_error !== "boolean")) {
          this.uncertainTools = true;
          continue;
        }
        this.outcomes.set(id, block.is_error === true ? "error" : "completed");
      }
    }
  }

  private consumeUsage(frame: Record<string, unknown>, parent: string) {
    const event = frame.type === "stream_event" ? asRecord(frame.event) : null;
    const message = asRecord(event?.message ?? (frame.type === "assistant" ? frame.message : undefined));
    if (message?.model === "<synthetic>") return;
    const id = message ? asString(message.id) : this.usageActiveIds.get(parent);
    if (!id || (Object.hasOwn(frame, "api_message_id") && frame.api_message_id !== id)) return;
    if (event?.type === "message_start") this.usageActiveIds.set(parent, id);
    if (event?.type === "message_stop") this.usageActiveIds.delete(parent);
    if (parent) {
      const blocks = event?.type === "content_block_start" ? [event.content_block] : message?.content;
      if (Array.isArray(blocks)) {
        for (const raw of blocks) {
          const block = asRecord(raw);
          const callId = block?.type === "tool_use" && asString(block.id);
          if (callId) this.childCalls.add(callId);
        }
      }
    }
    const usage = extractClaudeUsage(message?.usage ?? (event?.type === "message_delta" ? event.usage : undefined), { native: true });
    const step = this.usageSteps.get(id) ?? { sample: {}, settled: false };
    step.settled ||= event?.type === "message_delta" || event?.type === "message_stop" || (frame.type === "assistant" && usage !== undefined);
    mergeUsageSample(step.sample, usage);
    this.usageSteps.set(id, step);
  }

  private checkUsageMessageId(frame: Record<string, unknown>, expected: string): boolean {
    const matches = !Object.hasOwn(frame, "api_message_id") || frame.api_message_id === expected;
    if (!matches) this.usageIdMismatch = true;
    return matches;
  }

  private consumeStream(frame: Record<string, unknown>, event: Record<string, unknown>) {
    if (event.type === "message_start") {
      const message = asRecord(event.message);
      const id = asString(message?.id);
      if (!id || this.activeStepId !== undefined) {
        this.incomplete = true;
        return;
      }
      this.activeStepId = id;
      this.checkUsageMessageId(frame, id);
      const initial = extractClaudeUsage(message?.usage, { native: true });
      const prior = this.steps.get(id);
      if (prior && inputKeys.some(key => initial?.[key] !== prior.usage[key])) this.incomplete = true;
      if (!prior) {
        const usage: ClaudeUsageSample = {};
        for (const key of inputKeys) usage[key] = initial?.[key];
        this.steps.set(id, { usage, sawDelta: false, stopped: false });
      }
    } else if (event.type === "content_block_start") {
      this.toolUse(asRecord(event.content_block), this.activeStepId);
    } else if (event.type === "message_delta" || event.type === "message_stop") {
      const id = this.activeStepId;
      const step = id ? this.steps.get(id) : undefined;
      if (!id || !step) {
        this.incomplete = true;
        return;
      }
      const usageIdMatches = this.checkUsageMessageId(frame, id);
      if (event.type === "message_stop") {
        step.stopped = true;
        this.activeStepId = undefined;
      } else {
        if (asRecord(event.delta)?.stop_reason === "tool_use") step.expectsTool = true;
        if (!usageIdMatches) return;
        const usage = extractClaudeUsage(event.usage, { native: true });
        step.sawDelta = true;
        // Claude streams cumulative values for the current message.
        mergeUsageSample(step.usage, usage);
      }
    }
  }

  private toolUse(block: Record<string, unknown> | null, stepId: string | null | undefined) {
    const type = asString(block?.type);
    if (type === "server_tool_use" || type === "mcp_tool_use") this.uncertainTools = true;
    if (type !== "tool_use") return;
    const id = asString(block?.id), name = asString(block?.name);
    const previous = id ? this.calls.get(id) : undefined;
    if (!id || !name || !stepId || (previous && (previous.name !== name || previous.stepId !== stepId))) {
      this.uncertainTools = true;
      return;
    }
    this.calls.set(id, { name, stepId });
  }

  result(frame: Record<string, unknown>, allowIncomplete: boolean): TurnEvidence {
    const totals = extractClaudeUsage(frame.usage, { native: true });
    const usageSteps = new Map<string, ClaudeUsageSample>();
    for (const [id, step] of this.usageSteps) {
      if (step.settled && Object.keys(step.sample).length) usageSteps.set(id, step.sample);
    }
    if (allowIncomplete) {
      const reconciled = this.matchesBegunMessages(frame, usageSteps) && this.reconcileUsage(usageSteps, totals);
      const turnUsage = reconciled && reconciled.inputTokens !== undefined &&
        (reconciled.outputTokens !== undefined || reconciled.reasoningOutputTokens !== undefined)
        ? reconciled : this.partialUsage(usageSteps);
      return turnUsage ? { turnUsage } : {};
    }
    const steps = [...this.steps.values()];
    if (this.incomplete || this.activeStepId || steps.length === 0 || steps.some(step => !step.stopped)) return {};
    for (const [id, step] of this.steps) usageSteps.set(id, step.usage);
    const mainCountMatches = frame.num_turns === undefined || frame.num_turns === steps.length;
    const turnUsage = (mainCountMatches || frame.num_turns === usageSteps.size) && !this.usageIdMismatch &&
      this.matchesBegunMessages(frame, usageSteps) && steps.every(step => step.sawDelta)
      ? this.reconcileUsage(usageSteps, totals) : undefined;
    const toolCalls = mainCountMatches ? this.pairedCalls(frame.permission_denials) : undefined;
    return { ...(turnUsage ? { turnUsage } : {}), ...(toolCalls ? { toolObservable: true, toolCalls } : {}) };
  }

  private matchesBegunMessages(frame: Record<string, unknown>, usageSteps: ReadonlyMap<string, ClaudeUsageSample>): boolean {
    if (!Object.hasOwn(frame, "begun_message_ids")) return true;
    const begun = frame.begun_message_ids;
    if (!Array.isArray(begun)) return false;
    const ids = new Set(begun);
    return ids.size === begun.length && ([usageSteps, this.steps].some(steps =>
      steps.size === ids.size && [...steps.keys()].every(id => ids.has(id))));
  }

  private reconcileUsage(steps: ReadonlyMap<string, ClaudeUsageSample>, totals: ClaudeUsageSample | undefined): HarnessTurnUsage | undefined {
    if (!totals || !steps.size) return;
    const matched: ClaudeUsageSample = {};
    for (const key of usageKeys) {
      const total = totals[key];
      if (total === undefined) continue;
      let observed = 0;
      for (const step of steps.values()) {
        const value = step[key];
        if (value === undefined && (key === "inputTokens" || key === "outputTokens")) {
          observed = NaN;
          break;
        }
        observed += value ?? 0;
      }
      if (Number.isNaN(observed)) continue;
      if (!Number.isSafeInteger(observed) || observed !== total) return;
      matched[key] = total;
    }
    return projectUsage(matched, [...steps.keys()], true);
  }

  private partialUsage(steps: ReadonlyMap<string, ClaudeUsageSample>) {
    const totals: ClaudeUsageSample = {};
    for (const step of steps.values()) {
      for (const key of usageKeys) {
        const count = step[key];
        if (count !== undefined) totals[key] = (totals[key] ?? 0) + count;
      }
    }
    if (!steps.size || !Object.values(totals).every(Number.isSafeInteger)) return;
    return projectUsage(totals, [...steps.keys()], false);
  }

  private pairedCalls(denials: unknown): HarnessTurnToolCall[] | undefined {
    if (this.uncertainTools || this.calls.size !== this.outcomes.size ||
        (denials != null && (!Array.isArray(denials) || denials.length > 0)) ||
        [...this.childParents].some(id => !this.calls.has(id))) return;
    const calls: HarnessTurnToolCall[] = [];
    const pairedSteps = new Set<string>();
    for (const [callId, { name, stepId }] of this.calls) {
      const status = this.outcomes.get(callId);
      if (!status) return;
      calls.push({ callId, name, status });
      pairedSteps.add(stepId);
    }
    for (const [id, step] of this.steps) if (step.expectsTool && !pairedSteps.has(id)) return;
    return calls;
  }
}

export class ClaudeTurnStream {
  private streamedText = "";
  private nextTextBlock = false;
  private partial = { text: "", reasoning: "" };
  private readonly toolNames = new Map<string, string>();
  private evidence = new ClaudeTurnEvidence();
  private readonly questionWatch: BlockingQuestionWatchdog;
  private stepModel?: string;
  private stepFirstDeltaAt?: number;
  private stepLastDeltaAt?: number;
  private stepReportedStream = false;

  constructor(
    private readonly emit: (event: HarnessTurnEvent) => void,
    private readonly onStepUsage?: (info: { model?: string; usage: ClaudeUsageSample; streamDurationMs?: number }) => void,
    questionWarnDelayMs = QUESTION_TOOL_WARN_DELAY_MS,
  ) {
    this.questionWatch = new BlockingQuestionWatchdog(emit, "Claude Code", questionWarnDelayMs);
  }

  get text(): string { return this.streamedText; }

  reset(): void {
    this.streamedText = "";
    this.nextTextBlock = false;
    this.partial = { text: "", reasoning: "" };
    this.toolNames.clear();
    this.evidence = new ClaudeTurnEvidence();
    this.questionWatch.clear();
    this.stepModel = undefined;
    this.stepFirstDeltaAt = undefined;
    this.stepLastDeltaAt = undefined;
    this.stepReportedStream = false;
  }

  terminalEvidence(frame: Record<string, unknown>, { allowIncomplete = false } = {}): TurnEvidence {
    return this.evidence.result(frame, allowIncomplete);
  }

  private emitTool(event: Extract<HarnessTurnEvent, { type: "tool-update" }>): void {
    this.questionWatch.observeToolUpdate(event);
    this.emit(event);
  }

  consume(msg: Record<string, unknown>, messageId: string, target: { text: string; servedModel?: string }): void {
    this.evidence.consume(msg, messageId);
    if (msg.parent_tool_use_id != null) return;
    if (msg.type === "stream_event") {
      const event = asRecord(msg.event);
      const delta = asRecord(event?.delta);
      if (event?.type === "message_start") {
        this.nextTextBlock = true;
        this.partial = { text: "", reasoning: "" };
        this.stepFirstDeltaAt = undefined;
        this.stepLastDeltaAt = undefined;
        this.stepReportedStream = false;
        const message = asRecord(event.message);
        const model = asString(message?.model) ?? undefined;
        if (model) {
          this.stepModel = model;
          target.servedModel = model;
        }
        const usage = extractClaudeUsage(message?.usage);
        if (usage && (usage.inputTokens !== undefined || usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined)) {
          this.onStepUsage?.({
            model: this.stepModel,
            usage: { inputTokens: usage.inputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens },
          });
        }
      }
      if (event?.type === "content_block_start") {
        const block = asRecord(event.content_block);
        if (block?.type === "text") this.nextTextBlock = true;
        for (const part of extractParts([block])) {
          if (part.type === "tool") {
            if (part.callId) this.toolNames.set(part.callId, part.name);
            this.emitTool({ type: "tool-update", messageId, callId: part.callId, name: part.name, status: "running" });
          } else if (part.type === "text" || part.type === "reasoning") {
            this.streamDelta(messageId, part.type, part.text);
          }
        }
      }
      if (delta?.type === "text_delta" && typeof delta.text === "string") this.streamDelta(messageId, "text", delta.text);
      if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") this.streamDelta(messageId, "reasoning", delta.thinking);
      if (event?.type === "message_delta") {
        const usage = extractClaudeUsage(event.usage);
        if (usage?.outputTokens !== undefined) {
          const streamDurationMs = this.stepFirstDeltaAt !== undefined && this.stepLastDeltaAt !== undefined && this.stepLastDeltaAt > this.stepFirstDeltaAt
            ? this.stepLastDeltaAt - this.stepFirstDeltaAt
            : undefined;
          this.stepReportedStream = true;
          this.onStepUsage?.({ model: this.stepModel, usage: { outputTokens: usage.outputTokens }, streamDurationMs });
        }
      }
      return;
    }
    if (msg.type === "user") {
      for (const result of toolResults(asRecord(msg.message)?.content)) {
        const name = this.toolNames.get(result.callId);
        if (name) this.emitTool({ type: "tool-update", messageId, name, ...result });
        this.toolNames.delete(result.callId);
      }
      return;
    }
    if (msg.type === "assistant") {
      const body = asRecord(msg.message);
      const model = asString(body?.model);
      if (model) {
        this.stepModel = model;
        target.servedModel = model;
      }
      const usage = extractClaudeUsage(body?.usage);
      if (usage) {
        const streamDurationMs = !this.stepReportedStream && this.stepFirstDeltaAt !== undefined && this.stepLastDeltaAt !== undefined && this.stepLastDeltaAt > this.stepFirstDeltaAt
          ? this.stepLastDeltaAt - this.stepFirstDeltaAt
          : undefined;
        this.onStepUsage?.({
          model: this.stepModel,
          usage: this.stepReportedStream
            ? { inputTokens: usage.inputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens }
            : usage,
          streamDurationMs,
        });
      }
      for (const part of extractParts(body?.content)) {
        if (part.type === "text" && part.text) {
          target.text += this.paragraph(target.text, part.text);
          this.completeDelta(messageId, "text", part.text);
        } else if (part.type === "reasoning") {
          this.completeDelta(messageId, "reasoning", part.text);
        } else if (part.type === "tool") {
          if (part.callId) this.toolNames.set(part.callId, part.name);
          this.emitTool({
            type: "tool-update",
            messageId,
            callId: part.callId,
            name: part.name,
            status: part.status ?? "running",
            input: part.input,
          });
        }
      }
    }
  }

  private paragraph(previous: string, next: string) {
    const lines = (previous.match(/\n+$/)?.[0].length ?? 0) + (next.match(/^\n+/)?.[0].length ?? 0);
    return (previous ? "\n".repeat(Math.max(0, 2 - lines)) : "") + next;
  }

  private textDelta(messageId: string, delta: string, boundary: boolean) {
    const text = boundary ? this.paragraph(this.streamedText, delta) : delta;
    this.nextTextBlock = false;
    this.streamedText += text;
    this.emit({ type: "text-delta", messageId, delta: text });
  }

  private streamDelta(messageId: string, kind: "text" | "reasoning", delta: string) {
    this.partial[kind] += delta;
    if (delta) {
      const now = Date.now();
      if (this.stepFirstDeltaAt === undefined) this.stepFirstDeltaAt = now;
      this.stepLastDeltaAt = now;
      if (kind === "text") this.textDelta(messageId, delta, this.nextTextBlock);
      else this.emit({ type: "reasoning-delta", messageId, delta });
    }
  }
  private completeDelta(messageId: string, kind: "text" | "reasoning", text: string) {
    const streamed = this.partial[kind];
    if (streamed.startsWith(text)) {
      this.partial[kind] = streamed.slice(text.length);
      return;
    }
    this.partial[kind] = "";
    const delta = text.startsWith(streamed) ? text.slice(streamed.length) : text;
    if (!delta) return;
    if (kind === "text") this.textDelta(messageId, delta, !streamed);
    else this.emit({ type: "reasoning-delta", messageId, delta });
  }
}

function parseLine(line: string) {
  try { return asRecord(JSON.parse(line)); } catch { return null; }
}

const localCommandTags = "local-command-caveat|command-name|command-message|command-args|local-command-stdout|local-command-stderr";
const leadingLocalCommandBlock = new RegExp("^\\s*<(" + localCommandTags + ")\\s*(?:/>|>([\\s\\S]*?)</\\1\\s*>)", "i");

function cleanLocalCommandText(text: string, includeCommandOutput = false) {
  let rest = text;
  const fields = new Map<string, string>(), output: string[] = [];
  for (let block = leadingLocalCommandBlock.exec(rest); block; block = leadingLocalCommandBlock.exec(rest)) {
    const kind = block[1].toLowerCase(), value = block[2]?.trim() ?? "";
    fields.set(kind, value);
    if (includeCommandOutput && (kind === "local-command-stdout" || kind === "local-command-stderr")) output.push(value);
    rest = rest.slice(block[0].length);
  }
  const body = rest.trim();
  // A leading caveat can precede normal dialogue. Otherwise the whole text must be a command record.
  if (!fields.size || (!fields.has("local-command-caveat") && (body || (fields.size === 1 && fields.has("command-args"))))) {
    return { text, usage: false, otherCommand: false };
  }
  const name = fields.get("command-name") || fields.get("command-message") || "";
  const usage = /^\/?usage$/i.test(name);
  const otherCommand = !!name && !usage;
  const command = includeCommandOutput && otherCommand ? [name, fields.get("command-args")].filter(Boolean).join(" ") : "";
  return { text: [command, ...output, body].filter(Boolean).join("\n"), usage, otherCommand };
}

const SCAN_CLAUDE_SESSION_MAX_BYTES = 512 * 1024;
const SCAN_CLAUDE_CWD_MAX_BYTES = 8 * 1024 * 1024;

async function scanClaudeSession(file: FileHandle, cwd: string | undefined, size: number) {
  let directory: string | undefined, createdAt: string | undefined, title: string | undefined;
  let sawUsage = false, sawConversation = false;
  // Keep CR bytes and split only on LF. readline strips CRLF, making byte offsets ambiguous.
  async function* lines() {
    let pending = "", consumed = 0;
    const input = file.createReadStream({ autoClose: false, start: 0, end: SCAN_CLAUDE_CWD_MAX_BYTES - 1, encoding: "utf8" });
    for await (const chunk of input) {
      const parts: string[] = chunk.split("\n");
      const tail = parts.pop()!;
      for (const part of parts) {
        yield pending + part;
        pending = "";
      }
      consumed += Buffer.byteLength(chunk);
      if (directory && consumed >= SCAN_CLAUDE_SESSION_MAX_BYTES && size > consumed) return;
      pending += tail;
    }
    if (pending && size <= SCAN_CLAUDE_CWD_MAX_BYTES) yield pending;
  }
  let offset = 0;
  for await (const line of lines()) {
    offset += Buffer.byteLength(line);
    const beyondTitle = offset > SCAN_CLAUDE_SESSION_MAX_BYTES;
    offset++;
    if (beyondTitle && directory) break;
    const entry = parseLine(line);
    if (!entry) continue;
    if (!directory) {
      directory = asString(entry.cwd) ?? undefined;
      if (directory) {
        if (cwd && (!isAbsolute(directory) || !isPathWithin(cwd, directory))) return;
        if (!beyondTitle) createdAt = asString(entry.timestamp) ?? undefined;
      }
    }
    // An initial image can push the top-level cwd past the normal title scan.
    if (beyondTitle) {
      if (directory) break;
      continue;
    }
    if ((entry.type === "user" || entry.type === "assistant") && entry.parent_tool_use_id == null) {
      const body = asRecord(entry.message);
      const conversational = entry.isMeta !== true && (entry.type === "user" || body?.model !== "<synthetic>");
      for (const part of extractParts(body?.content)) {
        if (part.type !== "text") {
          sawConversation ||= conversational;
          continue;
        }
        const cleaned = cleanLocalCommandText(part.text);
        const text = asString(cleaned.text);
        const bareUsage = entry.type === "user" && text?.toLowerCase() === "/usage";
        sawUsage ||= cleaned.usage || bareUsage;
        sawConversation ||= cleaned.otherCommand;
        if (conversational && text && !bareUsage) {
          sawConversation = true;
          if (!title && entry.type === "user") title = text.replace(/\s+/g, " ").slice(0, 120);
        }
      }
    }
    if (directory && title) break;
  }
  if ((cwd && !directory) || (size <= SCAN_CLAUDE_SESSION_MAX_BYTES && sawUsage && !sawConversation)) return;
  return { cwd: directory, createdAt, ...(title && { title }) };
}

async function projectDirs(configDir: string, allowMissing = true) {
  const projects = join(configDir, "projects");
  const dirs = await readdir(projects, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" && allowMissing) return [];
    throw error;
  });
  return dirs.filter((entry) => entry.isDirectory()).map(({ name }) => join(projects, name));
}

async function transcriptFile(configDir: string, filename: string) {
  for (const project of await projectDirs(configDir)) {
    const file = join(project, filename);
    const info = await lstat(file).catch(() => undefined);
    if (info?.isFile()) return { file, info };
  }
}

export async function findClaudeTranscriptFile(configDir: string, nativeSessionId: string, historyDir?: string): Promise<string | null> {
  const filename = checkNativeSessionId(nativeSessionId) + ".jsonl";
  const source = await transcriptFile(configDir, filename) ?? (historyDir ? await transcriptFile(historyDir, filename) : undefined);
  return source?.file ?? null;
}

export async function claudeSessionTarget(configDir: string, nativeSessionId?: string, historyDir?: string) {
  const resume = Boolean(nativeSessionId && await findClaudeTranscriptFile(configDir, nativeSessionId, historyDir));
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  return { resume, nativeSessionId: nativeSessionId && (resume || uuid.test(nativeSessionId)) ? nativeSessionId : randomUUID() };
}

async function copyTranscript(root: string, source: { file: string; info: Stats }) {
  const dir = await realpath(await ensureDir(join(root, "projects", basename(dirname(source.file)))));
  if (!isPathWithin(await realpath(root), dir)) throw failedPrecondition("Claude history left its session profile.");
  const target = join(dir, basename(source.file));
  const saved = await lstat(target).catch(() => undefined);
  if (saved?.isFile() && saved.dev === source.info.dev && saved.ino === source.info.ino) return target;
  const temp = join(dir, "." + randomUUID() + ".jsonl");
  try {
    try { await link(source.file, temp); }
    catch (error) {
      if (!["EXDEV", "EPERM", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await copyFile(source.file, temp);
      await utimes(temp, source.info.atime, source.info.mtime);
    }
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
  return target;
}

export async function preserveClaudeHistory(configDir: string, historyDir: string, nativeSessionId: string, removeSource: boolean) {
  const filename = checkNativeSessionId(nativeSessionId) + ".jsonl";
  const source = await transcriptFile(configDir, filename);
  if (!source) return;
  const target = await copyTranscript(historyDir, source);
  if (!removeSource || join(await realpath(dirname(source.file)), filename) === target) return;
  await rm(source.file, { force: true });
  await rmdir(dirname(source.file)).catch((error: NodeJS.ErrnoException) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error;
  });
}

export async function restoreClaudeHistory(configDir: string, historyDir: string, nativeSessionId: string) {
  const filename = checkNativeSessionId(nativeSessionId) + ".jsonl";
  if (await transcriptFile(configDir, filename)) return false;
  const source = await transcriptFile(historyDir, filename);
  if (!source) return false;
  await copyTranscript(configDir, source);
  return true;
}

export async function readClaudeHistory(configDir: string, nativeSessionId: string, options: HarnessHistoryOptions, historyDir?: string) {
  const filename = checkNativeSessionId(nativeSessionId) + ".jsonl";
  const source = (historyDir ? await transcriptFile(historyDir, filename) : undefined) ?? await transcriptFile(configDir, filename);
  const messages: HarnessMessage[] = [];
  const tools = new Map<string, ToolPart>();
  if (source) {
    const raw = await readFile(source.file, "utf8");
    for (const [index, line] of raw.split("\n").entries()) {
      const entry = parseLine(line);
      if (!entry || (entry.type !== "user" && entry.type !== "assistant") || entry.parent_tool_use_id != null) continue;
      const body = asRecord(entry.message);
      for (const result of toolResults(body?.content)) {
        const tool = tools.get(result.callId);
        if (tool) Object.assign(tool, result);
      }
      const parts = extractParts(body?.content).map(part => part.type === "text"
        ? { ...part, text: cleanLocalCommandText(part.text, true).text } : part)
        .filter(part => part.type !== "text" || part.text);
      for (const part of parts) if (part.type === "tool" && part.callId) tools.set(part.callId, part);
      if (parts.length) {
        const modelId = asString(body?.model) ?? undefined;
        messages.push({
          id: asString(entry.uuid) ?? asString(body?.id) ?? `line-${index}`, role: entry.type, parts,
          createdAt: asString(entry.timestamp) ?? undefined, modelId,
          ...(entry.type === "assistant" && modelId ? { observedModel: modelId } : {}),
        });
      }
    }
  }
  return pageHistory(messages, options);
}

export async function listClaudeSessions({ environment, limit = 50, cwd }: HarnessListNativeSessionsOptions) {
  const projects = await projectDirs(claudeConfigDir(environment), !configuredDir(environment));
  const candidates = (await Promise.all(projects.map(async (project) => {
    const entries = await readdir(project, { withFileTypes: true }).catch(() => []);
    return Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).map(async ({ name }) => {
      const file = join(project, name);
      const info = await stat(file).catch(() => undefined);
      return { file, nativeSessionId: name.slice(0, -6), mtime: info?.mtimeMs ?? 0, size: info?.size ?? 0 };
    }));
  }))).flat().filter((row) => row.mtime).sort((a, b) => b.mtime - a.mtime);
  const items = [];
  for (const row of candidates) {
    if (items.length >= limit) break;
    try { checkNativeSessionId(row.nativeSessionId); } catch { continue; }
    const fd = await open(row.file, "r").catch(() => undefined);
    if (!fd) continue;
    let summary: Awaited<ReturnType<typeof scanClaudeSession>>;
    try {
      summary = await scanClaudeSession(fd, cwd, row.size);
    } finally { await fd.close(); }
    if (!summary) continue;
    items.push({ targetId: CLAUDE_TARGET_ID, nativeSessionId: row.nativeSessionId, ...summary,
      updatedAt: new Date(row.mtime).toISOString(), sourceDir: dirname(row.file) });
  }
  return items;
}
