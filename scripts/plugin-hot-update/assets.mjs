import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sha256 } from "../catalog.mjs";
import {
  assetName, canonicalJson, check, jsonBytes, positiveInteger, readJson, RECEIPTS_PATH, releaseTag, REPO,
  utf8Order, validateEntry, validatePackage, validateTime, verificationKey, verifyPackageSignature, writeJson,
} from "./contract.mjs";
import { githubApi, liveSnapshot, readLiveFile, writeLiveFile } from "./github.mjs";

const emptyReceipts = () => ({ schema_version: "1.0", repo: REPO, receipts: [] });
const receiptKey = ({ pluginId, version, target, commitSha }) => `${pluginId}|${version}|${target}|${commitSha}`;
const officialDownloadUrl = row => `https://github.com/${REPO}/releases/download/${encodeURIComponent(releaseTag(row))}/${encodeURIComponent(assetName(row))}`;

function validateReceipt(row) {
  validateEntry(row, false);
  check(row.repo === REPO && row.release_immutable === true && positiveInteger(row.release_id) &&
    positiveInteger(row.asset_id) && row.downloadUrl === officialDownloadUrl(row),
  `Invalid immutable Release receipt: ${receiptKey(row)}`);
}

export function loadReceipts(bytes) {
  const ledger = bytes ? JSON.parse(bytes) : emptyReceipts();
  check(ledger?.schema_version === "1.0" && ledger.repo === REPO && Array.isArray(ledger.receipts), "Invalid hot-update receipt file");
  for (const row of ledger.receipts) validateReceipt(row);
  return mergeReceipts([], ledger.receipts);
}

function mergeReceipts(prior, added) {
  const rows = new Map();
  for (const row of [...prior, ...added]) {
    const key = receiptKey(row);
    const existing = rows.get(key);
    check(!existing || canonicalJson(existing) === canonicalJson(row), `Conflicting immutable Release receipt: ${key}`);
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => utf8Order(receiptKey(a), receiptKey(b)));
}

function* findPackMetadata(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith(".")) yield* findPackMetadata(path);
    if (entry.isFile() && entry.name.endsWith(".tar.gz.pack.json")) yield path;
  }
}

function readPack(file, key) {
  const { pluginId, version, target, commitSha, sha256: digest, sizeBytes, signature } = readJson(file);
  const row = { pluginId, version, target, commitSha, sha256: digest, sizeBytes, signature };
  validatePackage(row);
  const name = assetName(row);
  check(basename(file) === name + ".pack.json", `Pack metadata filename mismatch: ${file}`);
  const dir = dirname(file);
  const archive = readFileSync(join(dir, name));
  check(sha256(archive) === row.sha256 && archive.length === sizeBytes, `Archive digest or size mismatch: ${name}`);
  const digestFile = readFileSync(join(dir, name + ".sha256"));
  check(digestFile.toString() === `${row.sha256}  ${name}\n`, `Checksum sidecar mismatch: ${name}`);
  const signatureFile = readFileSync(join(dir, name + ".signature.json"));
  check(canonicalJson(JSON.parse(signatureFile)) === canonicalJson({ pluginId, version, target, sha256: digest, signature }),
    `Signature sidecar mismatch: ${name}`);
  verifyPackageSignature(row, key);
  const assets = [[name, archive], [name + ".sha256", digestFile], [name + ".signature.json", signatureFile]]
    .map(([name, bytes]) => ({ name, path: join(dir, name), sha256: sha256(bytes), size: bytes.length }));
  return { row, assets };
}

function verifyReleaseAsset(expected, asset) {
  check(asset?.name === expected.name && asset.state === "uploaded" && positiveInteger(asset.id),
    `Missing uploaded Release asset: ${expected.name}`);
  check(asset.digest === "sha256:" + expected.sha256, `Release asset digest mismatch: ${expected.name}`);
  check(asset.size === expected.size, `Release asset size mismatch: ${expected.name}`);
  return asset;
}

export function buildReceiptFromRelease({ row, assets }, release) {
  const tag = releaseTag(row);
  check(release?.draft === false, `GitHub Release ${tag} is draft or missing draft status`);
  check(release.immutable === true, `GitHub Release ${tag} immutable=false`);
  check(release.tag_name === tag, `GitHub Release tag mismatch: expected ${tag}`);
  check(positiveInteger(release.id), `Invalid GitHub Release ID: ${tag}`);
  validateTime(release.published_at, "published_at");

  const verified = assets.map(expected => verifyReleaseAsset(expected,
    release.assets?.find(candidate => candidate.name === expected.name && candidate.state === "uploaded")));
  return {
    ...row,
    repo: REPO,
    release_id: release.id,
    release_immutable: true,
    asset_id: verified[0].id,
    releaseTag: tag,
    downloadUrl: officialDownloadUrl(row),
    publishedAt: release.published_at,
  };
}

async function publishRelease(api, tag, packs) {
  const path = "/releases/tags/" + encodeURIComponent(tag);
  const existing = await api(path, { missing: true });
  if (existing) return existing;
  // The REST lookup by tag only includes published releases.
  const query = `query($tag:String!) { repository(owner:"hikoohq", name:"market-of-ai") { release(tagName:$tag) { isDraft } } }`;
  const { data, errors } = await api("/graphql", { method: "POST", body: { query, variables: { tag } } });
  check(!errors?.length && data?.repository, `Could not check for a GitHub Release draft: ${tag}`);
  const found = data.repository.release;
  check(!found?.isDraft, `GitHub Release ${tag} is draft`);
  if (found) return api(path);
  const { enabled } = await api("/immutable-releases", { missing: true }) ?? {};
  check(enabled === true, `Immutable Releases must be enabled on ${REPO} before publishing`);
  const source = packs[0].row.commitSha;
  const marketCommit = await api("/git/commits/" + source, { missing: true });
  const draft = await api("/releases", {
    method: "POST", body: {
      tag_name: tag, name: tag, draft: true, make_latest: "false", body: "Plugin source commit " + source,
      ...(marketCommit ? { target_commitish: source } : {}),
    },
  });
  check(draft.draft === true && positiveInteger(draft.id) && draft.tag_name === tag, `Invalid GitHub Release draft: ${tag}`);
  const releasePath = "/releases/" + draft.id;
  for (const asset of packs.flatMap(pack => pack.assets)) {
    const bytes = readFileSync(asset.path);
    check(bytes.length === asset.size && sha256(bytes) === asset.sha256, `Release asset changed before upload: ${asset.name}`);
    const uploaded = await api(releasePath + "/assets?name=" + encodeURIComponent(asset.name), { method: "POST", body: bytes });
    verifyReleaseAsset(asset, uploaded);
  }
  await api(releasePath, { method: "PATCH", body: { draft: false, make_latest: "false" } });
  return api(path);
}

export async function publishAssets(options) {
  check(options["pack-dir"], "--pack-dir is required");
  const key = verificationKey(options);
  const groups = new Map();
  const seen = new Set();
  for (const file of findPackMetadata(resolve(options["pack-dir"]))) {
    const pack = readPack(file, key);
    const tag = releaseTag(pack.row);
    const group = groups.get(tag) ?? [];
    const identity = tag + "|" + pack.row.target;
    check(!seen.has(identity), `Duplicate pack for Release target: ${identity}`);
    check(!group.length || group[0].row.commitSha === pack.row.commitSha, `Source commit prefix collision: ${tag}`);
    seen.add(identity);
    group.push(pack);
    groups.set(tag, group);
  }
  check(groups.size, "No pack metadata found");
  if (options["dry-run"]) {
    return { repo: REPO, dryRun: true, releases: [...groups].map(([tag, group]) => ({ tag, targets: group.map(pack => pack.row.target) })) };
  }

  const api = githubApi(options["api-base"]);
  const file = resolve(options.receipts ?? RECEIPTS_PATH);
  const local = !options.live && existsSync(file) ? loadReceipts(readFileSync(file)) : [];
  const added = [];
  for (const [tag, group] of groups) {
    const release = await publishRelease(api, tag, group);
    added.push(...group.map(pack => buildReceiptFromRelease(pack, release)));
  }

  const current = options.live ? await readLiveFile(api, await liveSnapshot(api, true), RECEIPTS_PATH) : undefined;
  const prior = options.live ? loadReceipts(current?.bytes) : local;
  const receipts = mergeReceipts(prior, added);
  const ledger = { ...emptyReceipts(), receipts };
  if (options.live) {
    const bytes = jsonBytes(ledger);
    if (!current?.bytes.equals(bytes)) await writeLiveFile(api, RECEIPTS_PATH, bytes, current, "Update immutable plugin hot-update receipts");
  }
  writeJson(file, ledger);
  return { repo: REPO, verified: added.length, totalReceipts: receipts.length, receipts: file };
}
