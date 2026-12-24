import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { connect, Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import { CodexAdapter } from "./index.js";
import {
  CodexMcpHost,
  codexMcpSocketPath,
  GROUP_MCP_SERVER_NAME,
  HOST_MCP_SERVER_NAMES,
  SECRETARY_MCP_SERVER_NAME,
  type CodexHostMcpName,
} from "./mcp-router.js";

async function pingChannels(host: CodexMcpHost, pathFor = (name: CodexHostMcpName) => host.mcpSocketPathFor(name)): Promise<void> {
  await Promise.all(HOST_MCP_SERVER_NAMES.map(async name => {
    const client = connect(pathFor(name));
    const peer = new JsonRpcPeer(new LineTransport({ input: client, output: client, onClose: () => client.destroy() }));
    const reply = await peer.call("ping", {}, 1_000).finally(() => peer.close());
    assert.deepEqual(reply, {});
  }));
}

test("Codex pipe names are stable across Windows path spellings and isolate runtimes and channels", () => {
  const runtime = "D:/Hikoo/runtime/";
  assert.equal(
    codexMcpSocketPath(runtime, GROUP_MCP_SERVER_NAME, "win32"),
    String.raw`\\.\pipe\hikoo-codex-m-68939fe5f99c906015ee`,
  );
  const endpoints = new Set<string>();
  for (const [index, name] of HOST_MCP_SERVER_NAMES.entries()) {
    const prefix = `\\\\.\\pipe\\hikoo-codex-${["m", "s", "r"][index]}-`;
    const endpoint = codexMcpSocketPath(runtime, name, "win32");
    assert.ok(endpoint.startsWith(prefix), endpoint);
    assert.match(endpoint.slice(prefix.length), /^[a-f0-9]{20}$/u);
    assert.equal(codexMcpSocketPath("d:\\hikoo\\runtime", name, "win32"), endpoint);
    endpoints.add(endpoint);
    endpoints.add(codexMcpSocketPath("D:/Other Hikoo/runtime", name, "win32"));
  }
  assert.equal(endpoints.size, 6);
  assert.equal(codexMcpSocketPath("runtime", GROUP_MCP_SERVER_NAME, "darwin"), join("runtime", "codex-sockets", "m.sock"));
  const longRuntime = join(tmpdir(), "runtime".repeat(16));
  assert.match(codexMcpSocketPath(longRuntime, GROUP_MCP_SERVER_NAME, "linux"), /hikoo-cx\.[a-f0-9]{12}[\\/]m\.sock$/u);
});

async function windowsListenFixture(t: TestContext, fault: (name: CodexHostMcpName) => string | undefined) {
  const base = await mkdtemp(join(tmpdir(), "hikoo-cx-win-"));
  const runtime = join(base, "runtime");
  const host = new CodexMcpHost(runtime, { platform: "win32", pipeRetryDelaysMs: [1, 2] });
  const perChannel = new Map(HOST_MCP_SERVER_NAMES.map((name, index) => {
    const pipe = host.mcpSocketPathFor(name);
    // On POSIX, use real Unix socket handles to exercise the same listen and cleanup lifecycle.
    const target = process.platform === "win32" ? pipe : join(base, `${index}.sock`);
    return [pipe, { name, target }];
  }));
  const attempts: Array<{ name: CodexHostMcpName; server: Server }> = [];
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, "listen", function (this: Server, path: string) {
    const entry = perChannel.get(path);
    assert.ok(entry, `unexpected listen endpoint: ${path}`);
    attempts.push({ name: entry.name, server: this });
    const code = fault(entry.name);
    if (!code) return listen.call(this, entry.target);
    process.nextTick(() => this.emit("error", Object.assign(new Error(`fixture listen ${code}`), { code })));
    return this;
  });
  t.after(async () => {
    await host.close();
    await rm(base, { recursive: true, force: true });
  });
  return { host, runtime, attempts, pathFor: (name: CodexHostMcpName) => perChannel.get(host.mcpSocketPathFor(name))!.target };
}

test("Codex retries Windows pipe contention with fresh servers and shares concurrent starts", { timeout: 5_000 }, async t => {
  const errors = ["EACCES", "EADDRINUSE"];
  const { host, runtime, attempts, pathFor } = await windowsListenFixture(t, () => errors.shift());
  await mkdir(runtime);
  await writeFile(join(runtime, "codex-sockets"), "keep");

  await Promise.all([host.start(), host.start()]);
  assert.deepEqual(attempts.map(({ name }) => name), [GROUP_MCP_SERVER_NAME, GROUP_MCP_SERVER_NAME, ...HOST_MCP_SERVER_NAMES]);
  assert.equal(new Set(attempts.map(({ server }) => server)).size, attempts.length);
  assert.ok(attempts.slice(0, 2).every(({ server }) => !server.listening && server.listenerCount("listening") === 0));
  assert.deepEqual(await readdir(runtime), ["codex-sockets"]);
  assert.equal(await readFile(join(runtime, "codex-sockets"), "utf8"), "keep");
  const codexHome = join(runtime, "codex-home");
  await host.ensureCodexConfig(codexHome);
  const config = await readFile(join(codexHome, "config.toml"), "utf8");
  const args = /^args = (.+)$/m.exec(config);
  assert.ok(args);
  assert.deepEqual(JSON.parse(args[1]).slice(1), [host.mcpSocketPath, GROUP_MCP_SERVER_NAME]);
  await pingChannels(host, pathFor);
});

for (const causeCode of ["EACCES", "EADDRINUSE"]) {
  test(`Codex rolls back earlier channels and can restart after persistent Windows pipe ${causeCode}`, { timeout: 5_000 }, async t => {
    let blocked = true;
    const { host, attempts, pathFor } = await windowsListenFixture(t, name =>
      blocked && name === SECRETARY_MCP_SERVER_NAME ? causeCode : undefined);
    const endpoint = host.mcpSocketPathFor(SECRETARY_MCP_SERVER_NAME);

    await assert.rejects(host.start(), {
      code: "UNAVAILABLE",
      message: `Codex host MCP pipe "${endpoint}" (${SECRETARY_MCP_SERVER_NAME}) is already in use (${causeCode}). Close any conflicting Hikoo process and retry.`,
      details: { channel: SECRETARY_MCP_SERVER_NAME, endpoint, causeCode },
    });
    assert.deepEqual(attempts.map(({ name }) => name),
      [GROUP_MCP_SERVER_NAME, SECRETARY_MCP_SERVER_NAME, SECRETARY_MCP_SERVER_NAME, SECRETARY_MCP_SERVER_NAME]);
    assert.ok(attempts.every(({ server }) => !server.listening));

    blocked = false;
    await host.start();
    await pingChannels(host, pathFor);
  });
}

test("Codex closes all channels when close is requested during a Windows pipe retry", { timeout: 5_000 }, async t => {
  let sawConflict!: () => void;
  const conflict = new Promise<void>(resolve => { sawConflict = resolve; });
  let blocked = true;
  const { host, attempts } = await windowsListenFixture(t, name => {
    if (name !== SECRETARY_MCP_SERVER_NAME || !blocked) return;
    blocked = false;
    sawConflict();
    return "EACCES";
  });

  const started = host.start();
  await Promise.race([conflict, started.then(() => assert.fail("start finished without contention"))]);
  await Promise.all([started, host.close()]);
  assert.deepEqual(attempts.map(({ name }) => name),
    [GROUP_MCP_SERVER_NAME, SECRETARY_MCP_SERVER_NAME, SECRETARY_MCP_SERVER_NAME, HOST_MCP_SERVER_NAMES[2]]);
  assert.ok(attempts.every(({ server }) => !server.listening));
});

test("Codex preserves host sockets through recovery and checks the desktop before reopening", async (t) => {
  const runtimeDir = await mkdtemp(join(tmpdir(), "hikoo-cx-test-"));
  let installed = false, quit = 0;
  const adapter = new CodexAdapter({ runtimeDir, hasDesktopApp: async () => installed, quitDesktopApp: async () => { quit++; return false; } });
  const host = new CodexMcpHost(runtimeDir), replacement = adapter.mcpHost!;
  // Only POSIX publishes a socket directory that a regular file can block.
  const blockedPath = process.platform === "win32" ? undefined : dirname(host.mcpSocketPath);
  t.after(async () => {
    await host.close();
    await replacement.close();
    if (blockedPath) await rm(blockedPath, { force: true });
    await rm(runtimeDir, { recursive: true, force: true });
  });
  if (blockedPath) {
    await mkdir(dirname(blockedPath), { recursive: true });
    await writeFile(blockedPath, "keep");
    await assert.rejects(Promise.all([host.start(), host.start()]));
    assert.equal(await readFile(blockedPath, "utf8"), "keep");
    await unlink(blockedPath);
  }
  await host.start();
  await pingChannels(host);
  // On Windows the replacement must wait until the original server releases the pipe.
  if (process.platform === "win32") {
    const listen = Server.prototype.listen;
    let reportConflict!: (error: NodeJS.ErrnoException) => void;
    const conflict = new Promise<NodeJS.ErrnoException>(resolve => { reportConflict = resolve; });
    const observeListen = t.mock.method(Server.prototype, "listen", function (this: Server, ...args: unknown[]) {
      if (args[0] === host.mcpSocketPath) this.once("error", reportConflict);
      return Reflect.apply(listen, this, args);
    });
    const starting = replacement.start();
    let error: NodeJS.ErrnoException;
    try {
      error = await Promise.race([conflict, starting.then(() => assert.fail("both hosts listened on the same pipe"))]);
    } finally {
      observeListen.mock.restore();
    }
    assert.ok(error.code === "EACCES" || error.code === "EADDRINUSE", error.message);
    await host.close();
    await starting;
  } else {
    await replacement.start();
    await host.close();
  }
  await pingChannels(replacement);
  const installation = { targetId: adapter.targetId, displayName: adapter.displayName, kind: adapter.kind, entryPath: process.execPath, version: null, available: true };
  const reopen = { action: "reopen-desktop", installation, cwd: tmpdir() } as const;
  // The adapter only supports reopening Codex Desktop on macOS.
  if (!adapter.capabilities.openDesktop) return assert.rejects(adapter.recover(reopen), { code: "NOT_SUPPORTED" });
  for (const [present, code] of [[false, "DESKTOP_APP_NOT_INSTALLED"], [true, "DESKTOP_QUIT_TIMEOUT"]] as const) {
    installed = present;
    await assert.rejects(adapter.recover(reopen), { code: "FAILED_PRECONDITION", details: { code } });
  }
  assert.equal(quit, 1);
});
