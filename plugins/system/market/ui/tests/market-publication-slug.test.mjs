import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidHikooId } from "@hikoo-core/ai-law-contracts";
import { slugifyHikooId, validateHikooIdInput } from "@hikoo-core/ai-weaver-ui";
import { MARKET_PUBLICATION_SLUG_OPTS } from "../src/market-model.ts";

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
