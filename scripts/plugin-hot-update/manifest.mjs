import { createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sha256 } from "../catalog.mjs";
import { signWebhookBody } from "../market-release.mjs";
import { loadReceipts } from "./assets.mjs";
import {
  assetName, check, checkedUrl, entryKey, isLoopback, jsonBytes, LIVE_REF, manifestName, matchesWithdrawal,
  payloadSha256, positiveInteger, RECEIPTS_PATH, REPO, signingKey, signManifest, utf8Order, validateChannel,
  validateWithdrawal, verificationKey, verifyManifest, verifyPackageSignature, versionPrecedence, withdrawalKey, writeJson,
} from "./contract.mjs";
import { githubApi, liveSnapshot, readLiveFile, writeLiveFile } from "./github.mjs";

const activeManifest = (api, head, channel) => readLiveFile(api, head, manifestName(channel));
const comparePublished = (a, b) => versionPrecedence(a.version, b.version) ||
  Date.parse(a.publishedAt) - Date.parse(b.publishedAt) || utf8Order(a.releaseTag, b.releaseTag);
const ordered = (rows, key) => [...rows].sort((a, b) => utf8Order(key(a), key(b)));

function channelManifest(bytes, channel, key, allowLoopback) {
  const manifest = verifyManifest(JSON.parse(bytes), key, allowLoopback);
  check(manifest.channel === channel, `Manifest channel mismatch: expected ${channel}, got ${manifest.channel}`);
  return manifest;
}

function nextRevision(previous) {
  const revision = (previous?.revision ?? 0) + 1;
  check(positiveInteger(revision), "Manifest revision exhausted");
  return revision;
}

function precedes(previous, candidate) {
  check(previous.revision !== candidate.revision || payloadSha256(previous) === payloadSha256(candidate),
    `Conflicting manifest payload at revision ${candidate.revision}`);
  return previous.revision < candidate.revision;
}

export async function buildManifest(options) {
  const { channel } = options;
  validateChannel(channel);
  check(options.out, "--out is required");
  const allowLoopback = options["allow-loopback-http"];
  const key = signingKey(options);
  const publicKey = createPublicKey(key);
  const out = resolve(options.out);
  const prior = new Set([options.prev, existsSync(out) ? out : undefined].filter(Boolean));
  const previous = [...prior].map(path => channelManifest(readFileSync(path), channel, publicKey, allowLoopback));
  let receipts = options.receipts ? readFileSync(options.receipts) : undefined;
  if (options.live) {
    const api = githubApi(options["api-base"]);
    const head = await liveSnapshot(api);
    const [live, ledger] = await Promise.all([activeManifest(api, head, channel), readLiveFile(api, head, RECEIPTS_PATH)]);
    if (live) previous.push(channelManifest(live.bytes, channel, publicKey, allowLoopback));
    receipts ??= ledger?.bytes;
  }
  const prev = previous.reduce((latest, item) => !latest || precedes(latest, item) ? item : latest, undefined);
  const history = new Map();
  for (const previousManifest of previous.sort((a, b) => a.revision - b.revision)) {
    for (const row of previousManifest.withdrawn) history.set(withdrawalKey(row), row);
  }
  const withdrawn = ordered(history.values(), withdrawalKey);
  const latest = new Map();
  const downloadBase = options["download-base"] && checkedUrl(options["download-base"], "download base", allowLoopback);
  check(!downloadBase?.search, "Download base must not contain a query");
  for (const row of loadReceipts(receipts ?? readFileSync(RECEIPTS_PATH))) {
    verifyPackageSignature(row, publicKey);
    if (withdrawn.some(item => matchesWithdrawal(row, item))) continue;
    if (channel === "stable" && row.version.split("+")[0].includes("-")) continue;
    const current = latest.get(entryKey(row));
    if (!current || comparePublished(row, current) > 0) latest.set(entryKey(row), row);
  }
  const entries = ordered(latest.values(), entryKey).map(({
    pluginId, version, target, commitSha, sha256, sizeBytes, signature, minAppVersion, maxAppVersion, downloadUrl, releaseTag, publishedAt,
  }) => ({
    pluginId, version, target, commitSha, sha256, sizeBytes, signature, minAppVersion,
    ...(maxAppVersion === undefined ? {} : { maxAppVersion }),
    downloadUrl: downloadBase ? downloadBase.href.replace(/\/?$/, "/") + encodeURIComponent(assetName({ pluginId, version, target })) : downloadUrl,
    releaseTag, publishedAt,
  }));
  const manifest = signManifest({
    schemaVersion: 1, channel, revision: nextRevision(prev), generatedAt: new Date().toISOString(), repo: REPO, entries, withdrawn,
  }, key, allowLoopback);
  writeJson(out, manifest);
  return { revision: manifest.revision, payloadSha256: payloadSha256(manifest), out, manifestSha256: sha256(jsonBytes(manifest)) };
}

async function manifestBytes(options, api) {
  if (options.manifest) return readFileSync(options.manifest);
  check(options.live, "--manifest or --live is required");
  validateChannel(options.channel);
  const live = await activeManifest(api, await liveSnapshot(api), options.channel);
  check(live, `No live manifest for ${options.channel}`);
  return live.bytes;
}

export async function withdraw(options) {
  check(options.out, "--out is required");
  const bytes = await manifestBytes(options, options.live && githubApi(options["api-base"]));
  const started = performance.now();
  const key = signingKey(options);
  const allowLoopback = options["allow-loopback-http"];
  const prev = verifyManifest(JSON.parse(bytes), createPublicKey(key), allowLoopback);
  const now = new Date().toISOString();
  const row = {
    pluginId: options["plugin-id"], version: options.version,
    ...(options.target === undefined ? {} : { target: options.target }),
    ...(options.sha256 === undefined ? {} : { sha256: options.sha256 }),
    action: options.action ?? "stop-push",
    ...(options["rollback-to-version"] === undefined ? {} : { rollbackToVersion: options["rollback-to-version"] }),
    reason: options.reason, withdrawnAt: now,
  };
  validateWithdrawal(row);
  const withdrawals = new Map(prev.withdrawn.map(item => [withdrawalKey(item), item]));
  withdrawals.set(withdrawalKey(row), row);
  const manifest = signManifest({
    ...prev, revision: nextRevision(prev), generatedAt: now,
    entries: prev.entries.filter(entry => !matchesWithdrawal(entry, row)),
    withdrawn: ordered(withdrawals.values(), withdrawalKey),
  }, key, allowLoopback);
  const out = resolve(options.out);
  writeJson(out, manifest);
  return { revision: manifest.revision, withdrawnCount: manifest.withdrawn.length, elapsedMs: performance.now() - started, out };
}

function expectedRevision(value) {
  check(typeof value === "string" && /^[1-9][0-9]*$/.test(value) && positiveInteger(Number(value)), "Invalid --expected-revision");
  return Number(value);
}

async function checkedReadback(origin, channel, key, expected, allowLoopback, published) {
  const headers = { "Cache-Control": "no-cache", Accept: "application/json" };
  const request = path => fetch(new URL(path, origin), { headers, redirect: "error", signal: AbortSignal.timeout(5_000) });
  let response = await request(`/api/releases/plugins/hot-update?channel=${channel}`);
  if (response.status === 404) response = await request("/releases/" + manifestName(channel));
  check(response.ok, `Origin readback failed: HTTP ${response.status}`);
  const manifest = channelManifest(await response.text(), channel, key, allowLoopback);
  check(manifest.revision >= expected, `Origin revision ${manifest.revision} is below expected revision ${expected}`);
  if (published && manifest.revision === published.revision) precedes(manifest, published);
  return { channel, revision: manifest.revision, payloadSha256: payloadSha256(manifest), origin: origin.origin };
}

export async function verifyOrigin(options) {
  const { channel } = options;
  validateChannel(channel);
  const allowLoopback = options["allow-loopback-http"];
  const origin = checkedUrl(options.origin, "verify origin", allowLoopback);
  const expected = expectedRevision(options["expected-revision"]);
  return checkedReadback(origin, channel, verificationKey(options), expected, allowLoopback);
}

async function commitManifest(api, bytes, manifest, key, allowLoopback) {
  const head = await liveSnapshot(api, true);
  const current = await activeManifest(api, head, manifest.channel);
  if (current) {
    const published = channelManifest(current.bytes, manifest.channel, key, allowLoopback);
    check(published.revision <= manifest.revision, `Manifest revision ${manifest.revision} is older than live revision ${published.revision}`);
    if (!precedes(published, manifest)) return { commit: head, bytes: current.bytes };
    const retained = new Set(manifest.withdrawn.map(withdrawalKey));
    check(published.withdrawn.every(row => retained.has(withdrawalKey(row))), "Manifest drops live withdrawal history");
  }
  const commit = await writeLiveFile(api, manifestName(manifest.channel), bytes, current,
    `Publish ${manifest.channel} plugin hot-update revision ${manifest.revision}`);
  return { commit, bytes };
}

export async function publishManifest(options) {
  check(!options["publish-ref"] || options["publish-ref"] === LIVE_REF, `Publish ref must be ${LIVE_REF}`);
  const allowLoopback = options["allow-loopback-http"];
  const webhook = checkedUrl(options["webhook-url"] || process.env.BACKEND_SYNC_WEBHOOK_URL, "webhook", allowLoopback);
  const secret = options["webhook-secret"] || process.env.BACKEND_SYNC_WEBHOOK_SECRET;
  check(secret, "A webhook secret is required");
  const origin = checkedUrl(options["verify-origin"] || process.env.MARKET_VERIFY_ORIGIN, "verify origin", allowLoopback);
  const skip = options["skip-git-push"];
  check((!skip && !options["api-base"]) || (allowLoopback && isLoopback(origin) && isLoopback(webhook)),
    "A simulated publish requires a loopback Webhook and verify origin in test mode");

  const key = verificationKey(options);
  const api = options.live || (!skip && !options["dry-run"]) ? githubApi(options["api-base"]) : undefined;
  const source = await manifestBytes(options, api);
  const manifest = verifyManifest(JSON.parse(source), key, allowLoopback);
  const expected = options["expected-revision"] === undefined ? manifest.revision
    : Math.max(expectedRevision(options["expected-revision"]), manifest.revision);
  if (options["dry-run"]) return { repo: REPO, ref: LIVE_REF, channel: manifest.channel, revision: manifest.revision, dryRun: true };

  const { commit, bytes } = skip ? { commit: LIVE_REF, bytes: source } : await commitManifest(api, source, manifest, key, allowLoopback);
  const manifestSha256 = sha256(bytes);
  const payload = JSON.stringify({
    repo: REPO, channel: manifest.channel, revision: manifest.revision,
    payload_sha256: payloadSha256(manifest), manifest_sha256: manifestSha256,
    manifest_url: `https://raw.githubusercontent.com/${REPO}/${commit}/${manifestName(manifest.channel)}`,
    generated_at: manifest.generatedAt,
  });
  const response = await fetch(webhook, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Market-Signature": signWebhookBody(secret, payload) },
    body: payload, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  check(response.ok, `Webhook failed: HTTP ${response.status}`);
  const body = await response.text();
  const ack = body && (response.headers.get("content-type")?.includes("json") || /^\s*\{/.test(body)) ? JSON.parse(body) : null;
  if (ack && Object.hasOwn(ack, "revision")) {
    check(positiveInteger(ack.revision) && ack.revision >= expected, `Webhook revision ${ack.revision} is below expected revision ${expected}`);
  }
  const readback = await checkedReadback(origin, manifest.channel, key, expected, allowLoopback, manifest);
  return { ...readback, publishedRevision: manifest.revision, manifestSha256, ...(skip ? {} : { commit }) };
}
