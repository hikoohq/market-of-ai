import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  formatGroupLeadFact,
  formatPluginTargetLabel,
  formatTrustPublisherError,
  validateTrustedPublisherInput,
} from "../src/market-validation.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const uiDir = resolve(__dirname, "..");
const uiSrcDir = join(uiDir, "src");
const marketPluginDir = resolve(uiDir, "..");
const evalUiDir = resolve(marketPluginDir, "..", "evaluation", "ui");
const evalUiSrcDir = join(evalUiDir, "src");

function walkFiles(dir, predicate, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

const VALID_PEM = generateKeyPairSync("ed25519")
  .publicKey.export({ type: "spki", format: "pem" })
  .toString()
  .trim();

const CORRUPT_48A_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  "A".repeat(48),
  "-----END PUBLIC KEY-----",
].join("\n");

test("#51 validateTrustedPublisherInput enforces lowercase dot-separated IDs, reserved prefixes, and PEM envelope", () => {
  assert.deepEqual(
    validateTrustedPublisherInput("   ", "pem", "", VALID_PEM),
    { ok: false, reason: "empty_id" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput("hikoo.market", "pem", "", VALID_PEM),
    { ok: false, reason: "reserved_official" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput("vortex.adapter.foo", "file", "/tmp/a.pem", ""),
    { ok: false, reason: "reserved_official" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput("community.demo.tool", "pem", "", VALID_PEM),
    { ok: false, reason: "reserved_community" },
  );
  // Align with @hikoo-core/ai-law-contracts: reject uppercase & single-char / non-dot-separated IDs
  assert.deepEqual(
    validateTrustedPublisherInput("ACME.PLUGIN", "pem", "", VALID_PEM),
    { ok: false, reason: "invalid_id" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput("Vortex.Adapter.Foo", "pem", "", VALID_PEM),
    { ok: false, reason: "invalid_id" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput("a", "pem", "", VALID_PEM),
    { ok: false, reason: "invalid_id" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput("bad plugin id!", "pem", "", VALID_PEM),
    { ok: false, reason: "invalid_id" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput("thirdparty.acme.demo", "file", "  ", ""),
    { ok: false, reason: "empty_path" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput("thirdparty.acme.demo", "pem", "", "   "),
    { ok: false, reason: "empty_pem" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput("thirdparty.acme.demo", "pem", "", "not-a-pem"),
    { ok: false, reason: "invalid_pem" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput(" thirdparty.acme.demo ", "pem", "", VALID_PEM),
    { ok: true, pluginId: "thirdparty.acme.demo" },
  );
  assert.deepEqual(
    validateTrustedPublisherInput("thirdparty.acme.demo", "file", "/keys/acme.pem", ""),
    { ok: true, pluginId: "thirdparty.acme.demo" },
  );
});

test("#51 formatTrustPublisherError maps real production & OpenSSL ASN.1 errors in ZH and EN", () => {
  const fallback = () => "fallback";
  const officialZh = formatTrustPublisherError(
    { code: "FORBIDDEN", message: "Official hikoo.* plugin IDs cannot be pinned" },
    false,
    fallback,
  );
  assert.match(officialZh, /hikoo\.\*/);

  const communityEn = formatTrustPublisherError(
    { code: "FORBIDDEN", message: "community plugins cannot be pinned" },
    true,
    fallback,
  );
  assert.match(communityEn, /community\.\*/i);
  assert.doesNotMatch(communityEn, /[\u4e00-\u9fff]/);

  // Real Node crypto OpenSSL failure when parsing a corrupt 48-'A' PEM (ERR_OSSL_ASN1_WRONG_TAG)
  let realOpenSslError;
  try {
    createPublicKey(CORRUPT_48A_PEM);
  } catch (err) {
    realOpenSslError = err;
  }
  assert.ok(realOpenSslError, "Expected createPublicKey to reject corrupt 48-'A' PEM");
  const invalidPemZh = formatTrustPublisherError(realOpenSslError, false, fallback);
  assert.match(invalidPemZh, /BEGIN PUBLIC KEY/);
  const invalidPemEn = formatTrustPublisherError(realOpenSslError, true, fallback);
  assert.match(invalidPemEn, /BEGIN PUBLIC KEY/);
  assert.doesNotMatch(invalidPemEn, /[\u4e00-\u9fff]/);

  const conflictEn = formatTrustPublisherError(
    { code: "CONFLICT", message: "already pinned; untrust first" },
    true,
    fallback,
  );
  assert.match(conflictEn, /already pinned/i);

  assert.equal(formatTrustPublisherError(new Error("other"), false, fallback), "fallback");
});

test("#78 formatPluginTargetLabel translates 'any' in ZH/EN and preserves concrete targets", () => {
  assert.equal(formatPluginTargetLabel("any", false), "全平台");
  assert.equal(formatPluginTargetLabel(" ANY ", true), "All platforms");
  assert.equal(formatPluginTargetLabel("darwin-arm64", false), "darwin-arm64");
  assert.equal(formatPluginTargetLabel(undefined, false), "");
});

test("#56 formatGroupLeadFact avoids duplicating '负责人 项目组负责' while preserving named leads", () => {
  assert.equal(formatGroupLeadFact("项目组负责", false), "项目组负责");
  assert.equal(formatGroupLeadFact("负责人", false), "负责人");
  assert.equal(formatGroupLeadFact("大肥鱼", false), "负责人 大肥鱼");
  assert.equal(formatGroupLeadFact("{identity}大肥鱼", false), "负责人 大肥鱼");
  assert.equal(formatGroupLeadFact("Group Lead", true), "Group Lead");
  assert.equal(formatGroupLeadFact("Alice", true), "Lead Alice");
  assert.equal(formatGroupLeadFact("{identity}", false), undefined);
});

test("#99/#78/#55/#52 hidden filter metadata, badge semantics, and AST bilingual guard for all 9 publish TSX components", () => {
  const filterSrc = readFileSync(join(uiSrcDir, "components", "market-catalog-filter.ts"), "utf8");
  assert.match(filterSrc, /id:\s*"group"[\s\S]*hidden:\s*true/, "#99 hidden group filter metadata must be present");

  const listSrc = readFileSync(join(uiSrcDir, "components", "MarketCatalogList.tsx"), "utf8");
  assert.match(
    listSrc,
    /\b(?:f|field)\.id\s*===\s*"type"\s*\?\s*\{\s*\.\.\.(?:f|field),\s*hidden:\s*true\s*\}/,
    "#99 type field must stay hidden rather than stripped",
  );

  const hubSrc = readFileSync(join(uiSrcDir, "MarketHubApp.tsx"), "utf8");
  assert.doesNotMatch(
    hubSrc,
    /onVisibilityRestored[\s\S]{0,120}marketViewRef\.current\s*===\s*"installed"/,
    "#78 onVisibilityRestored must refresh adopted count even while on Discover view",
  );
  const adoptedHookSrc = readFileSync(join(uiSrcDir, "useMarketAdopted.ts"), "utf8");
  assert.match(adoptedHookSrc, /opendata\.changed/, "#78 useMarketAdopted must react to opendata.changed");

  const inventorySrc = readFileSync(join(uiSrcDir, "plugin-inventory.ts"), "utf8");
  assert.match(inventorySrc, /label:\s*en\s*\?\s*"Enabled"\s*:\s*"已启用"/, "#55 healthy status badge must be Enabled / 已启用");

  // AST-level bilingual guard: zero ungated Chinese strings outside explicit `en ? ... : ...` / `*Zh` branches (#52)
  const pubFiles = [
    "MarketPublishDrawerApp.tsx",
    "MarketPublicationPanel.tsx",
    "MarketPublicationForms.tsx",
    "MarketMcpPublicationForm.tsx",
    "MarketTemplatePublicationForm.tsx",
    "MarketPurposeField.tsx",
    "MarketFieldLifecycle.tsx",
    "MarketSkillLifecycle.tsx",
    "MarketContributionOutput.tsx",
  ];
  function isInsideZhLocaleBranch(node) {
    let cur = node.parent;
    while (cur) {
      if (ts.isConditionalExpression(cur)) {
        const cond = cur.condition.getText();
        if (/\ben\b/.test(cond) && node.pos >= cur.whenFalse.pos && node.end <= cur.whenFalse.end) return true;
        if (/!\s*en\b/.test(cond) && node.pos >= cur.whenTrue.pos && node.end <= cur.whenTrue.end) return true;
      }
      if (ts.isVariableDeclaration(cur) && /Zh\b/.test(cur.name.getText())) return true;
      cur = cur.parent;
    }
    return false;
  }

  const ungatedChinese = [];
  for (const file of pubFiles) {
    const content = readFileSync(join(uiSrcDir, "components", file), "utf8");
    assert.match(content, /useUiLocale/, `#52 ${file} must respect active UI locale`);
    const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function visit(node) {
      if (ts.isJsxText(node) && /[\u4e00-\u9fff]/.test(node.text)) {
        if (!isInsideZhLocaleBranch(node)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          ungatedChinese.push(`${file}:${line}: JSXText ${JSON.stringify(node.text.trim())}`);
        }
      } else if (
        ts.isJsxAttribute(node) &&
        node.initializer &&
        ts.isStringLiteral(node.initializer) &&
        /[\u4e00-\u9fff]/.test(node.initializer.text)
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        ungatedChinese.push(`${file}:${line}: ${node.name.text}=${JSON.stringify(node.initializer.text)}`);
      } else if (
        (ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)) &&
        /[\u4e00-\u9fff]/.test(node.text)
      ) {
        if (!isInsideZhLocaleBranch(node)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          ungatedChinese.push(`${file}:${line}: ${JSON.stringify(node.text.slice(0, 60))}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }
  assert.deepEqual(ungatedChinese, [], `Found ungated Chinese in market publish TSX:\n${ungatedChinese.join("\n")}`);
});

test("#17/#72/#79 zero legacy module names across market & evaluation UI, zero Han in EN i18n, zero missing pt() keys, and clean CSS", () => {
  const legacyPattern =
    /友AI之馆|万径通|AI之手|命途|AI的回响|忆庭|AI 市集|AI市集|云石市集|星河阁|模型与网络|Library of AI|Gate of AI|Hand of AI|Path of AI|Echoes of AI|Market of AI/;

  const marketUiFiles = [
    join(uiDir, "index.html"),
    ...walkFiles(uiSrcDir, (file) => /\.(ts|tsx)$/.test(file)),
  ];
  const evalUiFiles = [
    join(evalUiDir, "index.html"),
    ...walkFiles(evalUiSrcDir, (file) => /\.(ts|tsx|css)$/.test(file)),
  ];

  // Underlying stored scenario category key `"忆庭"` is retained for backward compatibility ONLY in
  // category constants / scenario-recommendations; UI dropdowns must display "知识库" / "Knowledge".
  const ALLOWED_STORED_CATEGORY_LINE = /^\s*(?:"忆庭",|research_editing:\s*\[\["忆庭"\], \["知识沉淀"\]\],|label:\s*c\s*===\s*"忆庭"\s*\?\s*\(en\s*\?\s*"Knowledge"\s*:\s*"知识库"\)\s*:\s*c,)\s*$/;

  const legacyHits = [];
  for (const file of [
    ...marketUiFiles,
    join(marketPluginDir, "src", "contract.ts"),
  ]) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, idx) => {
      if (legacyPattern.test(line)) {
        legacyHits.push(`${file}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  const marketManifest = JSON.parse(readFileSync(join(marketPluginDir, "plugin.json"), "utf8"));
  for (const field of [marketManifest.name ?? "", marketManifest.ui?.title ?? "", marketManifest.description ?? ""]) {
    if (legacyPattern.test(field)) {
      legacyHits.push(`plugins/system/market/plugin.json: ${field}`);
    }
  }
  const evalPluginDir = resolve(marketPluginDir, "..", "evaluation");
  for (const rel of ["src/contract.ts", "src/market-assessment-subject.ts", "src/market-local-evaluation.ts"]) {
    const full = join(evalPluginDir, rel);
    const lines = readFileSync(full, "utf8").split("\n");
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) return;
      if (legacyPattern.test(line)) {
        legacyHits.push(`${full}:${idx + 1}: ${trimmed}`);
      }
    });
  }
  for (const file of evalUiFiles) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, idx) => {
      if (legacyPattern.test(line) && !ALLOWED_STORED_CATEGORY_LINE.test(line)) {
        legacyHits.push(`${file}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(legacyHits, [], `Found legacy module names:\n${legacyHits.join("\n")}`);

  // Confirm evaluation category dropdowns map stored "忆庭" -> "知识库" / "Knowledge"
  for (const evalComp of ["MarketLocalEvaluationPanel.tsx", "ScenarioLibraryTab.tsx"]) {
    const src = readFileSync(join(evalUiSrcDir, "components", evalComp), "utf8");
    assert.match(
      src,
      /label:\s*c\s*===\s*"忆庭"\s*\?\s*\(en\s*\?\s*"Knowledge"\s*:\s*"知识库"\)\s*:\s*c/,
      `${evalComp} must map stored "忆庭" category to visible "知识库" / "Knowledge" label`,
    );
  }

  for (const i18nPath of [join(uiSrcDir, "i18n.ts"), join(evalUiSrcDir, "i18n.ts")]) {
    const src = readFileSync(i18nPath, "utf8");
    const enHits = [];
    for (const m of src.matchAll(/\ben:\s*"([^"]*)"/g)) {
      if (/[\u4e00-\u9fff]/.test(m[1])) {
        enHits.push(`${i18nPath}: en="${m[1]}"`);
      }
    }
    assert.deepEqual(enHits, [], `Found Chinese chars in EN i18n values:\n${enHits.join("\n")}`);
  }

  const i18nSrc = readFileSync(join(uiSrcDir, "i18n.ts"), "utf8");
  const registeredKeys = new Set([...i18nSrc.matchAll(/^\s*"(path\.[a-zA-Z0-9_.-]+)":/gm)].map((m) => m[1]));
  const missingKeys = [];
  for (const file of walkFiles(uiSrcDir, (f) => /\.(ts|tsx)$/.test(f))) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/\bpt\(\s*"(path\.[a-zA-Z0-9_.-]+)"/g)) {
      if (!registeredKeys.has(m[1])) {
        missingKeys.push(`${file}: missing key ${m[1]}`);
      }
    }
  }
  assert.deepEqual(missingKeys, [], `Missing i18n keys:\n${missingKeys.join("\n")}`);

  const css = readFileSync(join(uiSrcDir, "components", "market.css"), "utf8");
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, "market.css must contain zero hardcoded hex colors");
  assert.doesNotMatch(css, /\btransition\s*:\s*all\b/i, "market.css must not use transition: all");
});
