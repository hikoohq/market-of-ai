import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessInstallation } from "@hikoo-core/ai-law-contracts";
import { ANTIGRAVITY_CLI_TARGET_ID, createAntigravityCliAdapter } from "./index.js";

test("antigravity-cli supports isolated terminal acp --login flow, detects isolated credentials, and logs out cleanly (without launching real agy)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-auth-test-"));
  const fakeHome = join(root, "home");
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previousHome = process.env[homeKey];
  process.env[homeKey] = fakeHome;
  t.after(async () => {
    if (previousHome === undefined) delete process.env[homeKey];
    else process.env[homeKey] = previousHome;
    await rm(root, { recursive: true, force: true });
  });

  const adapter = createAntigravityCliAdapter();
  assert.equal(adapter.capabilities.identityLogin, true);
  assert.equal(adapter.capabilities.quotaMode, "manual-online");
  const installation: HarnessInstallation = {
    targetId: ANTIGRAVITY_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: join(root, "fake-agy"),
    version: "1.5.25",
    available: true,
  };

  // Native profile remains honest unknown; isolated account profile reports exact logged-out/logged-in.
  assert.deepEqual(await adapter.loginStatus({}), { state: "unknown" });

  // Native-login project group member passes harnessDir without isolatedConfig/identityProfileDir:
  // must keep native HOME (inheriting host agy auth) and isolate only TMPDIR.
  const memberDir = join(root, "member-native");
  await mkdir(memberDir, { recursive: true });
  const memberLoc = await adapter.resolveLocation({ installation, harnessDir: memberDir });
  assert.equal(memberLoc.environment.dataDir, undefined);
  assert.equal(memberLoc.environment.tempDir, join(memberDir, "tmp"));
  assert.equal(memberLoc.environment.env?.TMPDIR, join(memberDir, "tmp"));
  assert.notEqual(memberLoc.environment.env?.HOME, memberDir);
  assert.deepEqual(await adapter.loginStatus({ installation, environment: memberLoc.environment }), { state: "unknown" });

  // Clean profile (isolatedConfig: true) isolates HOME and reports logged-out until credentials exist.
  const cleanDir = join(root, "clean-isolated");
  await mkdir(cleanDir, { recursive: true });
  const cleanLoc = await adapter.resolveLocation({ installation, harnessDir: cleanDir, isolatedConfig: true });
  assert.equal(cleanLoc.environment.homeDir, cleanDir);
  assert.equal(cleanLoc.environment.dataDir, cleanDir);
  assert.equal(cleanLoc.environment.env?.HOME, cleanDir);
  assert.deepEqual(await adapter.loginStatus({ installation, environment: cleanLoc.environment }), { state: "logged-out" });

  const nativeProfile = join(fakeHome, ".gemini", "existing-profile");
  await mkdir(nativeProfile, { recursive: true });
  const native = await adapter.resolveLocation({ installation, identityProfileDir: nativeProfile });
  await assert.rejects(adapter.authStart({ installation, environment: native.environment }), {
    code: "FAILED_PRECONDITION", details: { code: "ISOLATED_PROFILE_INVALID" },
  });

  const accountDir = join(fakeHome, "Library", "Application Support", "Hikoo", "private", "fixture", "harness-accounts", "antigravity-cli", "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  const started = await adapter.authStart({ installation, environment: loc.environment });
  assert.equal(started.kind, "terminal");
  assert.deepEqual(started.terminalArgs, ["acp", "--login"]);

  // Simulate agy acp --login saving isolated token storage.
  await mkdir(join(accountDir, ".gemini", "antigravity-cli"), { recursive: true });
  await writeFile(join(accountDir, ".gemini", "antigravity-cli", "session.json"), "{}");
  await writeFile(join(accountDir, ".gemini", "antigravity-cli", "token_usage.json"), '{"usage":0}');
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
  await writeFile(join(accountDir, ".gemini", "antigravity-cli", "auth_token.json"), '{"token":"ok"}', { mode: 0o600 });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-in" });

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});

test("W5-28 AGY logout preserves transcripts and configuration and removes only login files", async t => {
  const { lstat, readFile, symlink } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "agy-logout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = createAntigravityCliAdapter(), environment = { homeDir: root };
  const dir = join(root, ".gemini"), cli = join(dir, "antigravity-cli");
  const logs = join(cli, "brain", "session", ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  await mkdir(join(dir, "config", "mcp"), { recursive: true });
  const preserved = [join(logs, "transcript_full.jsonl"), join(dir, "config", "mcp_config.json"),
    join(cli, "brain", "session", "auth-plan.md"), join(dir, "config", "mcp", "check_token.json"), join(cli, "token_usage.json")];
  for (const file of preserved) await writeFile(file, file + "\n");
  const credentials = [join(dir, "oauth_creds.json"), join(dir, "google_accounts.json"), join(cli, "auth_token.json")];
  for (const file of credentials) await writeFile(file, "{}");
  assert.equal((await adapter.loginStatus({ environment })).state, "logged-in");
  for (let i = 0; i < 2; i++) assert.deepEqual(await adapter.authLogout({ environment }), { loggedOut: true });
  for (const file of credentials) await assert.rejects(lstat(file), { code: "ENOENT" });
  for (const file of preserved) assert.equal(await readFile(file, "utf8"), file + "\n");
  assert.equal((await adapter.loginStatus({ environment })).state, "logged-out");
  if (process.platform !== "win32") {
    await symlink(preserved[0], credentials[2]);
    await adapter.authLogout({ environment });
    await assert.rejects(lstat(credentials[2]), { code: "ENOENT" });
    assert.equal(await readFile(preserved[0], "utf8"), preserved[0] + "\n");
  }
  const key = process.platform === "win32" ? "USERPROFILE" : "HOME", prev = process.env[key];
  process.env[key] = root;
  t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
  await assert.rejects(adapter.authLogout({ environment: {} }), { code: "FAILED_PRECONDITION" });
});

test("W5-28 AGY refuses a linked credential parent without touching the linked profile", { skip: process.platform === "win32" }, async t => {
  const { readFile, symlink } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "agy-linked-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDir = join(root, "managed"), other = join(root, "other");
  await mkdir(join(homeDir, ".gemini"), { recursive: true });
  await mkdir(other);
  await writeFile(join(other, "auth_token.json"), "keep");
  await symlink(other, join(homeDir, ".gemini", "antigravity-cli"));
  const adapter = createAntigravityCliAdapter();
  await assert.rejects(adapter.authLogout({ environment: { homeDir } }),
    { code: "FAILED_PRECONDITION", details: { code: "ISOLATED_PROFILE_INVALID" } });
  assert.equal(await readFile(join(other, "auth_token.json"), "utf8"), "keep");
});
