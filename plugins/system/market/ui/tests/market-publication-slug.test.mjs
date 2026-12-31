import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidHikooId } from "@hikoo-core/ai-law-contracts";
import { slugifyHikooId, validateHikooIdInput } from "@hikoo-core/ai-weaver-ui";
import {
  MARKET_PUBLICATION_SLUG_OPTS,
  formatOmittedToolKind,
  formatOmittedToolReason,
  summarizeIdentityPublicationTools,
} from "../src/market-model.ts";
import {
  resolvePublicationAutoDefaultsPatch,
  resolvePublicationAutoSelectParams,
  resolvePublicationLicense,
} from "../src/market-validation.ts";

test("publication slug validation enforces 3–64 characters and rejects a trailing hyphen", () => {
  for (const [slug, expected] of [
    ["ab", "too_short"],
    ["abc-", "ends_with_hyphen"],
    ["abc", "ok"],
    ["a".repeat(64), "ok"],
    ["a".repeat(65), "too_long"],
  ]) {
    const result = validateHikooIdInput(slug, MARKET_PUBLICATION_SLUG_OPTS);
    assert.equal(result.code, expected, slug);
    assert.equal(result.valid, expected === "ok", slug);
  }
});

test("Chinese and short publication names produce deterministic legal slugs", () => {
  for (const name of ["市集投稿", "A", "AB", "a".repeat(65)]) {
    const slug = slugifyHikooId(name, MARKET_PUBLICATION_SLUG_OPTS);
    assert.ok(isValidHikooId(slug), name);
    assert.ok(slug.length >= 3, name);
    assert.ok(!slug.endsWith("-"), name);
    assert.equal(validateHikooIdInput(slug, MARKET_PUBLICATION_SLUG_OPTS).code, "ok", name);
    assert.equal(slugifyHikooId(name, MARKET_PUBLICATION_SLUG_OPTS), slug, name);
  }
});

test("summarizeIdentityPublicationTools surfaces included public tools, omitted reasons, and catalog unavailability", () => {
  const mixed = summarizeIdentityPublicationTools({
    form: { tools: [{ kind: "mcp", id: "playwright" }] },
    omittedTools: [
      { kind: "skill", id: "local-notes", reason: "local-only" },
      { kind: "mcp", id: "gone-mcp", reason: "missing" },
      { kind: "combination", id: "combo-a", reason: "conflict" },
    ],
  });
  assert.equal(mixed.visible, true);
  assert.equal(mixed.catalogUnavailable, false);
  assert.equal(mixed.included.length, 1);
  assert.equal(mixed.omitted.length, 3);
  assert.equal(formatOmittedToolKind("combination", false), "工具组合");
  assert.equal(formatOmittedToolKind("combination", true), "Combination");
  assert.equal(formatOmittedToolReason("missing", false), "本机缺失");
  assert.equal(formatOmittedToolReason("local-only", true), "Local-only or unmapped");
  assert.equal(formatOmittedToolReason("conflict", false), "挂载冲突");

  // Omitted-only or legacy empty draft boundaries
  const omittedOnly = summarizeIdentityPublicationTools({
    form: { tools: [] },
    omittedTools: [{ kind: "skill", id: "priv", reason: "local-only" }],
  });
  assert.equal(omittedOnly.visible, true);
  assert.equal(summarizeIdentityPublicationTools({ form: {} }).visible, false);

  // Catalog unavailable boundary remains distinct even with no tools or omitted rows
  const unavailable = summarizeIdentityPublicationTools({
    form: { tools: [] },
    toolCatalogUnavailable: true,
  });
  assert.equal(unavailable.visible, true);
  assert.equal(unavailable.catalogUnavailable, true);
  assert.equal(unavailable.omitted.length, 0);
});

test("M-09: reopening same skill localId preserves saved draft while explicit dir or new localId reselects", () => {
  assert.equal(
    resolvePublicationAutoSelectParams({
      mode: "skill",
      draftLocalId: "skill-a",
      hasValidSkillSelection: true,
      initialLocalId: "skill-a",
    }),
    null,
  );
  assert.deepEqual(
    resolvePublicationAutoSelectParams({
      mode: "skill",
      draftLocalId: "skill-a",
      hasValidSkillSelection: true,
      initialLocalId: "skill-a",
      initialSkillDir: "/tmp/reselected-skill",
    }),
    { directory: "/tmp/reselected-skill" },
  );
  assert.deepEqual(
    resolvePublicationAutoSelectParams({
      mode: "skill",
      draftLocalId: "skill-a",
      hasValidSkillSelection: true,
      initialLocalId: "skill-b",
    }),
    { localId: "skill-b" },
  );
});

test("D1-02: post-login defaults never dirty empty account draft or block claiming pre-login draft", () => {
  const taxonomy = { officialCategories: ["dev"], allowedLicenses: ["MIT", "Apache-2.0"] };
  assert.deepEqual(
    resolvePublicationAutoDefaultsPatch({
      canClaimPreloginDraft: true,
      draftLocalId: "",
      categories: [],
      sources: [],
      taxonomy,
    }),
    {},
  );
  assert.deepEqual(
    resolvePublicationAutoDefaultsPatch({
      canClaimPreloginDraft: false,
      draftLocalId: "",
      categories: [],
      sources: [],
      taxonomy,
    }),
    {},
  );
  assert.equal(
    resolvePublicationAutoSelectParams({
      mode: "identity",
      initialLocalId: "cat",
      canClaimPreloginDraft: true,
    }),
    null,
  );
  assert.equal(resolvePublicationLicense("", taxonomy), "MIT");
  assert.equal(resolvePublicationLicense("Apache-2.0", taxonomy), "Apache-2.0");
  assert.deepEqual(
    resolvePublicationAutoDefaultsPatch({
      canClaimPreloginDraft: false,
      draftLocalId: "cat",
      categories: [],
      sources: [{ id: "cat", userTags: ["dev", "private"] }],
      taxonomy,
    }),
    { categories: ["dev"] },
  );
});
