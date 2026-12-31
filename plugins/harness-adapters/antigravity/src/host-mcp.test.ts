import * as assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HostMcpSyncResult } from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import { adapterVersion } from "./adapter-version.js";
import { AntigravityBridgeHost } from "./bridge-host.js";
import { createAntigravityAdapter } from "./index.js";
import { defaultAntigravityConfigDir, defaultAntigravityDataDir, isolatedAntigravityDataDir } from "./location.js";

// Antigravity is not detected on Windows and its host listens on a Unix socket.
test("upgrades the tool cache and clears the stale state only after an aligned sidecar hello", { skip: process.platform === "win32", timeout: 6_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ag-catalog-"));
  const dir = join(root, "runtime");
  await mkdir(dir);
  const cache = join(dir, "antigravity-secretary-mcp-tools.json");
  await writeFile(cache, JSON.stringify({ tools: [{ name: "legacy" }] }));
  const host = new AntigravityBridgeHost(dir);
  const peers: JsonRpcPeer[] = [];
  t.after(async () => {
    peers.forEach((peer) => peer.close());
    await host.close();
    await rm(root, { recursive: true, force: true });
  });
  await host.start();
  async function hello(version?: string) {
    const next = new Promise<HostMcpSyncResult>((resolve) => {
      const off = host.onHostMcpChange((result) => { off(); resolve(result); });
    });
    const socket = connect(host.bridgeSocketPath);
    const peer = new JsonRpcPeer(new LineTransport({ input: socket, output: socket, onClose: () => socket.destroy() }));
    peers.push(peer);
    await once(socket, "connect");
    peer.notify("bridge.hello", { adapterVersion: version });
    return next;
  }

  assert.equal((await hello()).reason, "BRIDGE_VERSION_MISMATCH");
  const tools = [{ name: "read_memory" }, { name: "list_setup_resources" }];
  const catalog = { providerPluginId: "hikoo.as-ai-has-written", providerVersion: "0.4.0", channels: {
    "hikoo-secretary": { tools, count: tools.length, fingerprint: "catalog-digest" },
    "hikoo-relay": { tools: [{ name: "ask_user" }], count: 1, fingerprint: "relay-digest" },
  } };
  const updated = await host.syncHostMcp(catalog);
  assert.deepEqual(updated.updatedChannels, ["hikoo-secretary", "hikoo-relay"]);
  assert.equal(updated.hostReloadRequired, true);
  const saved = JSON.parse(await readFile(cache, "utf8"));
  assert.equal(saved.providerVersion, catalog.providerVersion);
  assert.equal(saved.adapterVersion, adapterVersion);
  assert.deepEqual(saved.tools, tools);
  const relayCache = JSON.parse(await readFile(join(dir, "antigravity-relay-mcp-tools.json"), "utf8"));
  assert.deepEqual(relayCache.tools, catalog.channels["hikoo-relay"].tools);
  assert.deepEqual((await host.syncHostMcp(catalog)).updatedChannels, []);
  assert.equal((await hello(adapterVersion)).hostReloadRequired, false);
});

// Antigravity is not detected on Windows and adapter.prepare starts its Unix socket bridge.
test("isolates Antigravity setup and native discovery for a non-default Hikoo home", { skip: process.platform === "win32" }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ag-guard-"))), home = join(root, "host"), hikooHome = join(root, "hikoo");
  const previous = new Map(["HOME", "USERPROFILE", "HIKOO_HOME", "ANTIGRAVITY_CONFIG_DIR", "ANTIGRAVITY_APP_DATA_DIR"].map(key => [key, process.env[key]]));
  let adapter: ReturnType<typeof createAntigravityAdapter> | undefined;
  t.after(async () => { for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    try { await adapter?.dispose(); } finally { await rm(root, { recursive: true, force: true }); } });
  process.env.HOME = process.env.USERPROFILE = home; delete process.env.ANTIGRAVITY_CONFIG_DIR; delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  for (const value of ["", "  ", join(home, ".hikoo")]) { process.env.HIKOO_HOME = value; assert.equal(defaultAntigravityConfigDir(), join(home, ".gemini", "config")); assert.equal(defaultAntigravityDataDir(), join(home, ".gemini", "antigravity")); }
  assert.equal(isolatedAntigravityDataDir(), undefined);
  process.env.HIKOO_HOME = hikooHome; process.env.ANTIGRAVITY_CONFIG_DIR = ` ${join(root, "config")} `; process.env.ANTIGRAVITY_APP_DATA_DIR = ` ${join(root, "data")} `;
  assert.equal(defaultAntigravityConfigDir(), join(root, "config")); assert.equal(defaultAntigravityDataDir(), join(root, "data")); delete process.env.HIKOO_HOME; delete process.env.ANTIGRAVITY_CONFIG_DIR; delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  assert.equal(isolatedAntigravityDataDir(hikooHome), join(hikooHome, "antigravity-isolated", "antigravity"));
  const config = join(hikooHome, "antigravity-isolated", "config"); adapter = createAntigravityAdapter({ homeDir: hikooHome }); await adapter.prepare();
  for (const file of ["config.json", "mcp_config.json", "sidecars/hikoo-antigravity-bridge/sidecar.json"]) assert.ok(JSON.parse(await readFile(join(config, file), "utf8")));
  for (const dir of [join(home, ".gemini", "skills", "host-root"), join(home, ".gemini", "antigravity", "plugins", "host-plugin", "skills", "host-skill"), join(config, "skills", "isolated")]) { await mkdir(dir, { recursive: true }); await writeFile(join(dir, "SKILL.md"), "fixture"); }
  const { skills, plugins } = await adapter.discoverNativeAssets(); assert.deepEqual(skills.map(asset => asset.name), ["isolated"]); assert.deepEqual(plugins, []); await assert.rejects(readFile(join(home, ".gemini", "config", "config.json")), { code: "ENOENT" });
});

test("upgrading a managed MCP path without a connected sidecar needs no reload", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ag-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = new AntigravityBridgeHost(root);
  const file = join(root, "mcp_config.json");
  const legacy = { args: [join(root, "old", "mcp-bridge.js"), host.mcpSocketPath] };
  await writeFile(file, JSON.stringify({ mcpServers: { "hikoo-group-chat": legacy } }));
  await host.ensureDesktopSetup(root);
  assert.notEqual(JSON.parse(await readFile(file, "utf8")).mcpServers["hikoo-group-chat"].args[0], legacy.args[0]);
  const result = await host.syncHostMcp({ providerPluginId: "hikoo.as-ai-has-written", providerVersion: "0.4.0", channels: {} });
  assert.deepEqual([result.hostReloadRequired, result.reason, result.suggestedAction], [false, undefined, undefined]);
});

test("disconnecting an outdated sidecar broadcasts a cleared status", { skip: process.platform === "win32", timeout: 6_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ag-close-"));
  const host = new AntigravityBridgeHost(root);
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  await host.start();
  const nextChange = () => new Promise<HostMcpSyncResult>((resolve) => {
    const off = host.onHostMcpChange((result) => { off(); resolve(result); });
  });
  const socket = connect(host.bridgeSocketPath);
  await once(socket, "connect");
  const stale = nextChange();
  socket.write(JSON.stringify({ jsonrpc: "2.0", method: "bridge.hello", params: { adapterVersion: "0.0.1" } }) + "\n");
  assert.equal((await stale).hostReloadRequired, true);
  const cleared = nextChange();
  socket.end();
  assert.equal((await cleared).hostReloadRequired, false);
});
