import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { classifyQuotaState, projectQuotaForBuckets, type HarnessQuotaUpdate, type HarnessSessionOptions } from "@hikoo-core/ai-law-contracts";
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
