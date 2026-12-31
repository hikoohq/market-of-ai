import assert from "node:assert/strict";
import { test } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  findDiscoverBrowseTarget,
  formatMarketHarnessLabel,
  marketHashFocus,
  readBrowseFocus,
  readInstalledFocus,
  readMarketIntent,
} from "../src/market-intent.ts";
import { marketFilters, filterMarketItems, marketPin } from "../src/market-model.ts";

const pin = { id: "group-templates/solo-assistant-studio", version: "1.0.0", commit: "fd254a04ec9ed90aac806a6300038544fb2b52ed" };
const focus = { pageId: "market", tab: "market", itemId: pin.id, intentId: "first", intentVersion: pin.version, intentCommit: pin.commit };

test("cold hash and warm focus yield the same one-time key and exact package pin", () => {
  const cold = readMarketIntent(marketHashFocus("#embedded?" + new URLSearchParams(focus)));
  const warm = readMarketIntent(focus);
  assert.deepEqual(cold, { key: "first", pin });
  assert.deepEqual(cold, warm);
  assert.deepEqual(readMarketIntent({ ...focus, intentId: "second" }), { key: "second", pin });
  assert.deepEqual(readMarketIntent({ ...focus, intentId: undefined }), { key: JSON.stringify([pin.id, pin.version, pin.commit]), pin });
  assert.deepEqual(
    readMarketIntent({ ...focus, intentId: "bookmark:identity:1", returnPageId: "plugin-hikoo-path-of-ai" }),
    { key: "bookmark:identity:1", pin, returnPageId: "plugin-hikoo-path-of-ai" },
  );
});

test("navigation without a pin opens the market, incomplete pins identify the missing parameter", () => {
  assert.deepEqual(readMarketIntent({ tab: "market" }), { key: null });
  assert.equal(readMarketIntent({ ...focus, tab: "identities" }), null);
  assert.equal(readMarketIntent({ ...focus, pageId: "settings" }), null);
  assert.equal(readMarketIntent({ ...focus, pageId: "plugin-hikoo-path-of-ai" }), null);
  assert.equal(marketHashFocus("#other?tab=market"), null);
  for (const [field, parameter] of [["itemId","id"], ["intentVersion","version"], ["intentCommit","commit"]]) {
    const intent = readMarketIntent({ ...focus, [field]: "" });
    assert.equal(intent.pin, undefined);
    assert.match(intent.error, new RegExp(parameter));
  }
  assert.match(readMarketIntent({ ...focus, intentCommit: "abcd" }).error, /commit/);
});

test("market filters use registry metadata and preserve actual commit identity", () => {
  const group = { id: pin.id, name: "一人助理工作室", type: "group_template", version: pin.version, commit_sha: pin.commit,
    market_group: "people", source: "official", owner_github: "official", summary: "", tags: ["助理"], categories: ["协作管理", "秘书"] };
  const skill = { ...group, id: "skills/notes", name: "社区笔记", type: "skill", market_group: "gear", source: "community",
    owner_github: "notes-author", categories: ["知识沉淀"], tags: [] };
  const items = [group, skill];
  const filters = marketFilters({ items, taxonomy: { officialCategories: ["秘书", "协作管理", "知识沉淀"] } });
  assert.deepEqual(filters.find(f => f.id === "category").options.map(o => o.value), ["秘书", "协作管理", "知识沉淀"]);
  assert.deepEqual(filterMarketItems(items, { query: "notes-author", values: { source: ["community"], type: ["skill"] } }), [skill]);
  assert.deepEqual(filterMarketItems(items, { query: "助理", values: { group: ["people"], category: ["秘书"] } }), [group]);
  assert.deepEqual(filterMarketItems(items, { query: "", values: { tag: ["助理"], source: ["community"] } }), []);
  assert.deepEqual(marketPin(group), pin);
});

test("readInstalledFocus recognizes tab=installed|adopted with itemId and legacy settings/plugins payloads", () => {
  assert.deepEqual(readInstalledFocus({ pageId: "market", tab: "installed", itemId: "hikoo.channel-telegram" }), {
    itemId: "hikoo.channel-telegram",
  });
  assert.deepEqual(readInstalledFocus({ pageId: "market", tab: "adopted", itemId: "neko" }), {
    itemId: "neko",
  });
  assert.deepEqual(readInstalledFocus({ tab: "installed" }), {});
  assert.deepEqual(readInstalledFocus({ pageId: "settings", tab: "plugins", itemId: "vortex.adapter.codex" }), {
    itemId: "vortex.adapter.codex",
  });
  assert.deepEqual(
    readInstalledFocus(
      marketHashFocus(
        "#embedded?pageId=market&tab=installed&itemId=adopted%3Askill%2Fnotes&action=preview-upgrade&intentVersion=2.0.0&intentCommit=" + "a".repeat(40),
      ),
    ),
    {
      itemId: "adopted:skill/notes",
      action: "preview-upgrade",
      intentVersion: "2.0.0",
      intentCommit: "a".repeat(40),
    },
  );
  assert.equal(readInstalledFocus({ pageId: "market", tab: "market" }), null);
  assert.equal(readInstalledFocus({ pageId: "plugin-hikoo-path-of-ai", tab: "installed" }), null);
});

test("readBrowseFocus handles discover itemId deep-link without install-link error and matches native or runtime rows", () => {
  const browsePayload = { pageId: "market", tab: "market", itemId: "hikoo.channel-telegram" };
  assert.deepEqual(readBrowseFocus(browsePayload), { itemId: "hikoo.channel-telegram" });
  assert.deepEqual(readMarketIntent(browsePayload), { key: null });
  assert.deepEqual(
    readBrowseFocus(marketHashFocus("#embedded?pageId=market&tab=market&itemId=hikoo.channel-discord")),
    { itemId: "hikoo.channel-discord" },
  );
  assert.equal(readBrowseFocus(focus), null);
  assert.equal(readBrowseFocus({ pageId: "market", tab: "installed", itemId: "hikoo.channel-telegram" }), null);

  const onlineRow = {
    id: "channels/telegram",
    nativePluginId: "hikoo.channel-telegram",
    runtimePlugin: { id: "hikoo.channel-telegram" },
  };
  const standaloneRow = {
    id: "runtime:hikoo.channel-discord",
    nativePluginId: "hikoo.channel-discord",
    runtimePlugin: { id: "hikoo.channel-discord" },
  };
  const rows = [onlineRow, standaloneRow];
  assert.equal(findDiscoverBrowseTarget(rows, "hikoo.channel-telegram"), onlineRow);
  assert.equal(findDiscoverBrowseTarget(rows, "runtime:hikoo.channel-telegram"), onlineRow);
  assert.equal(findDiscoverBrowseTarget(rows, "channels/telegram"), onlineRow);
  assert.equal(findDiscoverBrowseTarget(rows, "hikoo.channel-discord"), standaloneRow);
  assert.equal(findDiscoverBrowseTarget(rows, "runtime:hikoo.channel-discord"), standaloneRow);
  assert.equal(findDiscoverBrowseTarget(rows, "runtime:"), undefined);
  assert.equal(findDiscoverBrowseTarget(rows, "missing"), undefined);
});

test("V18-57: readMarketIntent errors and MarketBrowsePanel harness labels localize cleanly in English", () => {
  const prev = i18n.get();
  try {
    i18n.set("en");
    const missing = readMarketIntent({ ...focus, intentVersion: "" });
    assert.ok(missing && "error" in missing);
    assert.match(missing.error, /Install link is missing version/i);
    assert.doesNotMatch(missing.error, /[\u4e00-\u9fff、。]/);

    const badCommit = readMarketIntent({ ...focus, intentCommit: "abcd" });
    assert.ok(badCommit && "error" in badCommit);
    assert.match(badCommit.error, /40-character Git commit/i);
    assert.doesNotMatch(badCommit.error, /[\u4e00-\u9fff、。]/);

    i18n.set("zh-CN");
    const zhMissing = readMarketIntent({ ...focus, intentVersion: "" });
    assert.ok(zhMissing && "error" in zhMissing);
    assert.match(zhMissing.error, /安装链接缺少 version/);

    assert.equal(formatMarketHarnessLabel("antigravity-desktop", true), "Antigravity Desktop");
    assert.equal(formatMarketHarnessLabel("antigravity-desktop", false), "Antigravity 桌面端");
    assert.equal(formatMarketHarnessLabel("codex-cli", true), "Codex CLI");
  } finally {
    i18n.set(prev);
  }
});
