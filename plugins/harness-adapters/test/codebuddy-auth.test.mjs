import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCodebuddyAdapter } from "../codebuddy/dist/index.js";
import { createCodebuddyAdapter as createCodebuddyCnAdapter } from "../codebuddy-cn/dist/index.js";

const cases = [
  { createAdapter: createCodebuddyAdapter, targetId: "codebuddy-cli", displayName: "CodeBuddy Code", internal: false,
    methodId: "external", url: "https://www.codebuddy.ai/login?state=global", token: "cb-global-tok" },
  { createAdapter: createCodebuddyCnAdapter, targetId: "codebuddy-cn-cli", displayName: "CodeBuddy Code CN", internal: true,
    methodId: "internal", url: "https://www.codebuddy.cn/login?state=cn", token: "cb-cn-tok" },
];

for (const profile of cases) {
  test(profile.targetId + " isolated ACP auth applies the regional environment, hardens credentials and logs out", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "codebuddy-auth-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const previousRegion = process.env.CODEBUDDY_INTERNET_ENVIRONMENT;
    delete process.env.CODEBUDDY_INTERNET_ENVIRONMENT;
    t.after(() => {
      if (previousRegion !== undefined) process.env.CODEBUDDY_INTERNET_ENVIRONMENT = previousRegion;
    });

    const browserLog = join(root, "browser.txt");
    const fakeBrowser = join(root, "fake-browser");
    await writeFile(
      fakeBrowser,
      `#!/usr/bin/env node
  require("node:fs").writeFileSync(${JSON.stringify(browserLog)}, process.argv[2] || "");
  `,
      { mode: 0o755 },
    );
    await chmod(fakeBrowser, 0o755);

    const fakeCli = join(root, "fake-codebuddy");
    await writeFile(
      fakeCli,
      `#!/usr/bin/env node
  const fs = require("node:fs");
  const rl = require("node:readline");
  const authFile = process.env.CODEBUDDY_AUTH_FILE_PATH;
  if ((process.env.CODEBUDDY_INTERNET_ENVIRONMENT === "internal") !== ${profile.internal}) process.exit(3);
  rl.createInterface({ input: process.stdin }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: ${JSON.stringify(profile.methodId)} }] } }) + "\\n");
    } else if (msg.method === "authenticate") {
      if (msg.params?.methodId !== ${JSON.stringify(profile.methodId)}) process.exit(2);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_codebuddy.ai/authUrl", params: { authUrl: ${JSON.stringify(profile.url)} } }) + "\\n");
      setTimeout(() => {
        fs.writeFileSync(authFile, JSON.stringify({ token: ${JSON.stringify(profile.token)} }), { mode: 0o644 });
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
      }, 80);
    }
  });
  `,
      { mode: 0o755 },
    );
    await chmod(fakeCli, 0o755);

    const adapter = profile.createAdapter();
    assert.equal(adapter.targetId, profile.targetId);
    assert.equal(adapter.displayName, profile.displayName);
    assert.equal(adapter.capabilities.identityLogin, true);
    const installation = {
      targetId: profile.targetId,
      displayName: adapter.displayName,
      kind: "cli",
      entryPath: fakeCli,
      version: "2.189.0",
      available: true,
    };

    const accountDir = join(root, "account-a");
    await mkdir(accountDir, { recursive: true });
    const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
    assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

    const events = [];
    const off = adapter.onAuthEvent((ev) => events.push(ev));
    t.after(off);

    const started = await adapter.authStart({ installation, environment: loc.environment, browserLauncherPath: fakeBrowser });
    assert.equal(started.kind, "browser");
    assert.equal(started.authUrl, profile.url);
    assert.equal(await readFile(browserLog, "utf8"), started.authUrl);

    await new Promise((r) => setTimeout(r, 250));
    assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
    assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-in" });
    if (process.platform !== "win32") {
      assert.equal((await stat(join(accountDir, "auth.info"))).mode & 0o777, 0o600);
    }

    await adapter.authLogout({ installation, environment: loc.environment });
    assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
  });
}
