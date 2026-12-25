import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseJsonc } from "@hikoo-core/ai-tide-core";
import { prepareDesktopMcpConfig } from "./mcp-config.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-desktop-mcp-"));
  const previous = process.env.HIKOO_HOME;
  process.env.HIKOO_HOME = join(root, "home");
  t.after(async () => {
    if (previous === undefined) delete process.env.HIKOO_HOME;
    else process.env.HIKOO_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  return { root, config: join(root, "app", "mcp.json") };
}

test("desktop MCP config merges host and user servers, then restores the file", async (t) => {
  const { config } = await fixture(t);
  await mkdir(join(config, ".."), { recursive: true });
  await writeFile(config, JSON.stringify({ theme: "dark", mcpServers: { native: { command: "echo" } } }));
  const prepared = await prepareDesktopMcpConfig({ targetId: "fixture", mcpConfigPaths: [config] }, [
    { name: "hikoo-group-chat", transport: "stdio", command: process.execPath,
      args: ["/tmp/host-mcp.mjs"], env: { HIKOO_MEMBER_KEY_FILE: "/tmp/member.key" } },
    { name: "remote", transport: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer token" } },
  ]);
  const written = JSON.parse(await readFile(config, "utf8"));
  assert.equal(written.theme, "dark");
  assert.deepEqual(written.mcpServers.native, { command: "echo" });
  const host = written.mcpServers["hikoo-group-chat"];
  assert.equal(host.command, "/bin/sh");
  assert.equal(host.args.length, 1);
  // Windows stat does not report POSIX owner-only execute permissions.
  if (process.platform !== "win32") assert.equal((await stat(host.args[0])).mode & 0o777, 0o700);
  const wrapper = await readFile(host.args[0], "utf8");
  assert.match(wrapper, /export HIKOO_MEMBER_KEY_FILE='\/tmp\/member.key'/);
  assert.match(wrapper, /exec /);
  assert.deepEqual(written.mcpServers.remote,
    { type: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer token" } });
  await prepared.cleanup();
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), {
    theme: "dark", mcpServers: { native: { command: "echo" } },
  });
  await assert.rejects(stat(host.args[0]), { code: "ENOENT" });
});

test("desktop MCP config keeps servers until the last session closes", async (t) => {
  const { config } = await fixture(t);
  const profile = { targetId: "fixture", mcpConfigPaths: [config] };
  const servers = [{ name: "hikoo-group-chat", transport: "stdio" as const, command: "node", args: ["host.mjs"] }];
  const first = await prepareDesktopMcpConfig(profile, servers);
  const second = await prepareDesktopMcpConfig(profile, servers);
  await first.cleanup();
  await first.cleanup();
  assert.equal(JSON.parse(await readFile(config, "utf8")).mcpServers["hikoo-group-chat"].command, "node");
  await second.cleanup();
  await assert.rejects(stat(config), { code: "ENOENT" });
});

test("desktop MCP config rejects another member before changing a config or wrapper", async (t) => {
  const { root, config } = await fixture(t);
  const profile = { targetId: "fixture", mcpConfigPaths: [config] };
  const servers = (member: string) => [{ name: "hikoo-group-chat", transport: "stdio" as const, command: process.execPath,
    env: { HIKOO_MEMBER_KEY_FILE: join(root, member + ".key") } }];
  const first = await prepareDesktopMcpConfig(profile, servers("first"));
  const firstConfig = await readFile(config, "utf8");
  const firstWrapper = JSON.parse(firstConfig).mcpServers["hikoo-group-chat"].args[0];
  const firstContents = await readFile(firstWrapper, "utf8");
  await assert.rejects(prepareDesktopMcpConfig(profile, servers("second")), {
    code: "FAILED_PRECONDITION", details: { code: "DESKTOP_MCP_BINDING_CONFLICT" },
  });
  assert.equal(await readFile(config, "utf8"), firstConfig);
  assert.equal(await readFile(firstWrapper, "utf8"), firstContents);
  await first.cleanup();

  const second = await prepareDesktopMcpConfig(profile, servers("second"));
  const secondWrapper = JSON.parse(await readFile(config, "utf8")).mcpServers["hikoo-group-chat"].args[0];
  assert.notEqual(secondWrapper, firstWrapper);
  await second.cleanup();
});

test("desktop sessions with and without mounted MCP cannot share the same config in either opening order", async (t) => {
  const { config } = await fixture(t);
  const profile = { targetId: "fixture", mcpConfigPaths: [config] };
  const servers = [{ name: "team", transport: "stdio" as const, command: "node" }];
  const conflict = { code: "FAILED_PRECONDITION", details: { code: "DESKTOP_MCP_BINDING_CONFLICT" } };

  const ordinary = await prepareDesktopMcpConfig(profile, []);
  await assert.rejects(prepareDesktopMcpConfig(profile, servers), conflict);
  await assert.rejects(stat(config), { code: "ENOENT" });
  await ordinary.cleanup();

  const member = await prepareDesktopMcpConfig(profile, servers);
  await assert.rejects(prepareDesktopMcpConfig(profile, undefined), conflict);
  assert.equal(JSON.parse(await readFile(config, "utf8")).mcpServers.team.command, "node");
  await member.cleanup();
  const reopened = await prepareDesktopMcpConfig(profile, []);
  await reopened.cleanup();
  await assert.rejects(stat(config), { code: "ENOENT" });
});

test("desktop MCP config does not leave an empty mcpServers key", async (t) => {
  const { config } = await fixture(t);
  await mkdir(join(config, ".."), { recursive: true });
  await writeFile(config, JSON.stringify({ theme: "dark" }));
  const prepared = await prepareDesktopMcpConfig({ targetId: "fixture", mcpConfigPaths: [config] }, [
    { name: "remote", transport: "sse", url: "https://example.test/sse" },
  ]);
  await prepared.cleanup();
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), { theme: "dark" });
});

test("desktop MCP config refuses to overwrite a user server and unresolved secrets", async (t) => {
  const { config } = await fixture(t);
  await mkdir(join(config, ".."), { recursive: true });
  await writeFile(config, JSON.stringify({ mcpServers: { native: { command: "echo" } } }));
  await assert.rejects(prepareDesktopMcpConfig({ targetId: "fixture", mcpConfigPaths: [config] }, [
    { name: "native", transport: "stdio", command: "echo" },
  ]), (error: { code?: string; details?: { code?: string } }) =>
    error.code === "FAILED_PRECONDITION" && error.details?.code === "MCP_NAME_CONFLICT");
  await assert.rejects(prepareDesktopMcpConfig({ targetId: "fixture-2", mcpConfigPaths: [config] }, [
    { name: "remote", transport: "http", url: "https://example.test", headers: {
      Authorization: { $secretRef: "token", issuerPluginId: "vortex.host" },
    } },
  ]), /Unresolved SecretRef/);
});

test("desktop MCP config supports custom top-level key such as Zed context_servers", async (t) => {
  const { config } = await fixture(t);
  await mkdir(join(config, ".."), { recursive: true });
  await writeFile(config, JSON.stringify({ theme: "One Dark", context_servers: { existing: { command: "echo" } } }));
  const prepared = await prepareDesktopMcpConfig(
    { targetId: "zed-desktop", mcpConfigPaths: [config], mcpConfigKey: "context_servers" },
    [{ name: "hikoo-group-chat", transport: "sse", url: "http://127.0.0.1:9999/sse" }],
  );
  const during = JSON.parse(await readFile(config, "utf8"));
  assert.ok(during.context_servers?.["hikoo-group-chat"]);
  assert.ok(during.context_servers?.existing);
  assert.equal(during.mcpServers, undefined);
  await prepared.cleanup();
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), {
    theme: "One Dark",
    context_servers: { existing: { command: "echo" } },
  });
});

test("Zed mounts and removes only its own MCP entry in commented settings.json", async t => {
  const { root } = await fixture(t);
  const dir = join(root, "Users", "alice", ".config", "zed"), config = join(dir, "settings.json");
  await mkdir(dir, { recursive: true });
  const original = '{\n  // Zed preferences\n  "theme": "One Dark",\n  "context_servers": {\n    // Native server\n    "local": { "command": "echo" },\n  },\n}\n';
  await writeFile(config, original);
  const prepared = await prepareDesktopMcpConfig({ targetId: "zed-desktop", mcpConfigKey: "context_servers", mcpConfigPaths: [config] }, [
    { name: "team", transport: "stdio", command: "node", args: ["team.mjs"] },
  ]);
  try {
    const text = await readFile(config, "utf8");
    assert.match(text, /\/\/ Zed preferences/);
    assert.match(text, /\/\/ Native server/);
    assert.deepEqual(parseJsonc(text), { theme: "One Dark", context_servers: {
      local: { command: "echo" }, team: { command: "node", args: ["team.mjs"] },
    } });
    await writeFile(config, text.replace("One Dark", "One Light"));
  } finally { await prepared.cleanup(); }
  const restored = await readFile(config, "utf8");
  assert.match(restored, /\/\/ Zed preferences/);
  assert.match(restored, /\/\/ Native server/);
  assert.deepEqual(parseJsonc(restored), { theme: "One Light", context_servers: { local: { command: "echo" } } });
});
