import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import {
  formatGroupLeadFact,
  formatPluginDisableBlockedError,
  formatPluginRollbackBlockedError,
  formatPluginTargetLabel,
  formatTrustPublisherError,
  validateTrustedPublisherInput,
} from "../src/market-validation.ts";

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

test("F21-10 formatPluginRollbackBlockedError explains BUSY blockedReasons and recovery in ZH and EN", () => {
  const dirtyErr = { code: "BUSY", message: "blocked", details: { blockedReasons: ["dirty-view"] } };
  const zhDirty = formatPluginRollbackBlockedError(dirtyErr, "工作区", false);
  assert.ok(zhDirty);
  assert.match(zhDirty, /未保存草稿/);
  assert.match(zhDirty, /保存或放弃/);

  const enDirty = formatPluginRollbackBlockedError(dirtyErr, "Workspace", true);
  assert.ok(enDirty);
  assert.match(enDirty, /unsaved edits/i);
  assert.match(enDirty, /Save or discard/i);
  assert.doesNotMatch(enDirty, /[\u4e00-\u9fff]/);

  // Boundary 1: multiple reasons include each reason and recovery guidance
  const multiErr = { code: "BUSY", details: { blockedReasons: ["dirty-view", "active-turn"] } };
  const zhMulti = formatPluginRollbackBlockedError(multiErr, "聊天", false);
  assert.ok(zhMulti && /未保存草稿/.test(zhMulti) && /对话回合/.test(zhMulti));

  // Boundary 2: non-BUSY error or missing blockedReasons falls back to null
  assert.equal(formatPluginRollbackBlockedError({ code: "NOT_FOUND", message: "missing" }, "工作区", false), null);
  assert.equal(formatPluginRollbackBlockedError({ code: "BUSY", details: {} }, "工作区", false), null);
});

test("W25-D1-01 formatPluginDisableBlockedError formats dirty-view FAILED_PRECONDITION in ZH and EN", () => {
  const dirtyErr = {
    code: "FAILED_PRECONDITION",
    message: "dirty view",
    details: { pluginId: "hikoo.hand-of-ai", reason: "dirty-view" },
  };
  const zh = formatPluginDisableBlockedError(dirtyErr, "工具", false);
  assert.ok(zh && /未保存编辑/.test(zh) && /草稿/.test(zh));

  const en = formatPluginDisableBlockedError(dirtyErr, "Tools", true);
  assert.ok(en && /unsaved edits/i.test(en) && /draft/i.test(en));
  assert.doesNotMatch(en, /[\u4e00-\u9fff]/);

  // Boundary 1: 1-layer cause resolves cleanly; .data-wrapped error is ignored
  assert.ok(formatPluginDisableBlockedError({ cause: dirtyErr }, "工具", false));
  assert.equal(formatPluginDisableBlockedError({ data: dirtyErr }, "工具", false), null);

  // Boundary 2: unrelated error code or reason returns null
  assert.equal(
    formatPluginDisableBlockedError({ code: "FAILED_PRECONDITION", details: { reason: "other" } }, "工具", false),
    null,
  );
  assert.equal(
    formatPluginDisableBlockedError({ code: "INTERNAL", details: { reason: "dirty-view" } }, "工具", false),
    null,
  );
});
