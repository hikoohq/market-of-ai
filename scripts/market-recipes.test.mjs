import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gitJson, localPackageFiles, readLocalIndex, readSnapshot } from "./catalog-source.mjs";
import { makeCatalog } from "./catalog.mjs";
import { sealedSkillPayload, skillEntry } from "./skill-v5.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const secretaryIds = [
  "secretary-templates/personal-assistant",
  "secretary-templates/code-reviewer-advisor",
  "secretary-templates/research-writer",
  "secretary-templates/ops-oncall-watcher",
];
const groups = {
  "group-templates/hikoo-solo-pair": {
    seats: 2, dispatchOnly: false, reviewers: { verifier: "read-only" },
  },
  "group-templates/hikoo-code-review-squad": {
    seats: 3, dispatchOnly: true, reviewers: { "defect-reviewer": "read-only", judge: "full-access" },
  },
  "group-templates/hikoo-research-writing-team": {
    seats: 4, dispatchOnly: true, reviewers: { "fact-checker": "read-only" },
  },
};
const skillIds = [
  "skills/pr-diff-summary",
  "skills/spec-acceptance-checklist",
  "skills/minimal-bug-triage",
  "skills/doc-distill",
];
const templateIds = [...secretaryIds, ...Object.keys(groups)];
const recipeIds = [...templateIds, ...skillIds];
const allowedIdentityIds = new Set([
  "neko", "neko-carbon", "neko-high", "saintess", "saintess-ag",
  "whale-high", "whale-max", "dragon-sol", "dragon-astra",
]);
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), "utf8"));
const vendor = hint => hint.model.split("-")[0];
const positiveInteger = value => Number.isInteger(value) && value > 0;
const previous = readLocalIndex(root);
const snapshot = readSnapshot(root, null, previous);
const catalog = makeCatalog(snapshot, previous);
const indexed = new Map(catalog.items.map(item => [item.id, item]));

test("official recipes are loaded by the catalog and agree with their native descriptions", t => {
  assert.equal(catalog.item_count, snapshot.packages.size);
  assert.equal(indexed.size, snapshot.packages.size);

  for (const id of recipeIds) {
    const item = indexed.get(id);
    assert.ok(item, id);
    assert.equal(item.owner_github, "official", id);
    assert.ok(catalog.releases.some(release =>
      release.id === id && release.version === "1.0.0" && release.source === "official"
    ), `${id} official 1.0.0 release`);
    assert.equal(item.version, readJson(root, id, "manifest.json").version, id);
    assert.equal(item.license, skillIds.includes(id) ? "Apache-2.0" : "MIT", id);
    assert.deepEqual(item.dependency_lock.map(pin => pin.id), [...(item.dependencies.identity_templates ?? [])].sort(), id);
  }
  for (const id of templateIds) {
    const { summary, entrypoints, categories, tags } = indexed.get(id);
    const native = readJson(root, id, entrypoints.secretary ?? entrypoints.group);
    assert.equal(native.description, summary, id);
    assert.deepEqual(native.categories, categories, id);
    assert.deepEqual(native.tags, tags, id);
  }
  t.diagnostic(`${catalog.item_count} indexed packages, including all ${recipeIds.length} recipes`);
});

test("template identity chains use existing canonical hints and fully declared cross-vendor dependencies", () => {
  for (const id of templateIds) {
    const manifest = readJson(root, id, "manifest.json");
    const { secretary, group } = manifest.entrypoints;
    const native = readJson(root, id, secretary ?? group);
    const pins = new Map(indexed.get(id).dependency_lock.map(pin => [pin.id, pin]));
    const used = new Set();
    const primaryVendors = new Set();
    for (const slot of native.members ?? [native]) {
      const label = `${id}/${slot.id}`;
      const { identity, identityHint, fallbackIdentities, fallbackIdentityHints } = slot;
      assert.match(slot.name, /\{identity\}/, label);
      if (group) assert.equal(slot.overrideName, slot.name, label);
      if (slot.id !== "defect-reviewer") assert.doesNotMatch(identity, /^dragon-/, label);
      assert.ok(fallbackIdentities.length > 0, label);
      primaryVendors.add(vendor(identityHint));

      const hints = [[identity, identityHint], ...fallbackIdentities.map(fallback => [fallback, fallbackIdentityHints?.[fallback]])];
      for (const [identityId, hint] of hints) {
        const hintLabel = `${label} ${identityId}`;
        assert.ok(allowedIdentityIds.has(identityId), hintLabel);
        const marketId = `identity-templates/${identityId}`;
        const pin = pins.get(marketId);
        const active = snapshot.packages.get(marketId);
        assert.ok(pin && active, hintLabel);
        const canonical = active.manifest.version === pin.version
          ? readJson(root, marketId, "identity.json")
          : gitJson(root, pin.commit_sha, `${marketId}/identity.json`);
        assert.ok(canonical, `${hintLabel}@${pin.version}`);
        const { name, harness, model, reasoningEffort } = canonical;
        assert.deepEqual(hint, { name, harness, model, reasoningEffort }, `${hintLabel}@${pin.version}`);
        used.add(marketId);
      }
      for (const fallback of fallbackIdentities) {
        assert.doesNotMatch(fallback, /^(?:dragon|whale)-/, label);
        assert.notEqual(vendor(fallbackIdentityHints[fallback]), vendor(identityHint), label);
      }
    }
    assert.deepEqual([...manifest.dependencies.identity_templates].sort(), [...used].sort(), id);
    if (group) assert.ok(primaryVendors.size >= 2, id);
  }
});

function checkFallback({ mode, maxWaitHours }, id) {
  assert.ok(["prompt", "auto"].includes(mode), `${id} fallback.mode`);
  assert.ok(positiveInteger(maxWaitHours), `${id} fallback.maxWaitHours`);
}

// Match the display rules in vortex-of-ai's soul-summary.ts without a desktop build dependency.
function checkSoul(soul, id) {
  const heading = /^#{1,2}\s+(.+?)(?:\s+#+)?$/u;
  const listItem = /^(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/u;
  const blockMarker = /^(?:#{1,6}(?:\s|$)|(?:-\s*){3,}$|(?:\*\s*){3,}$|(?:_\s*){3,}$)/u;
  const plainText = markdown => markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/`+([^`]+)`+/gu, "$1")
    .replace(/(\*\*|__|~~|\*|_)(?=\S)(.+?)\1/gu, "$2")
    .trim();
  let fence;
  const lines = soul.replace(/<!--[\s\S]*?-->/gu, "").split(/\r?\n/u).map(raw => {
    const line = raw.trim().replace(/^(?:>\s*)+/u, "");
    if (fence) {
      if (line === fence) fence = undefined;
      return "";
    }
    fence = /^(`{3,}|~{3,})/u.exec(line)?.[0];
    return fence ? "" : line;
  });
  const paragraph = [];
  for (const line of lines) {
    if (line && !blockMarker.test(line) && !listItem.test(line)) paragraph.push(line);
    else if (paragraph.length) break;
  }
  const persona = plainText(paragraph.join(" "));
  assert.ok(lines.some(line => plainText(heading.exec(line)?.[1] ?? "")), `${id} SOUL heading`);
  assert.ok(persona && [...persona].length <= 140, `${id} SOUL persona`);
  assert.ok(lines.some(line => plainText(listItem.exec(line)?.[1] ?? "")), `${id} SOUL guidelines`);
}

test("secretary governance and SOUL follow the public template contract", () => {
  for (const id of secretaryIds) {
    const secretary = readJson(root, id, "secretary.json");
    assert.equal(secretary.bio, secretary.description, id);
    checkFallback(secretary.fallback, id);
    for (const key of ["permissionMode", "accountId", "localCategories", "userTags"]) {
      assert.ok(!Object.hasOwn(secretary, key), `${id} exposes ${key}`);
    }
    const edits = secretary.id === "research-writer";
    const { approvalMode, permissionMode } = secretary.recommendedGovernance;
    assert.equal(permissionMode, edits ? "edits" : "read-only", id);
    if (!edits) assert.equal(approvalMode, "manual", id);
    checkSoul(secretary.soul, id);
  }
});

test("groups dispatch correctly and their independent reviewers have the declared permissions", () => {
  for (const [id, expected] of Object.entries(groups)) {
    const group = readJson(root, id, "group.json");
    assert.equal(group.leadDispatchOnly, expected.dispatchOnly, id);
    assert.equal(group.members.length, expected.seats, id);
    checkFallback(group.fallback, id);
    const { patrol, idleWatch } = group;
    assert.equal(typeof patrol.enabled, "boolean", `${id} patrol.enabled`);
    assert.ok(positiveInteger(patrol.intervalMinutes), `${id} patrol.intervalMinutes`);
    assert.ok(group.members.some(member => member.id === patrol.memberId), `${id} patrol.memberId`);
    assert.equal(typeof idleWatch.enabled, "boolean", `${id} idleWatch.enabled`);
    assert.ok(["team", "lanes"].includes(idleWatch.mode), `${id} idleWatch.mode`);
    assert.ok(positiveInteger(idleWatch.leadMinutes), `${id} idleWatch.leadMinutes`);
    assert.ok(positiveInteger(idleWatch.escalateMinutes), `${id} idleWatch.escalateMinutes`);
    for (const [seatId, permissionMode] of Object.entries(expected.reviewers)) {
      const seat = group.members.find(member => member.id === seatId);
      assert.ok(seat, `${id}/${seatId}`);
      assert.equal(seat.memoryMode, "stateless", `${id}/${seatId}`);
      assert.equal(seat.permissionMode, permissionMode, `${id}/${seatId}`);
    }
  }

  const solo = readJson(root, "group-templates/hikoo-solo-pair", "group.json");
  const verifier = solo.members.find(member => member.id === "verifier");
  assert.equal(verifier.identityHint.harness, "antigravity-cli");
  assert.equal(verifier.fallbackIdentityHints[verifier.fallbackIdentities[0]].harness, "antigravity-cli");
});

// Read the scalar styles accepted by the market validator for these two fields.
function skillField(frontmatter, field) {
  const lines = frontmatter.split(/\r?\n/u);
  const index = lines.findIndex(line => line.startsWith(field + ":"));
  const scalar = lines[index]?.slice(field.length + 1).trim();
  if (!scalar) return undefined;
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:[ \t]+#.*)?$/u.exec(scalar)?.[1];
  if (quoted?.startsWith('"')) return JSON.parse(quoted).trim();
  if (quoted) return quoted.slice(1, -1).replaceAll("''", "'").trim();
  const value = scalar.replace(/(?:^|[ \t]+)#.*$/u, "").trimEnd();
  if (!/^[>|][+-]?$/u.test(value)) return value;

  const block = [];
  for (const line of lines.slice(index + 1)) {
    if (line.trim() && !line.startsWith(" ")) break;
    block.push(line);
  }
  const indent = block.find(line => line.trim())?.match(/^ +/u)?.[0].length ?? 0;
  const text = block.map(line => line.slice(indent)).join("\n").trim();
  return value.startsWith("|") ? text : text.replace(/(?<=\S)\n+(?=\S)/gu, breaks =>
    breaks.length === 1 ? " " : breaks.slice(1));
}

test("v5 Skills use a single unprivileged payload file with matching frontmatter", () => {
  for (const id of skillIds) {
    const manifest = readJson(root, id, "manifest.json");
    assert.deepEqual(manifest.permissions, { shell: false, network: false, filesystem: "none", env: [] }, id);
    assert.deepEqual(manifest.dependencies, {}, id);
    assert.deepEqual(manifest.entrypoints, { readme: "readme.md", skill: skillEntry }, id);
    const files = localPackageFiles(path.join(root, id));
    assert.deepEqual(files.map(file => file.path).sort(), ["manifest.json", skillEntry, "readme.md"], id);
    assert.ok(files.every(file => file.mode === "100644"), id);
    const [entry] = sealedSkillPayload(manifest, files);
    assert.equal(entry.path, "SKILL.md", id);
    const front = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(entry.bytes.toString("utf8"));
    assert.ok(front, id);
    assert.equal(skillField(front[1], "name"), id.split("/")[1], `${id} frontmatter.name`);
    assert.equal(skillField(front[1], "description"), manifest.summary, `${id} frontmatter.description`);
  }
});

const fixtureId = "secretary-templates/personal-assistant";
const ghostId = "identity-templates/non-existent-ghost";
const invalidCases = [
  {
    name: "a nonexistent identity dependency",
    file: "manifest.json",
    mutate: doc => doc.dependencies.identity_templates.push(ghostId),
    diagnostic: /identity-templates\/non-existent-ghost.*不存在/u,
  },
  {
    name: "an unregistered category",
    file: "manifest.json",
    mutate: doc => doc.categories.push("日常闲聊"),
    diagnostic: /categories.*taxonomy\.json.*日常闲聊/u,
  },
  {
    name: "a description that differs from the manifest summary",
    file: "secretary.json",
    mutate: doc => { doc.description += "额外一句。"; },
    diagnostic: /secretary\.description.*manifest\.summary/u,
  },
];

for (const { name, file, mutate, diagnostic } of invalidCases) {
  test(`validate --all rejects ${name} in an isolated recipe`, t => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "market-recipes-"));
    t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    fs.copyFileSync(path.join(root, "taxonomy.json"), path.join(fixture, "taxonomy.json"));
    const { dependencies } = readJson(root, fixtureId, "manifest.json");
    for (const id of [fixtureId, ...dependencies.identity_templates]) {
      fs.cpSync(path.join(root, id), path.join(fixture, id), { recursive: true });
    }

    const validate = () => spawnSync(process.execPath, [path.join(root, "scripts/validate.mjs"), "--all", "--root", fixture], {
      cwd: fixture,
      encoding: "utf8",
    });
    const valid = validate();
    assert.equal(valid.status, 0, valid.stderr);

    const target = path.join(fixture, fixtureId, file);
    const doc = readJson(target);
    mutate(doc);
    fs.writeFileSync(target, JSON.stringify(doc, null, 2) + "\n");
    const invalid = validate();
    assert.equal(invalid.status, 1, invalid.stderr);
    const messages = invalid.stderr.split(/\r?\n/u).filter(line => line.includes(fixtureId));
    assert.match(messages.join("\n"), diagnostic, invalid.stderr);
    t.diagnostic(`before exit ${valid.status}, after exit ${invalid.status}\n${invalid.stderr.trimEnd()}`);
  });
}
