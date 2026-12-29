import { createPrivateKey, createPublicKey, randomUUID, sign, verify } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { compareVersions, sha256, validVersion } from "../catalog.mjs";

export const REPO = "hikoohq/market-of-ai";
export const LIVE_REF = "refs/heads/plugin-hot-update-live";
export const RECEIPTS_PATH = "scripts/hot-update-receipts.json";
export const SHA40 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const TARGETS = ["any", "darwin-arm64", "darwin-x64", "win32-x64", "linux-x64"];
const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const HOT_UPDATE_PRERELEASE_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-(alpha|beta|rc)\.([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)$/;

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

export const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
export const utf8Order = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) || (a < b ? -1 : a > b ? 1 : 0);
export const readJson = file => JSON.parse(readFileSync(file, "utf8"));
export const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + "\n");

export function writeJson(file, value) {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, jsonBytes(value), { flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function isHotUpdatableOfficialPluginId(id) {
  return typeof id === "string" && PLUGIN_ID.exec(id)?.[0] === id && /^(hikoo|vortex)(\.|$)/.test(id) &&
    id !== "vortex.core" && id !== "vortex.chase";
}

export function hotUpdateChannelForVersion(version) {
  if (typeof version !== "string") return undefined;
  const match = HOT_UPDATE_PRERELEASE_RE.exec(version);
  if (!match || match[0] !== version) return undefined;
  if (match[5].split(".").some(segment => /^\d+$/.test(segment) && segment.length > 1 && segment.startsWith("0"))) {
    return undefined;
  }
  return match[4] === "rc" ? "stable" : "beta";
}

function validateVersion(value, label) {
  // Market SemVer precedence already handles arbitrary-size numeric identifiers.
  const [precedence, build, ...extra] = typeof value === "string" ? value.split("+") : [];
  check(validVersion(precedence) && !extra.length &&
    (build === undefined || /^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/.test(build)), `Invalid ${label}: ${value}`);
}

export function validateIdentity({ pluginId, version, target }, optionalTarget = false) {
  check(isHotUpdatableOfficialPluginId(pluginId), `Plugin is not hot-updatable: ${pluginId}`);
  check(hotUpdateChannelForVersion(version), `Invalid version: ${version}. Hot updates only accept -alpha.*, -beta.* or -rc.* prereleases`);
  check((optionalTarget && target === undefined) || TARGETS.includes(target), `Invalid target: ${target}`);
}

export function validateChannel(channel) {
  check(channel === "stable" || channel === "beta", `Invalid channel: ${channel}`);
}

export function validateTime(value, field) {
  const date = new Date(value);
  check(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) &&
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19),
  `Invalid UTC ${field}: ${value}`);
}

export function checkedUrl(value, label, allowLoopback = false) {
  let url;
  check(typeof value === "string" && /^https?:\/\//i.test(value) && !/[\s\\]/.test(value), `Invalid ${label} URL`);
  try { url = new URL(value); }
  catch { throw new Error(`Invalid ${label} URL`); }
  check(!url.username && !url.password && !url.hash &&
    (url.protocol === "https:" || (allowLoopback && /^http:\/\/127\.0\.0\.1(?::\d+)?(?:\/|$)/.test(value))),
  `${label} requires HTTPS or explicitly enabled loopback HTTP`);
  return url;
}

export const isLoopback = url => url.hostname === "127.0.0.1";
export const assetName = ({ pluginId, version, target }) => `${pluginId}-${version}-${target}.tar.gz`;
export const releaseTag = ({ pluginId, version, commitSha }) => `plugin-hot-${pluginId}-v${version}-${commitSha.slice(0, 8)}`;
export const manifestName = channel => `plugins-hot-update-${channel}.json`;
export const entryKey = ({ pluginId, target }) => `${pluginId}\0${target}`;
export const withdrawalKey = ({ pluginId, version, target, sha256, action }) =>
  `${pluginId}\0${version}\0${target ?? ""}\0${sha256 ?? ""}\0${action}`;

export function releaseStatement({ pluginId, version, target, sha256 }) {
  return JSON.stringify({ pluginId, version, target, sha256 });
}

export function signingKey(options) {
  const pem = options.key ? readFileSync(options.key)
    : process.env.PLUGIN_HOT_UPDATE_SIGNING_KEY || (process.env.HIKOO_RELEASE_KEY_FILE &&
      readFileSync(process.env.HIKOO_RELEASE_KEY_FILE));
  check(pem, "Supply an Ed25519 signing key with --key, PLUGIN_HOT_UPDATE_SIGNING_KEY or HIKOO_RELEASE_KEY_FILE");
  const key = createPrivateKey(pem);
  check(key.asymmetricKeyType === "ed25519", "Expected an Ed25519 signing key");
  return key;
}

export function verificationKey(options) {
  const configured = process.env.PLUGIN_HOT_UPDATE_PUBLIC_KEY;
  let pem;
  if (options["public-key"]) pem = readFileSync(options["public-key"]);
  else if (configured) pem = configured.includes("-----BEGIN ") ? configured : readFileSync(configured);
  else pem = process.env.HIKOO_RELEASE_PUBLIC_KEY_PEM;
  const key = createPublicKey(pem || signingKey(options));
  check(key.asymmetricKeyType === "ed25519", "Expected an Ed25519 public key");
  return key;
}

function signatureBytes(encoded) {
  check(typeof encoded === "string", "Expected Base64 Ed25519 signature");
  const bytes = Buffer.from(encoded, "base64");
  check(bytes.length === 64 && bytes.toString("base64") === encoded, "Invalid Base64 Ed25519 signature");
  return bytes;
}

export const signStatement = (statement, key) => sign(null, Buffer.from(statement), key).toString("base64");

export function verifyPackageSignature(row, key) {
  check(verify(null, Buffer.from(releaseStatement(row)), key, signatureBytes(row.signature)),
    `Invalid release signature: ${assetName(row)}`);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort(utf8Order)
      .map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  check(value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value),
    "Unsupported canonical JSON value");
  return JSON.stringify(value);
}

export function payloadSha256({ signature, ...payload }) {
  return sha256(canonicalJson(payload));
}

export function manifestStatement(manifest) {
  return `hikoo-plugin-hot-update-manifest-v1\n${manifest.channel}\n${manifest.revision}\n${payloadSha256(manifest)}\n`;
}

export function validatePackage(row) {
  validateIdentity(row);
  check(typeof row.commitSha === "string" && SHA40.test(row.commitSha), "Invalid commitSha");
  check(typeof row.sha256 === "string" && SHA256.test(row.sha256), "Invalid package sha256");
  check(positiveInteger(row.sizeBytes), "Invalid package sizeBytes");
  signatureBytes(row.signature);
}

export function validateEntry(row, allowLoopback) {
  validatePackage(row);
  check(row.releaseTag === releaseTag(row), `Invalid releaseTag: ${row.releaseTag}`);
  const url = checkedUrl(row.downloadUrl, "downloadUrl", allowLoopback);
  check(url.protocol === "https:" || /^http:\/\/127\.0\.0\.1(?::\d+)?\//.test(row.downloadUrl),
    "Loopback downloadUrl requires a path");
  validateTime(row.publishedAt, "publishedAt");
}

export function validateWithdrawal(row) {
  validateIdentity(row, true);
  check(row.sha256 === undefined || (typeof row.sha256 === "string" && SHA256.test(row.sha256)), "Invalid withdrawal sha256");
  check(row.action === "stop-push" || row.action === "rollback", `Invalid withdrawal action: ${row.action}`);
  if (row.rollbackToVersion !== undefined) {
    check(row.action === "rollback", "rollbackToVersion requires action rollback");
    validateVersion(row.rollbackToVersion, "rollbackToVersion");
  }
  check(typeof row.reason === "string" && row.reason.trim(), "A withdrawal reason is required");
  validateTime(row.withdrawnAt, "withdrawnAt");
}

export function matchesWithdrawal(entry, row) {
  return entry.pluginId === row.pluginId && entry.version === row.version &&
    (row.target === undefined || entry.target === row.target) && (row.sha256 === undefined || entry.sha256 === row.sha256);
}

function checkFields(row, fields, label) {
  check(row && typeof row === "object" && !Array.isArray(row) && Object.keys(row).every(field => fields.includes(field)),
    `Unexpected ${label} fields`);
}

function validateRows(rows, label, fields, key, validate) {
  check(Array.isArray(rows), `Invalid manifest ${label}`);
  let previous;
  for (const row of rows) {
    checkFields(row, fields, label);
    validate(row);
    const current = key(row);
    check(previous === undefined || utf8Order(previous, current) < 0, `Manifest ${label} must be sorted and unique`);
    previous = current;
  }
}

export function verifyManifest(manifest, key, allowLoopback) {
  checkFields(manifest, ["schemaVersion", "channel", "revision", "generatedAt", "repo", "entries", "withdrawn", "signature"], "manifest");
  check(manifest?.schemaVersion === 1 && manifest.repo === REPO, "Invalid manifest schema or repo");
  validateChannel(manifest.channel);
  check(positiveInteger(manifest.revision), `Invalid manifest revision: ${manifest.revision}`);
  validateTime(manifest.generatedAt, "generatedAt");
  validateRows(manifest.entries, "entries",
    ["pluginId", "version", "target", "commitSha", "sha256", "sizeBytes", "signature", "downloadUrl", "releaseTag", "publishedAt"],
    entryKey, row => {
      validateEntry(row, allowLoopback);
      check(hotUpdateChannelForVersion(row.version) === manifest.channel, `Version ${row.version} does not belong to ${manifest.channel}`);
    });
  validateRows(manifest.withdrawn, "withdrawn",
    ["pluginId", "version", "target", "sha256", "action", "rollbackToVersion", "reason", "withdrawnAt"],
    withdrawalKey, validateWithdrawal);
  check(verify(null, Buffer.from(manifestStatement(manifest)), key, signatureBytes(manifest.signature)), "Invalid manifest signature");
  return manifest;
}

export function signManifest(payload, key, allowLoopback) {
  const manifest = { ...payload, signature: signStatement(manifestStatement(payload), key) };
  return verifyManifest(manifest, createPublicKey(key), allowLoopback);
}
