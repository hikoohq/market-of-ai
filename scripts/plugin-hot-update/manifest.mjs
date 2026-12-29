import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compareVersions, sha256 } from "../catalog.mjs";
import { signWebhookBody } from "../market-release.mjs";
import { loadReceipts } from "./assets.mjs";
import {
  assetName, check, checkedUrl, entryKey, hotUpdateChannelForVersion, isLoopback, jsonBytes, LIVE_REF, manifestName, matchesWithdrawal,
  payloadSha256, positiveInteger, RECEIPTS_PATH, REPO, signingKey, signManifest, utf8Order, validateChannel,
  validateWithdrawal, verificationKey, verifyManifest, verifyPackageSignature, withdrawalKey, writeJson,
} from "./contract.mjs";
import { githubApi, liveSnapshot, readLiveFile, writeLiveFile } from "./github.mjs";

const activeManifest = (api, head, channel) => readLiveFile(api, head, manifestName(channel));
const comparePublished = (a, b) => compareVersions(a.version, b.version) ||
  Date.parse(a.publishedAt) - Date.parse(b.publishedAt) || utf8Order(a.releaseTag, b.releaseTag);
const ordered = (rows, key) => [...rows].sort((a, b) => utf8Order(key(a), key(b)));
const receiptIdentity = ({ pluginId, version, target, sha256, releaseTag }) => `${pluginId}\0${version}\0${target}\0${sha256}\0${releaseTag}`;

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

function checkRevisionConflict(previous, candidate) {
  check(previous.revision !== candidate.revision || payloadSha256(previous) === payloadSha256(candidate),
    `Conflicting manifest payload at revision ${candidate.revision}`);
}

function checkRollbackTarget(previous, row) {
  check(previous.rollbackToVersion === row.rollbackToVersion,
    `Cannot change rollbackToVersion for ${row.pluginId} ${row.version} (${row.target ?? "all targets"}, ${row.sha256 ?? "any digest"})`);
}

function addWithdrawal(history, row) {
  const identity = withdrawalKey(row);
  const previous = history.get(identity);
  if (previous) checkRollbackTarget(previous, row);
  history.set(identity, row);
}

function checkWithdrawalHistory(previous, candidate) {
  const retained = new Map(candidate.withdrawn.map(row => [withdrawalKey(row), row]));
  for (const row of previous.withdrawn) {
    const successor = retained.get(withdrawalKey(row));
    check(successor, `Manifest drops withdrawal history for ${row.pluginId} ${row.version}`);
    checkRollbackTarget(row, successor);
    check(!candidate.entries.some(entry => matchesWithdrawal(entry, row)),
      `Manifest recommends a withdrawn release: ${row.pluginId} ${row.version}`);
  }
}

export async function buildManifest(options) {
  const { channel } = options;
  validateChannel(channel);
  check(options.out, "--out is required");
  const allowLoopback = options["allow-loopback-http"];
  const key = signingKey(options);
  const publicKey = createPublicKey(key);
  const out = resolve(options.out);
  const paths = new Set((options.prev ?? []).map(path => resolve(path)));
  const previous = [...paths].map(path => channelManifest(readFileSync(path), channel, publicKey, allowLoopback));
  let receipts;
  if (options.live) {
    const api = githubApi(options["api-base"]);
    const head = await liveSnapshot(api);
    const [live, ledger] = await Promise.all([activeManifest(api, head, channel), readLiveFile(api, head, RECEIPTS_PATH)]);
    if (live) previous.push(channelManifest(live.bytes, channel, publicKey, allowLoopback));
    receipts = loadReceipts(ledger?.bytes);
    if (options.receipts) {
      const verified = new Set(receipts.map(receiptIdentity));
      for (const row of loadReceipts(readFileSync(options.receipts))) {
        check(verified.has(receiptIdentity(row)), `Receipt is missing from the live ledger: ${assetName(row)}`);
      }
    }
  } else {
    receipts = loadReceipts(readFileSync(options.receipts ?? RECEIPTS_PATH));
  }
  previous.sort((a, b) => a.revision - b.revision);
  let prev;
  const history = new Map();
  for (const previousManifest of previous) {
    if (prev) checkRevisionConflict(prev, previousManifest);
    for (const row of previousManifest.withdrawn) addWithdrawal(history, row);
    prev = previousManifest;
  }
  const withdrawn = ordered(history.values(), withdrawalKey);
  const latest = new Map();
  const downloadBase = options["download-base"] && checkedUrl(options["download-base"], "download base", allowLoopback);
  check(!downloadBase?.search, "Download base must not contain a query");
  for (const row of receipts) {
    verifyPackageSignature(row, publicKey);
    if (hotUpdateChannelForVersion(row.version) !== channel) continue;
    if (withdrawn.some(item => matchesWithdrawal(row, item))) continue;
    const current = latest.get(entryKey(row));
    if (!current || comparePublished(row, current) > 0) latest.set(entryKey(row), row);
  }
  const entries = ordered(latest.values(), entryKey).map(({
    pluginId, version, target, commitSha, sha256, sizeBytes, signature, downloadUrl, releaseTag, publishedAt,
  }) => ({
    pluginId, version, target, commitSha, sha256, sizeBytes, signature,
    downloadUrl: downloadBase ? downloadBase.href.replace(/\/?$/, "/") + encodeURIComponent(assetName({ pluginId, version, target })) : downloadUrl,
    releaseTag, publishedAt,
  }));
  const manifest = signManifest({
    schemaVersion: 1, channel, revision: nextRevision(prev), generatedAt: new Date().toISOString(), repo: REPO, entries, withdrawn,
  }, key, allowLoopback);
  writeJson(out, manifest);
  return { revision: manifest.revision, payloadSha256: payloadSha256(manifest), out, manifestSha256: sha256(jsonBytes(manifest)) };
}

async function manifestSource(options) {
  validateChannel(options.channel);
  if (options.manifest) return { bytes: readFileSync(options.manifest) };
  check(options.live, "--manifest or --live is required");
  const api = githubApi(options["api-base"]);
  const live = await activeManifest(api, await liveSnapshot(api), options.channel);
  check(live, `No live manifest for ${options.channel}`);
  return { bytes: live.bytes, api };
}

export async function withdraw(options) {
  check(options.out, "--out is required");
  const allowLoopback = options["allow-loopback-http"];
  const apiBase = options["api-base"];
  check(!options.live || !allowLoopback || apiBase, "--allow-loopback-http with --live withdraw requires a loopback --api-base");
  const { bytes } = await manifestSource(options);
  const started = performance.now();
  const key = signingKey(options);
  const prev = channelManifest(bytes, options.channel, createPublicKey(key), allowLoopback);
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
  addWithdrawal(withdrawals, row);
  const manifest = signManifest({
    ...prev, revision: nextRevision(prev), generatedAt: now,
    entries: prev.entries.filter(entry => !matchesWithdrawal(entry, row)),
    withdrawn: ordered(withdrawals.values(), withdrawalKey),
  }, key, allowLoopback);
  checkWithdrawalHistory(prev, manifest);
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
  if (published) {
    if (manifest.revision === published.revision) checkRevisionConflict(published, manifest);
    else checkWithdrawalHistory(published, manifest);
  }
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
    if (published.revision === manifest.revision) {
      checkRevisionConflict(published, manifest);
      return { commit: head, bytes: current.bytes };
    }
    checkWithdrawalHistory(published, manifest);
  }
  const commit = await writeLiveFile(api, manifestName(manifest.channel), bytes, current,
    `Publish ${manifest.channel} plugin hot-update revision ${manifest.revision}`);
  return { commit, bytes };
}

export async function publishManifest(options) {
  check(!options["publish-ref"] || options["publish-ref"] === LIVE_REF, `Publish ref must be ${LIVE_REF}`);
  const allowLoopback = options["allow-loopback-http"];
  const apiBase = options["api-base"];
  check(options["dry-run"] || !allowLoopback || apiBase, "--allow-loopback-http requires a loopback --api-base for publication");
  const key = verificationKey(options);
  const { bytes: source, api } = await manifestSource(options);
  const manifest = channelManifest(source, options.channel, key, allowLoopback);
  if (options["dry-run"]) return { repo: REPO, ref: LIVE_REF, channel: manifest.channel, revision: manifest.revision, dryRun: true };

  const webhook = checkedUrl(options["webhook-url"] || process.env.BACKEND_SYNC_WEBHOOK_URL, "webhook", allowLoopback);
  const secret = options["webhook-secret"] || process.env.BACKEND_SYNC_WEBHOOK_SECRET;
  check(secret, "A webhook secret is required");
  const origin = checkedUrl(options["verify-origin"] || process.env.MARKET_VERIFY_ORIGIN, "verify origin", allowLoopback);
  check(!apiBase || (allowLoopback && isLoopback(origin) && isLoopback(webhook)),
    "A simulated publish requires a loopback Webhook and verify origin in test mode");
  const expected = options["expected-revision"] === undefined ? manifest.revision
    : Math.max(expectedRevision(options["expected-revision"]), manifest.revision);

  const { commit, bytes } = await commitManifest(api ?? githubApi(apiBase), source, manifest, key, allowLoopback);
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
  return { ...readback, publishedRevision: manifest.revision, manifestSha256, commit };
}
