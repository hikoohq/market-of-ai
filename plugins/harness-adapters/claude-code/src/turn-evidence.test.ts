import * as assert from "node:assert/strict";
import { test } from "node:test";
import { ClaudeTurnStream } from "./transcript.js";

test("Claude preserves whole paragraphs in streamed and completed turn text", () => {
  const output: string[] = [], target = { text: "" };
  const stream = new ClaudeTurnStream(event => { if (event.type === "text-delta") output.push(event.delta); });
  const feed = (event: Record<string, unknown>) => stream.consume({ type: "stream_event", event }, "turn", target);
  const part = (text: string) => ({ type: "text", text });
  feed({ type: "message_start", message: { id: "one" } });
  for (const chunks of [["Fi", "rst"], ["\nSec", "ond"]]) {
    feed({ type: "content_block_start", content_block: part("") });
    for (const text of chunks) feed({ type: "content_block_delta", delta: { type: "text_delta", text } });
  }
  stream.consume({ type: "assistant", message: { id: "one", content: [part("First"), part("\nSecond")] } }, "turn", target);
  stream.consume({ type: "assistant", message: { id: "two", content: [part("Third")] } }, "turn", target);
  assert.equal(target.text, "First\n\nSecond\n\nThird");
  assert.equal(output.join(""), target.text);
});

test("Claude verifies cumulative native deltas by message ID and reports only paired tools", () => {
  const stream = new ClaudeTurnStream(() => {});
  const feed = (frame: Record<string, unknown>) => stream.consume(frame, "turn", { text: "" });
  const event = (type: string, fields = {}) => feed({ type: "stream_event", api_message_id: "step", event: { type, ...fields } });
  const tool = { type: "tool_use", id: "read-id", name: "Read" };
  const usage = { input_tokens: 3, cache_read_input_tokens: 9, cache_creation_input_tokens: 0, output_tokens: 0 };
  event("message_start", { message: { id: "step", usage } });
  event("content_block_start", { content_block: tool });
  feed({ type: "assistant", message: { id: "step", usage, content: [tool] } });
  event("message_delta", { usage: { output_tokens: 1 } });
  event("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5, completion_tokens_details: { thinking_tokens: 0 } } });
  event("message_stop");
  const result = { begun_message_ids: ["step"], usage: { ...usage, output_tokens: 5, output_tokens_details: { thinking_tokens: 0 } } };
  feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read-id" }] } });
  assert.deepEqual(stream.terminalEvidence(result), {
    turnUsage: { source: "claude_stream_message_dedup_verified_result", responseIds: ["step"], inputTokens: 12,
      cachedInputTokens: 9, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
    toolObservable: true, toolCalls: [{ callId: "read-id", name: "Read", status: "completed" }],
  });
  assert.deepEqual(stream.terminalEvidence({ ...result, begun_message_ids: ["earlier"] }), {
    toolObservable: true, toolCalls: [{ callId: "read-id", name: "Read", status: "completed" }],
  });
  assert.equal(stream.terminalEvidence({ usage: { ...usage, output_tokens: 6 } }).turnUsage, undefined);
  assert.equal(stream.terminalEvidence({ ...result, permission_denials: [{}] }).toolCalls, undefined);
  feed({ type: "assistant", parent_tool_use_id: "unobserved-agent" });
  assert.equal(stream.terminalEvidence(result).toolObservable, undefined);
});

test("Claude reconciles a delegated response and recovers usage before result without attesting tools", () => {
  const stream = new ClaudeTurnStream(() => {});
  const feed = (frame: Record<string, unknown>) => stream.consume(frame, "turn", { text: "" });
  const parent = { input_tokens: 4, cache_read_input_tokens: 3, cache_creation_input_tokens: 0, output_tokens: 2 };
  const child = { input_tokens: 7, cache_creation_input_tokens: 5, output_tokens: 6 };
  const tool = { type: "tool_use", id: "agent-call", name: "Agent" };
  const nested = { type: "tool_use", id: "nested-call", name: "Agent" };
  feed({ type: "stream_event", event: { type: "message_start", message: { id: "parent", usage: parent } } });
  feed({ type: "stream_event", event: { type: "content_block_start", content_block: tool } });
  feed({ type: "assistant", user_message_uuid: "child-turn", parent_tool_use_id: tool.id,
    message: { id: "child", usage: child, content: [nested] } });
  feed({ type: "assistant", parent_tool_use_id: tool.id, message: { id: "child", usage: { output_tokens: 1 } } });
  feed({ type: "stream_event", event: { type: "message_delta", usage: parent, delta: { stop_reason: "tool_use" } } });
  assert.deepEqual(stream.terminalEvidence({ usage: { input_tokens: 4 } }, { allowIncomplete: true }), {
    turnUsage: { source: "claude_stream_message_dedup", responseIds: ["parent", "child"], inputTokens: 19,
      cachedInputTokens: 3, cacheWriteInputTokens: 5, outputTokens: 8 },
  });
  feed({ type: "stream_event", event: { type: "message_stop" } });
  feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: tool.id }] } });
  assert.deepEqual(stream.terminalEvidence({ num_turns: 1, begun_message_ids: ["parent", "child"],
    usage: { input_tokens: 11, cache_read_input_tokens: 3, cache_creation_input_tokens: 5, output_tokens: 8 } }), {
    toolObservable: true, toolCalls: [{ callId: tool.id, name: "Agent", status: "completed" }],
    turnUsage: { source: "claude_stream_message_dedup_verified_result", responseIds: ["parent", "child"], inputTokens: 19,
      cachedInputTokens: 3, cacheWriteInputTokens: 5, outputTokens: 8 },
  });
  feed({ type: "assistant", parent_tool_use_id: nested.id, message: { id: "grandchild", usage: { input_tokens: 2, output_tokens: 3 } } });
  feed({ type: "assistant", parent_tool_use_id: "unowned-tool", message: { id: "other-child", usage: child } });
  feed({ type: "stream_event", event: { type: "message_start", message: { id: "pending", usage: parent } } });
  feed({ type: "assistant", user_message_uuid: "other-turn", message: { id: "other", usage: child } });
  feed({ type: "assistant", message: { id: "unowned", usage: child } });
  const partial = stream.terminalEvidence({}, { allowIncomplete: true }).turnUsage;
  assert.deepEqual([partial?.responseIds, partial?.inputTokens, partial?.outputTokens], [["parent", "child", "grandchild"], 21, 11]);
});
