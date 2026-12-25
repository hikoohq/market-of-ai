import assert from "node:assert/strict";
import { test } from "node:test";
import { StdioMcpProxy } from "../antigravity/dist/mcp-proxy.js";
import { CodexStdioMcpProxy } from "../codex/dist/mcp-router.js";

for (const [adapter, Proxy] of [["Antigravity", StdioMcpProxy], ["Codex", CodexStdioMcpProxy]]) {
  test(adapter + " forwards MCP tools with the host operation budgets", async () => {
    const calls = [], peer = {
      isClosed: false,
      notify() {},
      async call(method, params, timeout) {
        calls.push({ method, params, timeout });
        return {};
      },
    };
    const proxy = Reflect.construct(Proxy, ["hikoo-group-chat", undefined, peer]);
    const tools = [
      ["ask_user", {}, 0],
      ["manage_worktree", { action: "create" }, 660_000],
      ["manage_group_member", { action: "restart" }, 240_000],
      ["manage_group_member", { action: "stop" }, 240_000],
      ["start_member", {}, 240_000],
      ["read_memory", {}, 120_000],
    ];
    for (const [name, args] of tools) {
      await proxy.forward({ method: "tools/call", id: name, params: { name, arguments: args } });
    }
    await proxy.forward({ method: "tools/list", id: "list" });
    assert.deepEqual(calls.map(({ timeout }) => timeout), [undefined, ...tools.map(tool => tool[2]), undefined]);
    assert.deepEqual(calls.slice(1, -1).map(({ params }) => params), tools.map(([name, args]) => ({ name, arguments: args })));
  });
}
