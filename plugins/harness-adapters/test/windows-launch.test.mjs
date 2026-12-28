import assert from "node:assert/strict";
import { ChildProcess, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createAmpCliAdapter } from "../amp-cli/dist/index.js";
import { createPiCliAdapter } from "../pi-cli/dist/index.js";
import { buildOpenCodeMcpConfig } from "../opencode/dist/mcp-config.js";

test("Pi, Amp and OpenCode MCP forward multiline arguments through a Windows Node shim", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "工具 npm-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = join(cwd, "tool.cmd"), prompt = '第一行\r\n第二行 "quoted" %PATH% & |';
  await writeFile(entryPath, '@node "%~dp0\\tool.cjs" %*\r\n');
  await writeFile(join(cwd, "tool.cjs"), `
    const args = process.argv.slice(2);
    if (args[0] === "--mode") {
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id, type } = JSON.parse(line);
        console.log(JSON.stringify({ id, type: "response", command: type, success: true, data: { sessionId: args.at(-1) } }));
      });
    } else if (args[0] === "--execute") console.log(JSON.stringify({ type: "result", result: args[1] }));
    else {
      console.log(JSON.stringify([args, process.env.OWN, process.env.OPENCODE_CONFIG_CONTENT]));
      process.exitCode = 7;
    }`);
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  const env = { PATH: dirname(process.execPath) };
  const options = { entryPath, cwd, action: "new", environment: { homeDir: cwd, configDir: cwd, tempDir: cwd, env } };
  const pi = await createPiCliAdapter().openSession({ ...options, systemPrompt: prompt });
  try { assert.equal(pi.nativeSessionId, prompt); } finally { await pi.close(); }
  const amp = await createAmpCliAdapter().openSession(options);
  try {
    const launches = t.mock.method(ChildProcess.prototype, "spawn");
    const pending = amp.send(prompt);
    await amp.interrupt();
    assert.equal((await pending).complete, false);
    assert.equal(launches.mock.callCount(), 0);
    assert.equal((await amp.send(prompt)).text, prompt);
    assert.equal(launches.mock.callCount(), 1);
  } finally { await amp.close(); }

  const { local } = buildOpenCodeMcpConfig({ cwd, mcpServers: [
    { name: "local", transport: "stdio", command: entryPath, args: ["-y", prompt], env: { OWN: "allowed" } },
  ] });
  const [node, ...command] = local.command;
  const result = spawnSync(node, ["--input-type=module", "-e", `
    import { pathToFileURL } from "node:url";
    Object.defineProperty(process, "platform", { value: "win32" });
    await import(pathToFileURL(process.argv[1]));
  `, "--", ...command], {
    encoding: "utf8", cwd, env: { ...process.env, ...env, ...local.environment, OPENCODE_CONFIG_CONTENT: "private" },
  });
  assert.equal(result.status, 7, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [["-y", prompt], "allowed", null]);
});
