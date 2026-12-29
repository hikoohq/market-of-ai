import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { classifyQuotaState, projectQuotaForBuckets, resolveHarnessAccountPool, type HarnessQuotaUpdate, type HarnessReadQuotaOptions,
  type HarnessSessionOptions } from "@hikoo-core/ai-law-contracts";
import { CodexAdapter } from "./index.js";
import { parseCodexRateLimits, readCodexOfflineQuota } from "./quota.js";
import { appServer, temporary } from "./test/fixture.js";

const rateLimits = { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_900_000_000 },
  credits: { hasCredits: true, unlimited: false, balance: "0" } };

test("Codex parses native windows without treating zero optional credits as a subscription limit", () => {
  const camel = parseCodexRateLimits({ rateLimits });
  const snake = parseCodexRateLimits({ rate_limits: { primary: { used_percent: 40, resets_at: 1_900_000_000_000 },
    secondary: { used_percent: 90, window_minutes: 10080 }, credits: { has_credits: true, balance: "4" } } });
  assert.deepEqual([camel?.state, camel?.remaining, camel?.windows?.[0].label], ["ok", undefined, "5h"]);
  assert.deepEqual([snake?.state, snake?.remaining, snake?.windows?.[1].label], ["low", 4, "7d"]);
  assert.equal(camel?.resetsAt, "2030-03-17T17:46:40.000Z");
  assert.equal(parseCodexRateLimits({ credits: rateLimits.credits })?.state, "exhausted");
  const foreign = { ...rateLimits, limitId: "codex_other" };
  assert.equal(parseCodexRateLimits({ rateLimits: foreign }), null);
});

test("Codex Spark windows keep their own resets without blocking regular models", () => {
  const resets = ["2030-01-01T05:00:00.000Z", "2030-01-06T00:00:00.000Z", "2030-01-01T03:00:00.000Z", "2030-01-05T00:00:00.000Z"];
  const codex = { primary: { usedPercent: 30, resetsAt: resets[0] }, secondary: { usedPercent: 40, resetsAt: resets[1] } };
  const spark = { primary: { used_percent: 100, resets_at: resets[2] }, secondary: { used_percent: 65, resets_at: resets[3] } };
  const report = parseCodexRateLimits({ rate_limits_by_limit_id: { codex, codex_bengalfox: spark, codex_other: codex } });
  assert.ok(report);
  const snapshot = { ...report, scope: "account" as const, scopeId: "fixture" };
  assert.deepEqual(snapshot.windows?.map(({ key, bucket, resetsAt }) => [key, bucket, resetsAt]), [
    ["5h", undefined, resets[0]], ["7d", undefined, resets[1]], ["spark-5h", "spark", resets[2]], ["spark-7d", "spark", resets[3]],
  ]);
  const adapter = new CodexAdapter();
  const regular = projectQuotaForBuckets(snapshot, adapter.resolveModelQuotaBuckets("openai/gpt-5.4"));
  const sparkModel = projectQuotaForBuckets(snapshot, adapter.resolveModelQuotaBuckets("gpt-5.3-codex-spark"));
  assert.deepEqual([regular.state, regular.resetsAt, regular.windows?.map(window => window.resetsAt)], ["ok", resets[1], resets.slice(0, 2)]);
  assert.deepEqual([sparkModel.state, sparkModel.resetsAt], ["exhausted", resets[2]]);
  const direct = parseCodexRateLimits({ rateLimits: { ...spark, limitName: "Codex Spark" } });
  assert.deepEqual(direct?.windows, report.windows?.slice(2));
  assert.deepEqual([report.updatedWindowBucket, direct?.updatedWindowBucket,
    parseCodexRateLimits({ rateLimits: codex })?.updatedWindowBucket], [undefined, "spark", null]);
});

test("a provider block on Spark survives projection and takes priority over paid credits", () => {
  const report = parseCodexRateLimits({ rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 15 }, credits: { hasCredits: true, balance: 12 } },
    codex_bengalfox: { primary: { usedPercent: 42 }, rateLimitReachedType: "usage_limit_reached" },
  } });
  assert.ok(report);
  const snapshot = { ...report, scope: "account" as const, scopeId: "fixture" };
  assert.deepEqual([report.state, report.paidCreditsFallback, report.windows?.[1].usedPercent], ["exhausted", undefined, 42]);
  assert.equal(projectQuotaForBuckets(snapshot, ["spark"]).state, "exhausted");
  assert.equal(projectQuotaForBuckets(snapshot, ["codex"]).state, "ok");
});

test("Codex downgrades 100% subscription windows to low when paid credits cover usage unless hard-blocked", () => {
  const full5h = { primary: { used_percent: 100, window_minutes: 300 }, secondary: { used_percent: 45, window_minutes: 10080 } };
  const msg = "订阅窗口已满，当前消耗付费积分";
  assert.equal(classifyQuotaState({ windows: [{ key: "5h", usedPercent: 100 }], remaining: 12.5 }), "exhausted");
  const cases: Array<[unknown, "harness-event" | "runtime-error", unknown[]]> = [
    [{ rate_limits: { ...full5h, credits: { has_credits: true, balance: "12.5" } } }, "harness-event", ["low", 12.5, "credits", msg]],
    [{ rateLimits: { primary: { usedPercent: 30 }, secondary: { usedPercent: 100 }, credits: { hasCredits: true, balance: 8 } } }, "harness-event", ["low", 8, "credits", msg]],
    [{ rate_limits: { ...full5h, credits: { unlimited: true }, rate_limit_reached_type: "none" } }, "harness-event", ["low", undefined, undefined, msg]],
    ...([{ has_credits: true, balance: "0" }, { has_credits: false, balance: "12.5" }, undefined] as const).map(
      (credits): [unknown, "harness-event", unknown[]] => [{ rate_limits: { ...full5h, ...(credits && { credits }) } }, "harness-event", ["exhausted", undefined, undefined, undefined]],
    ),
    [{ rate_limits: { ...full5h, credits: { has_credits: true, balance: "12.5" }, rate_limit_reached_type: "usage_limit_reached" } }, "harness-event", ["exhausted", 12.5, "credits", undefined]],
    [{ rateLimits: { ...full5h, credits: { unlimited: true }, rateLimitReachedType: "workspace_owner_credits_exhausted" } }, "harness-event", ["exhausted", undefined, undefined, undefined]],
    [{ rate_limits: { ...full5h, credits: { has_credits: true, balance: "12.5" } } }, "runtime-error", ["exhausted", 12.5, "credits", undefined]],
    [{ rate_limits: { primary: { used_percent: 40 }, credits: { has_credits: true, balance: "12.5" } } }, "harness-event", ["ok", 12.5, "credits", undefined]],
  ];
  for (const [raw, src, want] of cases) {
    const r = parseCodexRateLimits(raw, undefined, src);
    assert.deepEqual([r?.state, r?.remaining, r?.unit, r?.message], want);
    assert.equal(r?.paidCreditsFallback, want[3] === msg ? true : undefined);
  }
});

test("Codex account/rateLimits/read allows paid credits only for a full standard window without a hard block", () => {
  const checkedAt = "2026-12-28T04:55:00.000Z";
  const row = { limitId: "codex", planType: "plus", spendControlReached: false, rateLimitReachedType: "rate_limit_reached",
    primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1798434195 },
    secondary: { usedPercent: 16, windowDurationMins: 10080, resetsAt: 1799020995 },
    credits: { hasCredits: true, unlimited: false, balance: "15968.6540902500" } };
  const raw = { ordinaryUsageAllowed: false, rateLimits: row };
  const report = parseCodexRateLimits(raw, checkedAt, "adapter-query");
  assert.ok(report);
  const pool = resolveHarnessAccountPool("codex", [{ id: "plus", targetId: "codex", label: "Plus", createdAt: checkedAt,
    updatedAt: checkedAt, quota: { ...report, scope: "account", scopeId: "plus" } }], Date.parse(checkedAt));
  assert.deepEqual([report.state, report.paidCreditsFallback, report.windows?.[0].status, pool.candidates[0].tier, pool.selectedAccountId],
    ["low", true, undefined, "paid-credits", "plus"]);
  assert.equal(report.message, "订阅窗口已满，当前消耗付费积分");

  const sparkBlock = { ...raw, rateLimitsByLimitId: { codex_bengalfox: { primary: row.primary, rateLimitReachedType: row.rateLimitReachedType } } };
  for (const [input, source] of [
    [{ rateLimits: { ...row, credits: { ...row.credits, hasCredits: false } } }],
    [{ rateLimits: { ...row, credits: { ...row.credits, balance: "0" } } }],
    [{ rateLimits: { ...row, spendControlReached: true } }],
    [{ spend_control_reached: true, rateLimits: { ...row, rateLimitReachedType: null } }],
    [{ rateLimitReachedType: "workspace_owner_credits_depleted", rateLimits: { ...row } }],
    [{ rateLimits: { ...row, primary: { usedPercent: 99 } }, rateLimitsByLimitId: { codex_bengalfox: { primary: row.primary } } }],
    [raw, "runtime-error"], [sparkBlock],
  ] as const) {
    const blocked = parseCodexRateLimits(input, checkedAt, source ?? "adapter-query");
    assert.ok(blocked);
    assert.deepEqual([blocked.state, blocked.paidCreditsFallback, blocked.windows?.find(w => w.status === "exhausted")?.key],
      ["exhausted", undefined, input === sparkBlock ? "spark-5h" : "5h"]);
    if (input === sparkBlock) {
      const snapshot = { ...blocked, scope: "account" as const, scopeId: "plus" };
      assert.deepEqual(["spark", "codex"].map(bucket => projectQuotaForBuckets(snapshot, [bucket]).state), ["exhausted", "low"]);
    }
  }
});

test("Codex tail reads only matching ordinary rollouts and skips oversized token counts", async t => {
  const dir = await temporary(t), day = join(dir, "sessions", "2030", "03", "17");
  await mkdir(day, { recursive: true });
  const token = (used_percent: number, padding = "") => JSON.stringify({ timestamp: "2026-01-01T00:00:00Z",
    payload: { type: "token_count", rate_limits: { primary: { used_percent } }, padding } });
  const file = join(day, "rollout-test-native.jsonl");
  await writeFile(file, [token(40), token(100, "x".repeat(70 * 1024)), ""].join("\n"));
  await symlink(file, join(day, "rollout-test-link.jsonl"));
  const quota = await readCodexOfflineQuota({ extraDirs: [dir, dir], nativeSessionId: "native" });
  assert.deepEqual([quota?.windows?.[0].usedPercent, quota?.source, quota?.checkedAt], [40, "harness-event", "2026-01-01T00:00:00.000Z"]);
  assert.equal(await readCodexOfflineQuota({ extraDirs: [dir], nativeSessionId: "link" }), null);
  const oldDay = join(dir, "sessions", "2025");
  await mkdir(oldDay);
  await writeFile(join(oldDay, "rollout-restored.jsonl"), token(72));
  const staleFiles = [file, ...Array.from({ length: 5 }, (_, index) => join(day, `rollout-stale-${index}.jsonl`))];
  for (const path of staleFiles) {
    await writeFile(path, token(33));
    await utimes(path, 0, 0);
  }
  assert.equal((await readCodexOfflineQuota({ extraDirs: [dir] }))?.windows?.[0].usedPercent, 72);
});

type QuotaServerEvent = { pid: number; cwd: string; args: string[]; codexHome?: string; sqliteHome?: string }
  | { method: string; params: unknown };

const quotaAuth = JSON.stringify({ account_id: "quota-fixture-account" });

test("Codex subscription exposes only known plan and expiry from the current profile", async t => {
  const root = await temporary(t), configDir = join(root, "harness-accounts", "codex-cli", "work");
  await mkdir(configDir, { recursive: true });
  const claim = { chatgpt_plan_type: "pro_lite", chatgpt_subscription_active_until: "2027-02-01T08:00:00+08:00" };
  const payload = Buffer.from(JSON.stringify({ email: "hidden@example.invalid", "https://api.openai.com/auth": claim })).toString("base64url");
  const save = (dir: string, id_token: string) =>
    writeFile(join(dir, "auth.json"), JSON.stringify({ tokens: { account_id: "private-id", id_token } }));
  await save(configDir, `e30.${payload}.sig`);
  const quota = await readCodexOfflineQuota({ environment: { configDir } });
  assert.deepEqual([quota?.planLabel, quota?.subscriptionExpiresAt], ["Pro Lite", "2027-02-01T00:00:00.000Z"]);
  assert.doesNotMatch(JSON.stringify(quota), new RegExp(`private-id|hidden@|id_token|${payload}`));
  const adapter = new CodexAdapter(), check = { environment: { configDir }, expectedSubscriptionExpiresAt: quota?.subscriptionExpiresAt };
  assert.equal(await adapter.readAccountFingerprint(check), quota?.accountFingerprint);
  await save(configDir, "broken.jwt.value");
  assert.equal(await adapter.readAccountFingerprint(check), null);
  assert.equal(await adapter.readAccountFingerprint({ environment: { configDir } }), quota?.accountFingerprint);
  await save(root, "broken.jwt.value");
  const { entryPath } = await quotaServer(root);
  const native = await readCodexOfflineQuota({ environment: { env: { CODEX_HOME: root } }, manual: true, entryPath });
  assert.deepEqual([native?.windows?.[0].usedPercent, native?.subscriptionExpiresAt], [40, undefined]);
});

async function quotaServer(root: string, onRead = `reply(request, ${JSON.stringify({ rateLimits })});`) {
  const log = join(root, "quota-server.jsonl");
  await writeFile(log, "");
  const entryPath = await appServer(root, `
const record = (event) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + "\\n");
record({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2),
  codexHome: process.env.CODEX_HOME, sqliteHome: process.env.CODEX_SQLITE_HOME });
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  record({ method: request.method, params: request.params });
  if (request.method === "initialize") return reply(request);
  if (request.method === "account/rateLimits/read") { ${onRead} }
});`);
  const events = async (): Promise<QuotaServerEvent[]> =>
    (await readFile(log, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { entryPath, events };
}

test("Codex rechecks expiry after reading limits and shares cooldown with the live session", async t => {
  const root = await temporary(t), auth = join(root, "auth.json"), attempts = join(root, "attempts");
  const token = (expires?: string) => {
    const claim = { "https://api.openai.com/auth": { chatgpt_subscription_active_until: expires } };
    return JSON.stringify({ tokens: { account_id: "renewal-test", id_token: "e30." + Buffer.from(JSON.stringify(claim)).toString("base64url") + ".sig" } });
  };
  const old = new Date(Date.now() - 1000).toISOString(), renewed = new Date(Date.now() + 30 * 86400000).toISOString();
  await writeFile(auth, token(old));
  const entryPath = await appServer(root, `
read(msg => {
  if (msg.method === "thread/start") reply(msg, { thread: { id: "native" } });
  if (msg.method === "account/rateLimits/read") reply(msg, ${JSON.stringify({ rateLimits })});
  if (msg.method !== "account/read" || msg.params.refreshToken !== true) return;
  const attempts = ${JSON.stringify(attempts)};
  fs.appendFileSync(attempts, "x");
  const attempt = fs.statSync(attempts).size;
  if (attempt === 1) return send({ id: msg.id, error: { code: -32000, message: "offline" } });
  fs.writeFileSync(${JSON.stringify(auth)}, attempt === 2 ? ${JSON.stringify(token(renewed))} : ${JSON.stringify(token())});
  reply(msg);
});`);
  const options = { entryPath, environment: { configDir: root } };
  const quota = await readCodexOfflineQuota({ ...options, allowOnline: true });
  assert.deepEqual([quota?.windows?.[0].usedPercent, quota?.subscriptionExpiresAt], [40, old]);
  const session = await new CodexAdapter().openSession({ ...options, cwd: root, action: "new" });
  t.after(() => session.close());
  assert.equal((await session.readQuota?.())?.subscriptionExpiresAt, old);
  assert.equal(await readFile(attempts, "utf8"), "x");
  assert.equal((await session.readQuota?.({ manual: true }))?.subscriptionExpiresAt, renewed);

  await writeFile(auth, token(old));
  const standalone = await readCodexOfflineQuota({ ...options, manual: true });
  await writeFile(auth, token(old));
  const active = await session.readQuota?.({ manual: true });
  assert.deepEqual([standalone, active].map(q => [q?.windows?.[0].usedPercent, q?.subscriptionExpiresAt]), [[40, undefined], [40, undefined]]);
});

test("Codex manual quota refresh queries account limits with no native session", async t => {
  const root = await temporary(t);
  const { entryPath, events } = await quotaServer(root);
  await writeFile(join(root, "auth.json"), quotaAuth);
  const environment = { configDir: root };
  const adapter = new CodexAdapter();
  const fingerprint = await adapter.readAccountFingerprint({ environment });
  assert.ok(fingerprint);

  const quota = await adapter.readQuotaOffline({ manual: true, entryPath, environment });
  assert.equal(quota?.source, "adapter-query");
  assert.equal(quota?.accountFingerprint, fingerprint);
  assert.equal(quota?.windows?.[0].usedPercent, 40);
  const requests = (await events()).filter(event => "method" in event);
  assert.deepEqual(requests.map(event => event.method), ["initialize", "initialized", "account/rateLimits/read"]);
  assert.deepEqual(requests[2].params, {});
});

test("Codex manual quota refresh prefers online app-server over a local rollout", async t => {
  const root = await temporary(t);
  const { entryPath, events } = await quotaServer(root);
  const environment = { configDir: root };
  const auth = join(root, "auth.json");
  await writeFile(auth, quotaAuth);
  await utimes(auth, 0, 0);
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const rolloutPath = join(sessions, "rollout-fixture.jsonl");
  await writeFile(rolloutPath, JSON.stringify({
    payload: { type: "token_count", rate_limits: { primary: { used_percent: 63 } } },
  }));
  const staleAt = new Date("2026-01-01T00:00:00.000Z");
  await utimes(rolloutPath, staleAt, staleAt);

  const quota = await readCodexOfflineQuota({ manual: true, entryPath, environment });
  assert.equal(quota?.source, "adapter-query");
  assert.equal(quota?.windows?.[0].usedPercent, 40);
  assert.equal(quota?.stale, undefined);
  assert.ok(quota?.checkedAt && quota.checkedAt !== staleAt.toISOString());
  assert.ok(Date.parse(quota.checkedAt) > staleAt.getTime());
  const requests = (await events()).filter(event => "method" in event);
  assert.deepEqual(requests.map(event => event.method), ["initialize", "initialized", "account/rateLimits/read"]);
});

test("Codex automatic online quota queries the isolated account and rejects a changed login", async t => {
  const root = await temporary(t);
  const configDir = join(root, ".hikoo-private", "harness-accounts", "codex", "work");
  await mkdir(configDir, { recursive: true });
  const auth = join(configDir, "auth.json");
  await writeFile(auth, quotaAuth);
  const { entryPath, events } = await quotaServer(root, `
if (fs.existsSync(${JSON.stringify(join(root, "switch-account"))}))
  fs.writeFileSync(${JSON.stringify(auth)}, JSON.stringify({ account_id: "other-quota-fixture" }));
reply(request, ${JSON.stringify({ rateLimits })});`);
  const adapter = new CodexAdapter();
  const environment = { configDir };
  const fingerprint = await adapter.readAccountFingerprint({ environment });
  assert.ok(fingerprint);
  const options = { manual: false, allowOnline: true, entryPath, environment, expectedFingerprint: fingerprint };
  assert.equal(await adapter.readQuotaOffline({ ...options, nativeSessionId: "fixture-session" }), null);
  assert.deepEqual(await events(), []);
  const observed = await adapter.readQuotaOffline(options);
  assert.deepEqual([observed?.source, observed?.windows?.[0].usedPercent, observed?.accountFingerprint], ["adapter-query", 40, fingerprint]);
  assert.deepEqual((await events()).filter(event => "pid" in event).map(event => event.codexHome), [configDir]);
  await writeFile(join(root, "switch-account"), "");
  assert.equal(await adapter.readQuotaOffline(options), null);
  assert.equal((await events()).filter(event => "method" in event && event.method === "account/rateLimits/read").length, 2);
});

test("Codex automatic online failure leaves the fresh rollout available to passive reads", async t => {
  const root = await temporary(t);
  const { entryPath, events } = await quotaServer(root,
    'send({ id: request.id, error: { code: -32000, message: "Upstream temporarily unavailable", data: { status: 503 } } });');
  const auth = join(root, "auth.json");
  await writeFile(auth, quotaAuth);
  await utimes(auth, 0, 0);
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const resetsAt = Math.floor(Date.now() / 1000) + 10_800;
  const rollout = join(sessions, "rollout-fixture.jsonl");
  await writeFile(rollout, JSON.stringify({
    payload: { type: "token_count", rate_limits: { primary: { used_percent: 63, resets_at: resetsAt } } },
  }));
  const passive = { manual: false, entryPath, environment: { configDir: root } };
  const before = await readCodexOfflineQuota(passive);
  assert.equal(before?.windows?.[0].usedPercent, 63);
  assert.ok(Date.parse(before?.resetsAt ?? "") > Date.now());
  assert.deepEqual(await events(), []);
  assert.equal(await readCodexOfflineQuota({ ...passive, allowOnline: true }), null);
  assert.deepEqual(await readCodexOfflineQuota(passive), before);
  assert.equal((await events()).filter(event => "method" in event && event.method === "account/rateLimits/read").length, 1);
});

test("B-4 Codex automatic quota preserves auth and rate limit rejections", async t => {
  for (const [status, state, source, errorKind] of [
    [401, "unknown", "adapter-query", "auth"],
    [429, "exhausted", "runtime-error", undefined],
  ] as const) {
    await t.test(`HTTP ${status}`, async t => {
      const root = await temporary(t);
      await writeFile(join(root, "auth.json"), quotaAuth);
      const environment = { configDir: root };
      const expectedFingerprint = await new CodexAdapter().readAccountFingerprint({ environment });
      assert.ok(expectedFingerprint);
      const { entryPath, events } = await quotaServer(root, `
send({ id: request.id, error: { code: -32000, message: "Quota request rejected", data: { status: ${status} } } });`);
      const quota = await readCodexOfflineQuota({ manual: false, allowOnline: true, entryPath, environment, expectedFingerprint });
      assert.deepEqual((await events()).flatMap(event => "method" in event ? [event.method] : []),
        ["initialize", "initialized", "account/rateLimits/read"]);
      t.diagnostic(`HTTP ${status} automatic observation: ${quota?.errorKind ?? quota?.state ?? "null"}`);
      assert.deepEqual([quota?.state, quota?.source, quota?.errorKind, quota?.accountFingerprint],
        [state, source, errorKind, expectedFingerprint]);
    });
  }
});

test("Codex manual quota refresh falls back to stale local rollout when online query fails without forging checkedAt", async t => {
  const root = await temporary(t);
  const { entryPath, events } = await quotaServer(root, `
send({ id: request.id, error: { code: -32000, message: "Upstream temporarily unavailable", data: { status: 503 } } });`);
  const environment = { configDir: root };
  const auth = join(root, "auth.json");
  await writeFile(auth, quotaAuth);
  await utimes(auth, 0, 0);
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const rolloutPath = join(sessions, "rollout-fixture.jsonl");
  await writeFile(rolloutPath, JSON.stringify({
    payload: { type: "token_count", rate_limits: { primary: { used_percent: 63 } } },
  }));
  const staleAt = new Date("2026-01-01T00:00:00.000Z");
  await utimes(rolloutPath, staleAt, staleAt);

  const quota = await readCodexOfflineQuota({ manual: true, entryPath, environment });
  assert.equal(quota?.source, "harness-event");
  assert.equal(quota?.windows?.[0].usedPercent, 63);
  assert.equal(quota?.stale, true);
  assert.equal(quota?.errorKind, "transient");
  assert.equal(quota?.checkedAt, staleAt.toISOString());
  const requests = (await events()).filter(event => "method" in event);
  assert.deepEqual(requests.map(event => event.method), ["initialize", "initialized", "account/rateLimits/read"]);
});

test("Codex manual quota refresh marks offline rollout stale when online preconditions are unmet", async t => {
  const root = await temporary(t);
  const { entryPath, events } = await quotaServer(root);
  const nonExecutable = join(root, "plain-file");
  await writeFile(nonExecutable, "", { mode: 0o644 });
  const auth = join(root, "auth.json");
  await writeFile(auth, quotaAuth);
  await utimes(auth, 0, 0);
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const rolloutPath = join(sessions, "rollout-fixture.jsonl");
  await writeFile(rolloutPath, JSON.stringify({
    payload: { type: "token_count", rate_limits: { primary: { used_percent: 63 } } },
  }));
  const staleAt = new Date("2026-01-01T00:00:00.000Z");
  await utimes(rolloutPath, staleAt, staleAt);

  const cases: Array<[string, HarnessReadQuotaOptions]> = [
    ["non-executable entry", { manual: true, entryPath: nonExecutable, environment: { configDir: root } }],
    ["missing entry", { manual: true, entryPath: undefined, environment: { configDir: root } }],
    ["extra directories without environment", { manual: true, entryPath, extraDirs: [root] }],
  ];
  for (const [label, opts] of cases) {
    const quota = await readCodexOfflineQuota(opts);
    assert.equal(quota?.source, "harness-event", label);
    assert.equal(quota?.windows?.[0].usedPercent, 63, label);
    assert.equal(quota?.stale, true, label);
    assert.equal(quota?.errorKind, "transient", label);
    assert.equal(quota?.checkedAt, staleAt.toISOString(), label);
  }
  assert.deepEqual(await events(), []);

  // Passive read of the same rollout stays non-stale (background observation, not manual fallback).
  const passive = await readCodexOfflineQuota({ manual: false, entryPath: nonExecutable, environment: { configDir: root } });
  assert.equal(passive?.source, "harness-event");
  assert.equal(passive?.stale, undefined);
  assert.equal(passive?.errorKind, undefined);
  assert.equal(passive?.checkedAt, staleAt.toISOString());
});

test("Codex passive quota reads never launch an app-server", async t => {
  const root = await temporary(t);
  const { entryPath, events } = await quotaServer(root);
  const environment = { configDir: root };
  for (const manual of [false, undefined]) {
    assert.equal(await readCodexOfflineQuota({ manual, entryPath, environment }), null);
  }
  assert.deepEqual(await events(), []);
});

test("Codex manual online quota requires an executable and an existing eligible profile", async t => {
  const root = await temporary(t);
  const { entryPath, events } = await quotaServer(root);
  const options = { manual: true, entryPath, environment: { configDir: root } };
  const nonExecutable = join(root, "plain-file");
  const missing = join(root, "missing");
  await writeFile(nonExecutable, "", { mode: 0o644 });
  const cases: Array<[string, HarnessReadQuotaOptions]> = [
    ["missing entry", { entryPath: undefined }],
    ["relative entry", { entryPath: "codex.cjs" }],
    ["non-executable entry", { entryPath: nonExecutable }],
    ["missing profile", { environment: { configDir: missing } }],
    ["profile is a regular file", { environment: { configDir: nonExecutable } }],
    ["empty explicit config directory", { environment: { configDir: "" } }],
    ["empty explicit CODEX_HOME", { environment: { env: { CODEX_HOME: "" } } }],
    ["wrong fingerprint", { expectedFingerprint: "different-account" }],
    ["extra directories without environment", { environment: undefined, extraDirs: [root] }],
    ["extra directories with empty environment", { environment: {}, extraDirs: [root] }],
    ["extra directories with only dataDir", { environment: { dataDir: root }, extraDirs: [root] }],
    ["native session specified", { nativeSessionId: "fixture-session" }],
  ];
  for (const [label, gated] of cases) assert.equal(await readCodexOfflineQuota({ ...options, ...gated }), null, label);
  await assert.rejects(stat(missing), { code: "ENOENT" });
  assert.deepEqual(await events(), []);
});

test("Codex manual quota uses the profile supplied solely by CODEX_HOME", async t => {
  const root = await temporary(t);
  const isolatedDir = join(root, "profile");
  await mkdir(isolatedDir);
  await writeFile(join(isolatedDir, "auth.json"), quotaAuth);
  const { entryPath, events } = await quotaServer(root);
  const environment = { env: { CODEX_HOME: isolatedDir } };
  const fingerprint = await new CodexAdapter().readAccountFingerprint({ environment });
  assert.ok(fingerprint);

  const quota = await readCodexOfflineQuota({ manual: true, entryPath, environment });
  assert.equal(quota?.source, "adapter-query");
  assert.equal(quota?.accountFingerprint, fingerprint);
  const starts = (await events()).filter(event => "pid" in event);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].codexHome, isolatedDir);
  assert.equal(starts[0].cwd, await realpath(isolatedDir));
});

test("Codex discards a manual quota result after the account changes during the RPC", async t => {
  const root = await temporary(t), auth = join(root, "auth.json");
  await writeFile(auth, quotaAuth);
  const { entryPath, events } = await quotaServer(root, `
fs.writeFileSync(${JSON.stringify(auth)}, JSON.stringify({ account_id: "other-quota-fixture" }));
reply(request, ${JSON.stringify({ rateLimits })});`);
  assert.equal(await readCodexOfflineQuota({ manual: true, entryPath, environment: { configDir: root } }), null);
  assert.ok((await events()).some(event => "method" in event && event.method === "account/rateLimits/read"));
});

test("Codex manual quota times out and reaps its app-server process", async t => {
  const root = await temporary(t);
  const { entryPath, events } = await quotaServer(root, "");
  const quota = await readCodexOfflineQuota({ manual: true, entryPath, environment: { configDir: root } }, { timeoutMs: 1_500 });
  assert.equal(quota, null);
  const trace = await events();
  const start = trace.find(event => "pid" in event);
  assert.ok(start);
  assert.ok(trace.some(event => "method" in event && event.method === "account/rateLimits/read"));
  assert.throws(() => process.kill(start.pid, 0), { code: "ESRCH" });
});

test("Codex manual quota refresh reports deterministic auth error on 401 token_expired without falling back to stale rollout", async t => {
  const root = await temporary(t);
  const auth = join(root, "auth.json");
  await writeFile(auth, quotaAuth);
  await utimes(auth, 0, 0);
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const rolloutPath = join(sessions, "rollout-fixture.jsonl");
  await writeFile(rolloutPath, JSON.stringify({
    payload: { type: "token_count", rate_limits: { primary: { used_percent: 63 } } },
  }));
  const staleAt = new Date("2026-01-01T00:00:00.000Z");
  await utimes(rolloutPath, staleAt, staleAt);
  const environment = { configDir: root };
  const fingerprint = await new CodexAdapter().readAccountFingerprint({ environment });
  assert.ok(fingerprint);
  const { entryPath, events } = await quotaServer(root, `
send({ id: request.id, error: { code: -32603, message: "unexpected status 401 Unauthorized: Provided authentication token is expired. (token_expired)" } });`);

  const quota = await readCodexOfflineQuota({ manual: true, entryPath, environment });
  assert.equal(quota?.state, "unknown");
  assert.equal(quota?.source, "adapter-query");
  assert.equal(quota?.errorKind, "auth");
  assert.equal(quota?.stale, undefined);
  assert.equal(quota?.windows, undefined);
  assert.equal(quota?.accountFingerprint, fingerprint);
  assert.ok(quota?.checkedAt && quota.checkedAt !== staleAt.toISOString());
  const requests = (await events()).filter(event => "method" in event);
  assert.deepEqual(requests.map(event => event.method), ["initialize", "initialized", "account/rateLimits/read"]);
});

test("Codex returns fingerprinted exhaustion for a rate-limited manual query", async t => {
  const root = await temporary(t);
  await writeFile(join(root, "auth.json"), quotaAuth);
  const environment = { configDir: root };
  const fingerprint = await new CodexAdapter().readAccountFingerprint({ environment });
  assert.ok(fingerprint);
  const { entryPath } = await quotaServer(root, `
send({ id: request.id, error: { code: -32000, message: "Too Many Requests", data: { status: 429 } } });`);

  const quota = await readCodexOfflineQuota({ manual: true, entryPath, environment });
  assert.ok(quota);
  assert.deepEqual(quota, { state: "exhausted", source: "runtime-error", checkedAt: quota.checkedAt,
    message: "Rate limited", accountFingerprint: fingerprint });
  assert.ok(Number.isFinite(Date.parse(quota.checkedAt)));
});

test("Codex shares concurrent manual queries for the same canonical profile and generation", async t => {
  const root = await temporary(t);
  const { entryPath, events } = await quotaServer(root);
  const profile = join(root, "profile"), alias = join(root, "alias");
  await mkdir(profile);
  await symlink(profile, alias, "dir");
  const options = { manual: true, entryPath, generation: 2 };
  const [first, second] = await Promise.all([
    readCodexOfflineQuota({ ...options, environment: { configDir: profile } }),
    readCodexOfflineQuota({ ...options, environment: { configDir: alias } }),
  ]);
  assert.equal(first?.source, "adapter-query");
  assert.equal(first?.accountFingerprint, undefined);
  assert.deepEqual(second, first);
  assert.equal((await events()).filter(event => "pid" in event).length, 1);

  assert.equal((await readCodexOfflineQuota({ ...options, environment: { configDir: profile } }))?.source, "adapter-query");
  assert.equal((await events()).filter(event => "pid" in event).length, 2);
});

test("Codex discards a shared quota result for a caller whose profile alias was retargeted", async t => {
  const root = await temporary(t);
  const profileA = join(root, "profile-a"), profileB = join(root, "profile-b");
  const aliases = [join(root, "alias-a"), join(root, "alias-b")];
  await Promise.all([mkdir(profileA), mkdir(profileB)]);
  await writeFile(join(profileA, "auth.json"), quotaAuth);
  await Promise.all(aliases.map(alias => symlink(profileA, alias, "dir")));
  const fingerprint = await new CodexAdapter().readAccountFingerprint({ environment: { configDir: profileA } });
  assert.ok(fingerprint);

  const { entryPath, events } = await quotaServer(root, `
const aliases = ${JSON.stringify(aliases)};
const waiter = aliases.find(alias => alias !== process.env.CODEX_HOME);
fs.writeFileSync(${JSON.stringify(join(profileB, "auth.json"))}, JSON.stringify({ account_id: "other-quota-fixture" }));
fs.symlinkSync(${JSON.stringify(profileB)}, waiter + ".next", "dir");
fs.renameSync(waiter + ".next", waiter);
reply(request, ${JSON.stringify({ rateLimits })});`);
  const options = { manual: true, entryPath, generation: 2 };
  const results = await Promise.all(aliases.map(configDir => readCodexOfflineQuota({ ...options, environment: { configDir } })));
  const trace = await events();
  const starts = trace.filter(event => "pid" in event);
  assert.equal(starts.length, 1);
  assert.equal(trace.filter(event => "method" in event && event.method === "account/rateLimits/read").length, 1);
  const owner = aliases.indexOf(starts[0].codexHome ?? "");
  assert.ok(owner >= 0);
  const waiter = 1 - owner;
  assert.equal(results[owner]?.source, "adapter-query");
  assert.equal(results[owner]?.accountFingerprint, fingerprint);
  assert.equal(results[owner]?.windows?.[0].usedPercent, 40);
  assert.equal(results[waiter], null);
  assert.equal(await realpath(aliases[waiter]), await realpath(profileB));
});

test("Codex uses the isolated account with a bundled entry and linked native auth", async t => {
  const root = await temporary(t);
  const home = join(root, "Users", "alice"), native = join(home, ".codex");
  const configDir = join(home, ".hikoo", "private", "harness-accounts", "codex-cli", "acc-1");
  const bundle = join(home, "Applications", "Codex.app"), resources = join(bundle, "Contents", "Resources");
  await Promise.all([native, configDir, resources].map(dir => mkdir(dir, { recursive: true })));
  const nativeAuth = join(native, "auth.json");
  await writeFile(nativeAuth, quotaAuth);
  await symlink(nativeAuth, join(configDir, "auth.json"));
  const { entryPath, events } = await quotaServer(root);
  await rename(entryPath, join(resources, "codex"));

  const environment = { configDir, dataDir: configDir, env: { HOME: home } };
  const fingerprint = await new CodexAdapter().readAccountFingerprint({ environment });
  assert.ok(fingerprint);
  const quota = await readCodexOfflineQuota({ manual: true, entryPath: bundle, environment, expectedFingerprint: fingerprint });
  assert.equal(quota?.source, "adapter-query");
  assert.equal(quota?.windows?.[0].usedPercent, 40);
  assert.equal(quota?.accountFingerprint, fingerprint);
  const start = (await events()).find(event => "pid" in event);
  assert.ok(start);
  assert.equal(start.cwd, await realpath(configDir));
  assert.equal(start.codexHome, configDir);
  assert.equal(start.sqliteHome, configDir);
  assert.deepEqual(start.args, ["app-server", "-c", 'cli_auth_credentials_store="file"',
    "-c", "sqlite_home=" + JSON.stringify(configDir), "-c", "log_dir=" + JSON.stringify(join(configDir, "log"))]);
});

test("Codex lists model-specific efforts across pages without opening a thread", async t => {
  const root = await temporary(t);
  const entryPath = await appServer(root, `
read(msg => {
  if (msg.method === "initialized") return;
  if (msg.method !== "model/list") throw Error("unexpected method " + msg.method);
  reply(msg, msg.params.cursor === "second" ? { data: [{ id: "other" }, { id: "plain", supportedReasoningEfforts: [] }] } : {
    data: [{ id: "alias", model: "model-a", displayName: "Model A", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "high" }] },
      { id: "hidden", hidden: true }], nextCursor: "second",
  });
});`);
  assert.deepEqual(await new CodexAdapter().listModels({ entryPath, environment: { homeDir: root, configDir: root } }), {
    grouping: "none",
    source: "protocol",
    models: [
      { id: "model-a", label: "Model A", reasoningEfforts: ["high"] },
      { id: "other", reasoningEfforts: [] },
      { id: "plain", reasoningEfforts: [] },
    ],
  });
});

test("Codex observes app-server quota, queries only a connected session, and omits gateway quota", async t => {
  const root = await temporary(t), starts = join(root, "starts");
  const entryPath = await appServer(root, `
fs.appendFileSync(${JSON.stringify(starts)}, "start\\n");
const rateLimits = ${JSON.stringify(rateLimits)};
read(msg => {
  if (msg.method === "thread/start") reply(msg, { thread: { id: "native" } });
  if (msg.method === "account/rateLimits/read") reply(msg, { rateLimits });
  if (msg.method === "turn/start") {
    notify("account/rateLimits/updated", { rateLimits, turnId: "different" });
    reply(msg, { turn: { id: "turn", status: "completed" } });
  }
});`);
  const options = { entryPath, cwd: root, action: "new", environment: { configDir: root } } satisfies HarnessSessionOptions;
  for (const modelEndpoint of [undefined, { protocol: "openai-responses" as const, baseUrl: "http://127.0.0.1:1/v1", apiKey: "fixture" }]) {
    const session = await new CodexAdapter().openSession({ ...options, modelEndpoint }), seen: HarnessQuotaUpdate[] = [];
    t.after(() => session.close());
    session.onQuota?.(quota => seen.push(quota));
    assert.equal((await session.readQuota?.())?.source ?? null, modelEndpoint ? null : "adapter-query");
    await session.send("turn");
    assert.equal(await session.readQuota?.(), null);
    assert.deepEqual(seen.map(quota => quota.source), modelEndpoint ? [] : ["adapter-query", "harness-event"]);
  }
  assert.equal(await readFile(starts, "utf8"), "start\nstart\n");
});

test("Codex reports active quota rejections only for a rate limit on the same account", async t => {
  const root = await temporary(t), auth = join(root, "auth.json");
  await writeFile(auth, JSON.stringify({ account_id: "fixture-account-a" }));
  const entryPath = await appServer(root, `
const errors = [
  { message: "Upstream rejected the query", data: { status: 429 } },
  { message: "Upstream rejected the query", data: { statusCode: 429 } },
  { message: "Too Many Requests" },
  { message: "rate limit" },
  { message: "Rate limit exceeded" },
  { message: "Could not read rate limits" },
  { message: "Too Many Requests" },
];
let first = true;
read(msg => {
  if (msg.method === "thread/start") reply(msg, { thread: { id: "native" } });
  if (msg.method !== "account/rateLimits/read") return;
  if (first) {
    first = false;
    return reply(msg, { rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300 } } });
  }
  const error = errors.shift();
  if (!errors.length) fs.writeFileSync(${JSON.stringify(auth)}, JSON.stringify({ account_id: "fixture-account-b" }));
  send({ id: msg.id, error: { code: -32000, ...error } });
});`);
  const adapter = new CodexAdapter(), environment = { configDir: root };
  const session = await adapter.openSession({ entryPath, cwd: root, action: "new", environment });
  t.after(() => session.close());
  const seen: HarnessQuotaUpdate[] = [];
  session.onQuota?.(quota => seen.push(quota));
  const first = await session.readQuota?.();
  assert.equal(first?.windows?.[0].usedPercent, 20);
  const fingerprint = first?.accountFingerprint;
  assert.ok(fingerprint);
  for (const signal of ["status", "statusCode", "Too Many Requests", "rate limit", "Rate limit exceeded"]) {
    const before = seen.length;
    const quota = await session.readQuota?.();
    assert.ok(quota, signal);
    assert.deepEqual(quota, { state: "exhausted", source: "runtime-error", checkedAt: quota.checkedAt,
      message: "Rate limited", accountFingerprint: fingerprint });
    assert.ok(Number.isFinite(Date.parse(quota.checkedAt)));
    assert.equal(seen.length, before + 1);
    assert.deepEqual(seen.at(-1), quota);
  }
  const emitted = seen.slice();
  assert.equal(await session.readQuota?.(), null);
  assert.equal(await session.readQuota?.(), null);
  const next = await adapter.readAccountFingerprint({ environment });
  assert.ok(next && next !== fingerprint);
  assert.deepEqual(seen, emitted);
});

test("W1-2b active Codex quota reads report 401 and token_expired as authentication errors", async t => {
  const root = await realpath(await temporary(t));
  const profile = join(root, "Test User", "额度");
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, "auth.json"), quotaAuth);
  const homeTrace = join(root, "codex-home.json");
  const entryPath = await appServer(root, `
fs.writeFileSync(${JSON.stringify(homeTrace)}, JSON.stringify(process.env.CODEX_HOME));
const errors = [
  { message: "HTTP 401 Unauthorized" },
  { message: "Could not read rate limits", data: { code: "token_expired" } },
];
read(msg => {
  if (msg.method === "thread/start") reply(msg, { thread: { id: "native" } });
  if (msg.method === "account/rateLimits/read") send({ id: msg.id, error: { code: -32603, ...errors.shift() } });
});`);
  const adapter = new CodexAdapter(), environment = { configDir: profile };
  const fingerprint = await adapter.readAccountFingerprint({ environment });
  assert.ok(fingerprint);
  const session = await adapter.openSession({ entryPath, cwd: root, action: "new", environment });
  t.after(() => session.close());
  const observed: HarnessQuotaUpdate[] = [];
  session.onQuota?.(quota => observed.push(quota));
  const reports = [await session.readQuota?.(), await session.readQuota?.()];
  assert.equal(JSON.parse(await readFile(homeTrace, "utf8")), profile);
  assert.deepEqual(reports.map(quota => quota && [quota.state, quota.source, quota.errorKind, quota.accountFingerprint]), [
    ["unknown", "adapter-query", "auth", fingerprint], ["unknown", "adapter-query", "auth", fingerprint],
  ]);
  assert.ok(reports.every(quota => quota && Number.isFinite(Date.parse(quota.checkedAt))));
  assert.deepEqual(observed, reports);
});

test("Codex fingerprints a linked login and rejects old connection and rollout quota after relogin", async t => {
  const root = await temporary(t), linked = join(root, "profile"), sessions = join(linked, "sessions");
  await mkdir(sessions, { recursive: true });
  const auth = join(root, "auth.json"), linkedAuth = join(linked, "auth.json");
  await writeFile(auth, JSON.stringify({ tokens: { account_id: " first-fixture ", access_token: "private-fixture" } }));
  await utimes(auth, 0, 0);
  await symlink(auth, linkedAuth);
  const adapter = new CodexAdapter(), environment = { configDir: linked };
  const first = createHash("sha256").update("hikoo:codex-account:v1:first-fixture").digest("hex").slice(0, 16);
  assert.equal(await adapter.readAccountFingerprint({ environment }), first);
  const rollout = async (nativeId: string, used: number) => {
    await writeFile(join(sessions, "rollout-test-" + nativeId + ".jsonl"), JSON.stringify({
      timestamp: new Date().toISOString(),
      payload: { type: "token_count", rate_limits: { primary: { used_percent: used } } },
    }));
  };
  await rollout("native", 91);
  assert.equal((await readCodexOfflineQuota({ environment, expectedFingerprint: first }))?.accountFingerprint, first);
  const entryPath = await appServer(root, `
const rateLimits = ${JSON.stringify(rateLimits)};
read(msg => {
  if (msg.method === "thread/start") reply(msg, { thread: { id: "native" } });
  if (msg.method === "account/rateLimits/read") reply(msg, { rateLimits });
  if (msg.method === "turn/start") {
    notify("account/rateLimits/updated", { rateLimits });
    reply(msg, { turn: { id: "turn", status: "completed" } });
  }
});`);
  const session = await adapter.openSession({ entryPath, cwd: linked, action: "new", environment });
  t.after(() => session.close());
  const seen: HarnessQuotaUpdate[] = [];
  session.onQuota?.(row => seen.push(row));
  assert.equal((await session.readQuota?.())?.accountFingerprint, first);
  const replacement = join(root, "auth-replacement.json");
  await writeFile(replacement, JSON.stringify({ account_id: "next-fixture-account", refresh_token: "hidden-again" }));
  await utimes(replacement, 0, 0);
  await rename(replacement, auth);
  const next = await adapter.readAccountFingerprint({ environment });
  assert.ok(next && next !== first);
  assert.equal(await session.readQuota?.(), null);
  await session.send("fixture turn");
  assert.deepEqual(seen.map(row => row.accountFingerprint), [first]);
  assert.equal(await readCodexOfflineQuota({ environment, expectedFingerprint: first }), null);
  assert.equal(await readCodexOfflineQuota({ environment, expectedFingerprint: next }), null);
  await rollout("fresh", 62);
  const current = await readCodexOfflineQuota({ environment, expectedFingerprint: next });
  assert.deepEqual([current?.accountFingerprint, current?.windows?.[0].usedPercent], [next, 62]);
  assert.doesNotMatch(JSON.stringify({ seen, current }), /first-fixture|next-fixture-account|private-fixture|hidden-again/);
  await writeFile(auth, JSON.stringify({ account_id: "next-fixture-account", padding: "x".repeat(256 * 1_024) }));
  assert.equal(await adapter.readAccountFingerprint({ environment }), null);
});

test("Codex refreshes the fingerprint after an equal-length in-place auth update", async t => {
  const configDir = await temporary(t);
  const auth = join(configDir, "auth.json");
  const fingerprint = () => new CodexAdapter().readAccountFingerprint({ environment: { configDir } });
  await writeFile(auth, JSON.stringify({ account_id: "fixture-account-a" }));
  await utimes(auth, 0, 0);
  const first = await fingerprint(), before = await stat(auth);
  await writeFile(auth, JSON.stringify({ account_id: "fixture-account-b" }));
  await utimes(auth, 0, 0);
  const after = await stat(auth);
  assert.deepEqual([after.ino, after.size, after.mtimeMs], [before.ino, before.size, before.mtimeMs]);
  assert.equal(await fingerprint(), createHash("sha256").update("hikoo:codex-account:v1:fixture-account-b").digest("hex").slice(0, 16));
  assert.notEqual(await fingerprint(), first);
});

test("W17-D2-04 a short reset cannot lift Codex spend control while the week is full", () => {
  const now = Date.now(), checkedAt = new Date(now).toISOString();
  const quota = parseCodexRateLimits({ spend_control_reached: true, rateLimits: {
    primary: { usedPercent: 100, resetsAt: now + 60_000 }, secondary: { usedPercent: 100, resetsAt: now + 600_000 },
    credits: { hasCredits: true, balance: 42 },
  } }, checkedAt)!;
  const pool = resolveHarnessAccountPool("codex", [{ id: "limited", targetId: "codex", label: "Plus", createdAt: checkedAt,
    updatedAt: checkedAt, quota: { ...quota, scope: "account", scopeId: "limited" } }], now + 120_000);
  assert.deepEqual([pool.candidates[0].tier, pool.selectedAccountId], ["exhausted", null]);
});
