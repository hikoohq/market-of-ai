import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const uiRoot = fileURLToPath(new URL("..", import.meta.url));
const nodeModules = fileURLToPath(new URL("../../node_modules", import.meta.url));

const bundle = await build({
  stdin: {
    contents: [
      'import { createElement } from "react";',
      'import { renderToStaticMarkup } from "react-dom/server";',
      'import { DEFAULT_UI_PREFERENCES } from "@hikoo-core/ai-law-contracts";',
      'import { UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";',
      'export { compareVersion } from "@hikoo-plugins/system-shared/browser";',
      'export { mergeDiscoverCatalog, buildInstalledEntries, findInstalledEntryByFocusId, resolveInstalledFocusMatch, matchesInstalledStatusFilter, discoverCardBadge, isPluginMutable, isOfflineVerifyInstallable, isRequiresMarketError, applyInstallRequiresMarket, uninstallRuntimePlugin, uninstallAdoptedResource, classifyInventoryPlugin, fineTypeToGroup, resolveOfficialKeyStatus } from "./src/plugin-inventory.ts";',
      'export { isManagementDeniedError } from "./src/usePluginInventory.ts";',
      'export { sanitizeMarketPreviewPlaceholders } from "./src/market-model.ts";',
      'export { buildMajorGroupOptions, buildFineTypeOptions, filterCatalogItems } from "./src/components/market-catalog-filter.ts";',
      'import { renderDiscoverCardComposition } from "./src/components/MarketBrowsePanel.tsx";',
      'import { MarketCatalogList, resolveCardStatus } from "./src/components/MarketCatalogList.tsx";',
      'import { MarketAdopted } from "./src/components/MarketAdopted.tsx";',
      'import { PluginDetailPanel, BundledPluginDetail } from "./src/components/BundledPluginDetail.tsx";',
      'import { PluginVerifyCard } from "./src/components/PluginVerifyCard.tsx";',
      'export { classifyActiveUpgradeItems, describeProtectedLocalFields, formatTextDiffRegionHint, MarketUpgradeDiffSection, summarizeTextDiffRegion } from "./src/components/MarketUpgradeDiffSection.tsx";',
      'function makeBridge() {',
      '  return {',
      '    invoke: async () => undefined,',
      '    onEvent: () => () => undefined,',
      '    getPreferences: async () => DEFAULT_UI_PREFERENCES,',
      '    setPreferences: async () => DEFAULT_UI_PREFERENCES,',
      '    onPreferencesChange: () => () => undefined,',
      '  };',
      '}',
      'export function renderWithBridge(node) {',
      '  return renderToStaticMarkup(createElement(UiBridgeProvider, { bridge: makeBridge(), scrollbars: "native" }, node));',
      '}',
      'export { createElement, renderDiscoverCardComposition, MarketCatalogList, resolveCardStatus, MarketAdopted, PluginDetailPanel, BundledPluginDetail, PluginVerifyCard };',
    ].join("\n"),
    resolveDir: uiRoot,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire("file:///");' },
  jsx: "automatic",
  write: false,
  nodePaths: [nodeModules],
  alias: {
    react: `${nodeModules}/react`,
    "react-dom": `${nodeModules}/react-dom`,
  },
  define: { "process.env.NODE_ENV": '"production"' },
});

const mod = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

const sampleInventory = {
  officialKeyConfigured: true,
  officialKeyFingerprint: "abcdef0123456789",
  platformTarget: "darwin-arm64",
  trustedPublishers: [{ pluginId: "thirdparty.demo.helper", fingerprint: "1234567890abcdef" }],
  plugins: [
    {
      id: "hikoo.market",
      name: "插件与市场中心",
      kind: "composite",
      description: "Unified plugins and marketplace center.",
      capabilities: ["market"],
      source: "installed",
      publisher: "official",
      activeVersion: "0.1.9",
      activeTarget: "any",
      signatureStatus: "verified",
      state: "running",
      enabled: true,
      versions: [
        { version: "0.1.9", target: "any", sha256: "a".repeat(64), compatible: true, active: true },
        { version: "0.1.8", target: "any", sha256: "b".repeat(64), compatible: true, active: false },
      ],
    },
    {
      id: "hikoo.channel-telegram",
      name: "Telegram 渠道",
      kind: "capability",
      description: "Official Telegram messaging channel.",
      capabilities: ["channel.provider"],
      source: "available",
      publisher: "official",
      activeVersion: "0.2.0",
      signatureStatus: "bundled",
      state: "available",
      enabled: false,
      versions: [{ version: "0.2.0", target: "any", sha256: "c".repeat(64), compatible: true, active: false }],
    },
    {
      id: "hikoo.channel-slack",
      name: "Slack 渠道",
      kind: "capability",
      description: "App-bundled Slack messaging channel.",
      capabilities: ["channel.provider"],
      source: "bundled",
      publisher: "official",
      activeVersion: "0.2.0",
      signatureStatus: "bundled",
      state: "running",
      enabled: true,
      versions: [{ version: "0.2.0", target: "any", sha256: "f".repeat(64), compatible: true, active: true }],
    },
    {
      id: "vortex.adapter.claude-code-cli",
      name: "Claude Code CLI",
      kind: "harness-adapter",
      description: "Claude Code CLI adapter.",
      capabilities: ["harness.adapter"],
      source: "installed",
      publisher: "official",
      activeVersion: "1.1.0-rc.2",
      activeTarget: "any",
      signatureStatus: "verified",
      state: "load-error",
      enabled: true,
      error: "Binary not executable",
      versions: [{ version: "1.1.0-rc.2", target: "any", sha256: "d".repeat(64), compatible: true, active: true }],
    },
    {
      id: "thirdparty.demo.helper",
      name: "Demo Helper",
      kind: "capability",
      description: "Trusted third-party helper plugin.",
      capabilities: ["demo.helper"],
      source: "installed",
      publisher: "trusted",
      activeVersion: "1.0.0",
      activeTarget: "any",
      signatureStatus: "verified",
      state: "running",
      enabled: true,
      versions: [{ version: "1.0.0", target: "any", sha256: "e".repeat(64), compatible: true, active: true }],
    },
  ],
};

const sampleOnlineCatalog = {
  catalog_revision: 12,
  taxonomy: { officialCategories: ["秘书"] },
  releases: [],
  rollbacks: [],
  items: [
    {
      id: "channels/telegram",
      version: "0.2.0",
      commit_sha: "1".repeat(40),
      content_sha256: "2".repeat(64),
      dependency_lock: [],
      type: "channel",
      market_group: "extensions",
      name: "Telegram 外部渠道",
      summary: "连接 Telegram 机器人。",
      source: "official",
      owner_github: "official",
    },
    {
      id: "harness-adapters/claude-code-cli",
      version: "1.1.0-rc.10",
      commit_sha: "3".repeat(40),
      content_sha256: "4".repeat(64),
      dependency_lock: [],
      type: "harness_adapter",
      market_group: "extensions",
      name: "Claude Code CLI 适配器",
      summary: "官方 Claude Code 引擎适配。",
      source: "official",
      owner_github: "official",
    },
    {
      id: "secretary-templates/neko-secretary",
      version: "1.0.0",
      commit_sha: "5".repeat(40),
      content_sha256: "6".repeat(64),
      dependency_lock: [],
      type: "secretary_template",
      market_group: "people",
      name: "旗舰研发秘书猫猫",
      summary: "负责研发项目组总控与巡检。",
      source: "official",
      owner_github: "official",
      card_profile: {
        kind: "secretary_template",
        identity_id: "identity-templates/neko",
        identity_name: "猫猫",
        has_soul: true,
        has_memory_template: true,
        soul_title: "冷静克制的研发总控秘书",
        soul_summary: "先对齐边界与验收口径，再驱动团队并行落地。",
        guidelines: ["先验真后汇报", "不越权推仓", "保持简明直接"],
      },
    },
    {
      id: "skills/code-review",
      version: "1.0.0",
      commit_sha: "7".repeat(40),
      content_sha256: "8".repeat(64),
      dependency_lock: [],
      type: "skill",
      market_group: "gear",
      name: "Code Review",
      summary: "Systematic code review checklist.",
      source: "official",
      owner_github: "official",
    },
  ],
};

test("mergeDiscoverCatalog deduplicates online entries, uses shared SemVer, and never mislabels third-party installed plugins as bundled", () => {
  const merged = mod.mergeDiscoverCatalog(sampleOnlineCatalog, sampleInventory);
  assert.ok(merged);
  // 4 online + 3 unclaimed runtime plugins (hikoo.market, hikoo.channel-slack, thirdparty.demo.helper); telegram & claude merged in place.
  assert.equal(merged.items.length, 7);

  const telegram = merged.items.find((row) => row.id === "channels/telegram");
  assert.equal(telegram?.runtimePlugin?.id, "hikoo.channel-telegram");
  assert.equal(telegram?.isShippedBundled, true);

  // SemVer prerelease: 1.1.0-rc.10 > 1.1.0-rc.2 via shared compareVersion.
  assert.ok(mod.compareVersion("1.1.0-rc.10", "1.1.0-rc.2") > 0);
  const claude = merged.items.find((row) => row.id === "harness-adapters/claude-code-cli");
  assert.equal(claude?.runtimePlugin?.id, "vortex.adapter.claude-code-cli");
  assert.equal(claude?.isShippedBundled, false);
  assert.equal(claude?.local_status, "updatable");

  const slack = merged.items.find((row) => row.id === "runtime:hikoo.channel-slack");
  assert.equal(slack?.originKind, "runtime");
  assert.equal(slack?.isShippedBundled, true);
  assert.equal(mod.discoverCardBadge(slack, false), "随应用提供");

  const thirdParty = merged.items.find((row) => row.id === "runtime:thirdparty.demo.helper");
  assert.equal(thirdParty?.originKind, "runtime");
  assert.equal(thirdParty?.isShippedBundled, false);
  assert.equal(mod.discoverCardBadge(thirdParty, false), "本机已装");
  assert.equal(mod.discoverCardBadge(thirdParty, true), "Installed locally");

  // Filtering source=bundled must include bundled/available only, never third-party installed plugins.
  const bundledOnly = mod.filterCatalogItems(merged.items, { query: "", values: { source: ["bundled"] } });
  assert.equal(bundledOnly.some((row) => row.id === "runtime:hikoo.channel-slack"), true);
  assert.equal(bundledOnly.some((row) => row.id === "channels/telegram"), true);
  assert.equal(bundledOnly.some((row) => row.id === "runtime:thirdparty.demo.helper"), false);

  // 3 major groups + fine types + SOUL keyword search.
  const groupOpts = mod.buildMajorGroupOptions(merged.items, { query: "", values: {} }, false);
  assert.deepEqual(groupOpts.map((g) => g.value), ["extensions", "tools", "templates"]);

  const extTypes = mod.buildFineTypeOptions(merged.items, { query: "", values: { group: ["extensions"] } }, false);
  assert.deepEqual(extTypes.map((t) => t.value), ["system_plugin", "channel", "harness_adapter"]);

  const soulMatches = mod.filterCatalogItems(merged.items, { query: "不越权推仓", values: {} });
  assert.deepEqual(soulMatches.map((i) => i.id), ["secretary-templates/neko-secretary"]);

  // A catalog refresh brings new row objects, so their new text is searched.
  const renamed = merged.items.map((row) => ({ ...row, name: `${row.name} 新名称` }));
  assert.equal(mod.filterCatalogItems(merged.items, { query: "新名称", values: {} }).length, 0);
  assert.equal(mod.filterCatalogItems(renamed, { query: "新名称", values: {} }).length, renamed.length);
});

test("Discover card renders secretary SOUL.md persona, anti-squeeze card header markup, and deduplicated runtime badges", () => {
  const runtimeAvailableChannel = {
    id: "hikoo.channel-dingtalk",
    name: "hikoo.channel-dingtalk",
    kind: "capability",
    description: "Shipped DingTalk channel ready to install.",
    capabilities: ["channel.provider"],
    source: "available",
    publisher: "official",
    activeVersion: "0.1.0",
    signatureStatus: "bundled",
    state: "available",
    enabled: false,
    versions: [{ version: "0.1.0", target: "any", sha256: "9".repeat(64), compatible: true, active: false }],
  };
  const extendedInventory = {
    ...sampleInventory,
    plugins: [...sampleInventory.plugins, runtimeAvailableChannel],
  };
  const merged = mod.mergeDiscoverCatalog(sampleOnlineCatalog, extendedInventory);

  // Deduplication: available bundled runtime plugin uses status "内置 · 待安装" and omits redundant "随应用提供" badge.
  const dingtalk = merged.items.find((row) => row.id === "runtime:hikoo.channel-dingtalk");
  assert.ok(dingtalk);
  assert.equal(mod.discoverCardBadge(dingtalk, false), undefined);
  assert.equal(mod.discoverCardBadge(dingtalk, true), undefined);

  // Online official item matched to an available bundled plugin keeps "官方"/"Official" without repeating "随壳"/"Bundled".
  const telegram = merged.items.find((row) => row.id === "channels/telegram");
  assert.ok(telegram);
  assert.equal(mod.discoverCardBadge(telegram, false), "官方");
  assert.equal(mod.discoverCardBadge(telegram, true), "Official");

  // Installed official runtime plugin shows concise "官方" / "Official" alongside its runtime status pill.
  const market = merged.items.find((row) => row.id === "runtime:hikoo.market");
  assert.ok(market);
  assert.equal(mod.discoverCardBadge(market, false), "官方");
  assert.equal(mod.discoverCardBadge(market, true), "Official");

  const html = mod.renderWithBridge(
    mod.createElement(mod.MarketCatalogList, {
      title: "发现插件与市场",
      catalog: merged,
      loading: false,
      error: "",
      quickField: "type",
      onRefresh: () => {},
      onOpen: () => {},
      cardComposition: mod.renderDiscoverCardComposition,
    }),
  );
  assert.equal(html.includes("扩展插件"), true);
  assert.equal(html.includes("工具能力"), true);
  assert.equal(html.includes("角色与配置模板"), true);
  assert.equal(html.includes("系统功能插件"), true);
  assert.equal(html.includes("冷静克制的研发总控秘书"), true);
  assert.equal(html.includes("先对齐边界与验收口径，再驱动团队并行落地。"), true);
  assert.equal(html.includes("先验真后汇报"), true);
  assert.equal(html.includes("内置 · 待安装"), true);
  assert.equal(html.includes("本机已装"), true);
  assert.equal(html.includes("market-discover-card"), true);
  assert.equal(html.includes("market-card-meta-line"), true);
  assert.equal(html.includes("market-card-meta-ver"), true);
  // Ensure the runtime available DingTalk card does not duplicate "随应用提供" as a second badge next to "内置 · 待安装".
  const dingtalkSliceStart = html.indexOf('data-card-key="runtime:hikoo.channel-dingtalk"');
  assert.ok(dingtalkSliceStart >= 0);
  const dingtalkCardHtml = html.slice(dingtalkSliceStart, html.indexOf("</article>", dingtalkSliceStart));
  assert.equal(dingtalkCardHtml.includes("内置 · 待安装"), true);
  assert.equal(dingtalkCardHtml.includes("paper-card-badge"), false);
});

test("Installed view resolves typed focus keys, reports cross-type bare ID collisions as ambiguous, and counts updatable error plugins consistently", () => {
  const copies = [
    {
      type: "skill",
      localId: "audit",
      name: "Audit Skill",
      base: { id: "skills/audit", version: "1.0.0", commit: "7".repeat(40) },
    },
    {
      type: "mcp",
      localId: "audit",
      name: "Audit MCP",
      base: { id: "mcps/audit", version: "1.0.0", commit: "8".repeat(40) },
    },
  ];
  const entries = mod.buildInstalledEntries(sampleInventory, copies, sampleOnlineCatalog.items, []);
  // available plugin (hikoo.channel-telegram) is excluded; 4 runtime + 2 adopted remain.
  assert.equal(entries.length, 6);

  // Bare colliding ID must return ambiguous instead of silently focusing the wrong type.
  const bareMatch = mod.resolveInstalledFocusMatch(entries, "audit");
  assert.equal(bareMatch.kind, "ambiguous");
  assert.equal(bareMatch.matches.length, 2);
  assert.equal(mod.findInstalledEntryByFocusId(entries, "audit"), undefined);

  // Typed keys resolve unambiguously.
  assert.equal(mod.findInstalledEntryByFocusId(entries, "adopted:mcp/audit")?.key, "adopted:mcp/audit");
  assert.equal(mod.findInstalledEntryByFocusId(entries, "adopted:skill/audit")?.key, "adopted:skill/audit");
  assert.equal(mod.findInstalledEntryByFocusId(entries, "plugin:hikoo.market")?.key, "plugin:hikoo.market");

  // Error plugin with newer online version must match both "error" and "updatable" status filters.
  const claude = mod.findInstalledEntryByFocusId(entries, "vortex.adapter.claude-code-cli");
  assert.equal(claude?.hasError, true);
  assert.equal(claude?.hasUpdate, true);
  assert.equal(mod.matchesInstalledStatusFilter(claude, "error"), true);
  assert.equal(mod.matchesInstalledStatusFilter(claude, "updatable"), true);
  assert.equal(mod.matchesInstalledStatusFilter(claude, "running"), false);

  // Render Installed view with hikoo.market focused: core protection disables toggle/uninstall while keeping rollback active.
  const marketHtml = mod.renderWithBridge(
    mod.createElement(mod.MarketAdopted, {
      adopted: { copies, loading: false, error: "", reload: async () => {} },
      inventory: sampleInventory,
      catalogItems: sampleOnlineCatalog.items,
      managementAvailable: true,
      focusRequest: { itemId: "plugin:hikoo.market", seq: 1 },
      busy: false,
      onApplied: () => {},
      onBusy: () => {},
      onMarket: () => {},
    }),
  );
  assert.equal(marketHtml.includes("离线签名包导入"), true);
  assert.equal(marketHtml.includes("信任公钥 (1)"), true);
  assert.equal(marketHtml.includes("不可停用或卸载"), true);
  assert.equal(marketHtml.includes("回滚到此版"), true);
  assert.match(marketHtml, /data-action="installed-plugin-toggle"[^>]*disabled=""|disabled=""[^>]*data-action="installed-plugin-toggle"/);
  assert.match(marketHtml, /data-action="installed-plugin-uninstall"[^>]*disabled=""|disabled=""[^>]*data-action="installed-plugin-uninstall"/);
});

test("PluginDetailPanel enforces source-based mutability and hikoo.market core uninstall guard blocks RPC calls", async () => {
  // 1) source === "bundled": read-only notice, no toggle/uninstall/rollback controls.
  const bundledSlack = sampleInventory.plugins[2];
  assert.equal(mod.isPluginMutable(bundledSlack), false);
  const bundledHtml = mod.renderWithBridge(
    mod.createElement(mod.PluginDetailPanel, {
      plugin: bundledSlack,
      managementAvailable: true,
      onBusy: () => {},
      onChanged: () => {},
    }),
  );
  assert.equal(bundledHtml.includes("随应用本体直接加载"), true);
  assert.equal(bundledHtml.includes('data-action="installed-plugin-uninstall"'), false);
  assert.equal(bundledHtml.includes('data-action="installed-plugin-toggle"'), false);
  assert.equal(bundledHtml.includes('data-action="installed-plugin-rollback"'), false);

  // 2) source === "available": one-click install button.
  const availHtml = mod.renderWithBridge(
    mod.createElement(mod.BundledPluginDetail, {
      plugin: sampleInventory.plugins[1],
      managementAvailable: true,
      onBusy: () => {},
      onChanged: () => {},
    }),
  );
  assert.equal(availHtml.includes("一键安装内置插件"), true);

  // 3) Behavioral RPC guard: uninstallRuntimePlugin refuses hikoo.market with 0 RPC calls.
  const calls = [];
  const spyBridge = {
    invoke: async (method, payload) => {
      calls.push({ method, payload });
      return undefined;
    },
  };
  await assert.rejects(
    () => mod.uninstallRuntimePlugin(spyBridge, "hikoo.market", false),
    /不可停用或卸载/,
  );
  assert.equal(calls.length, 0);

  // 4) uninstallAdoptedResource preserves alreadyMissing / receiptPending / dataPreserved=false semantics.
  const uninstallRes = await mod.uninstallAdoptedResource(
    {
      invoke: async () => ({
        removed: true,
        type: "identity_template",
        localId: "neko",
        dataPreserved: false,
        receiptPending: true,
      }),
    },
    "identity_template",
    "neko",
    { removeBrowsers: true },
  );
  assert.deepEqual(uninstallRes, {
    removed: true,
    type: "identity_template",
    localId: "neko",
    dataPreserved: false,
    receiptPending: true,
  });
});

test("isManagementDeniedError classifies structured Vortex error codes regardless of localized message", () => {
  assert.equal(mod.isManagementDeniedError({ code: "FORBIDDEN", message: "当前页面无权管理插件" }), true);
  assert.equal(mod.isManagementDeniedError({ vortexCode: "NOT_SUPPORTED", message: "独立窗口不支持" }), true);
  assert.equal(mod.isManagementDeniedError({ data: { code: "FORBIDDEN" } }), true);
  assert.equal(mod.isManagementDeniedError({ code: "UNAVAILABLE", message: "Forbidden proxy timeout" }), false);
});

test("PluginVerifyCard distinguishes untrusted keys from invalid signatures, localizes missing signatures, and blocks offline trust CTA for community.*", () => {
  // 1) Third-party untrusted key: shows "待信任公钥后验证" (NOT "无效") + exposes trust CTA.
  const thirdPartyHtml = mod.renderWithBridge(
    mod.createElement(mod.PluginVerifyCard, {
      result: {
        ok: false,
        sourceKind: "local",
        sourceValid: true,
        signature: {
          pluginId: "thirdparty.demo.inspector",
          version: "0.3.0",
          target: "any",
          sha256: "e".repeat(64),
          signature: "sig",
        },
        trustStatus: "untrusted",
        signatureValid: false,
        digestStatus: "matched",
        reasons: ["No approved publisher key for thirdparty.demo.inspector."],
      },
      onTrustPublisher: () => {},
    }),
  );
  assert.equal(thirdPartyHtml.includes("待信任公钥后验证"), true);
  assert.equal(thirdPartyHtml.includes(">无效<"), false);
  assert.equal(thirdPartyHtml.includes("尚未信任该发布者的 Ed25519 公钥"), true);
  assert.equal(thirdPartyHtml.includes("No approved publisher key"), false);
  assert.equal(thirdPartyHtml.includes('data-action="verify-open-trust"'), true);

  // 2) Community plugin untrusted key: does NOT expose offline trust drawer CTA; guides to online Discover.
  const communityHtml = mod.renderWithBridge(
    mod.createElement(mod.PluginVerifyCard, {
      result: {
        ok: false,
        sourceKind: "local",
        sourceValid: true,
        signature: {
          pluginId: "community.acme.relay",
          version: "0.3.0",
          target: "any",
          sha256: "e".repeat(64),
          signature: "sig",
        },
        trustStatus: "untrusted",
        signatureValid: false,
        digestStatus: "matched",
        reasons: ["Community plugins cannot be installed offline."],
      },
      onTrustPublisher: () => {},
    }),
  );
  assert.equal(communityHtml.includes('data-action="verify-open-trust"'), false);
  assert.equal(communityHtml.includes("在线「发现」市场"), true);

  // 3) Missing signature in zh-CN: localized message, no raw English "Release signature is missing."
  const missingSigHtml = mod.renderWithBridge(
    mod.createElement(mod.PluginVerifyCard, {
      result: {
        ok: false,
        sourceKind: "local",
        sourceValid: true,
        signatureMissing: true,
        signatureError: "Release signature is missing.",
        digestStatus: "skipped",
        reasons: ["Release signature is missing."],
      },
    }),
  );
  assert.equal(missingSigHtml.includes("缺少发布签名文件"), true);
  assert.equal(missingSigHtml.includes("Release signature is missing."), false);
});

test("resolveCardStatus marks alternate-copy installs distinctly from canonical ID installs (P1-5)", () => {
  const merged = mod.mergeDiscoverCatalog(
    {
      ...sampleOnlineCatalog,
      items: [{
        id: "skills/release-handoff", version: "1.0.0", commit_sha: "a".repeat(40), content_sha256: "b".repeat(64),
        dependency_lock: [], type: "skill", market_group: "tools", name: "发布交接", summary: "desc",
        source: "official", local_status: "installed", local_copies: 1,
      }],
    },
    undefined,
    [{ type: "skill", localId: "release-handoff-2", base: { id: "skills/release-handoff", version: "1.0.0", commit: "a".repeat(40) } }],
  );
  const altRow = merged.items[0];
  assert.deepEqual(mod.resolveCardStatus(altRow, true), { tone: "info", label: "Copy: release-handoff-2" });
  assert.deepEqual(mod.resolveCardStatus(altRow, false), { tone: "info", label: "已装副本：release-handoff-2" });
  assert.deepEqual(mod.resolveCardStatus({ ...altRow, local_copy_ids: ["release-handoff"] }, true), { tone: "ok", label: "Installed" });
});

test("M01/M03/M05: available bundled clears stale local_status, reinstall stays installable, and requiresMarket points to Discover", () => {
  // M01: uninstalled bundled official plugin with stale online local_status must be treated as not installed.
  const staleCatalog = {
    ...sampleOnlineCatalog,
    items: sampleOnlineCatalog.items.map((item) =>
      item.id === "channels/telegram" ? { ...item, local_status: "installed" } : item,
    ),
  };
  const merged = mod.mergeDiscoverCatalog(staleCatalog, sampleInventory);
  const telegram = merged?.items.find((row) => row.id === "channels/telegram");
  assert.equal(telegram?.local_status, undefined);
  assert.equal(
    mod.buildInstalledEntries(sampleInventory, [], staleCatalog.items, []).some((e) => e.id === "hikoo.channel-telegram"),
    false,
  );

  // M03: same-version reinstall of a broken plugin must not be blocked when verify reports ok:true.
  const reinstallVerify = {
    ok: true,
    sourceKind: "local",
    sourceValid: true,
    action: "reinstall",
    signature: { pluginId: "hikoo.demo", version: "1.0.0", target: "any", sha256: "a".repeat(64), signature: "sig" },
    digestStatus: "matched",
    reasons: [],
  };
  assert.equal(mod.isOfflineVerifyInstallable(reinstallVerify), true);

  // M05: trusted third-party adapter flagged requiresMarket:true is blocked offline and offers Discover CTA.
  const adapterVerify = {
    ok: false,
    requiresMarket: true,
    reason: "Install this plugin through Market of AI for its approved isolation policy.",
    sourceKind: "local",
    sourceValid: true,
    trustStatus: "trusted",
    signatureValid: true,
    signature: { pluginId: "vendor.custom.adapter", version: "1.0.0", target: "any", sha256: "b".repeat(64), signature: "sig" },
    digestStatus: "matched",
    reasons: ["Install this plugin through Market of AI for its approved isolation policy."],
  };
  assert.equal(mod.isOfflineVerifyInstallable(adapterVerify), false);
  assert.equal(mod.isRequiresMarketError({ code: "FORBIDDEN", details: { requiresMarket: true } }), true);
  assert.equal(mod.isRequiresMarketError({ code: "FORBIDDEN" }), false);

  const adapterHtml = mod.renderWithBridge(
    mod.createElement(mod.PluginVerifyCard, {
      result: adapterVerify,
      onTrustPublisher: () => {},
      onOpenMarket: () => {},
    }),
  );
  assert.equal(adapterHtml.includes('data-action="verify-open-market"'), true);
  assert.equal(adapterHtml.includes('data-action="verify-open-trust"'), false);
  assert.equal(adapterHtml.includes("前往发现市场安装"), true);

  // T4: HTTPS pending-download verifyResult updated in-place when install returns requiresMarket.
  const httpsPending = { ...reinstallVerify, sourceKind: "https", digestStatus: "pending-download", signature: adapterVerify.signature };
  assert.equal(mod.isOfflineVerifyInstallable(httpsPending), true);
  const blockedAfterInstall = mod.applyInstallRequiresMarket(httpsPending);
  assert.equal(mod.isOfflineVerifyInstallable(blockedAfterInstall), false);
  const httpsBlockedHtml = mod.renderWithBridge(mod.createElement(mod.PluginVerifyCard, { result: blockedAfterInstall, onOpenMarket: () => {} }));
  assert.equal(httpsBlockedHtml.includes('data-verify-ok="false"') && httpsBlockedHtml.includes('data-action="verify-open-market"'), true);
});

test("sanitizeMarketPreviewPlaceholders replaces {identity} in change diff fields and nested JSON without breaking dynamic-name badges", () => {
  const raw = {
    packages: [
      { id: "identity-templates/whale-high", type: "identity_template", name: "中肥鱼", targets: [{ kind: "identity", id: "whale-high" }] },
      {
        id: "group-templates/hikoo-backend",
        type: "group_template",
        name: "Hikoo-纯后端研发组（9席）",
        targets: [{ kind: "group-template", id: "hikoo-backend" }],
        groupSource: {
          members: [
            { id: "lead", name: "项目组负责{identity}", overrideName: "项目组负责{identity}", identity: "whale-high", identityHint: { name: "中肥鱼" } },
            { id: "judge-a", name: "常识裁判{identity} A", overrideName: "常识裁判{identity} A", identity: "whale-max", identityHint: { name: "大肥鱼" } },
          ],
          orgChart: { nodes: [{ id: "lead", label: "项目组负责{identity}" }] },
        },
      },
    ],
    changes: [
      {
        packageId: "group-templates/hikoo-backend",
        target: { kind: "group-template", id: "hikoo-backend" },
        action: "create",
        fields: [
          {
            path: "members",
            after: [
              { id: "lead", name: "项目组负责{identity}", overrideName: "项目组负责{identity}", identity: "whale-high", identityHint: { name: "中肥鱼" } },
              { id: "judge-a", name: "常识裁判{identity} A", overrideName: "常识裁判{identity} A", identity: "whale-max", identityHint: { name: "大肥鱼" } },
            ],
          },
          { path: "orgChart", after: { nodes: [{ id: "lead", label: "项目组负责{identity}" }] } },
        ],
      },
    ],
  };
  const sanitized = mod.sanitizeMarketPreviewPlaceholders(raw);
  const serializedChanges = JSON.stringify(sanitized.changes);
  assert.equal(serializedChanges.includes("{identity}"), false);
  assert.equal(sanitized.changes[0].fields[0].after[0].name, "项目组负责中肥鱼");
  assert.equal(sanitized.changes[0].fields[0].after[1].name, "常识裁判大肥鱼 A");
  assert.equal(sanitized.changes[0].fields[1].after.nodes[0].label, "项目组负责中肥鱼");
  assert.equal(sanitized.packages[1].groupSource.members[0].overrideName, "项目组负责{identity}");
});

test("resolveOfficialKeyStatus marks only whitelisted official keys as ok, false as unofficial, and omitted as unverified", () => {
  assert.deepEqual(
    mod.resolveOfficialKeyStatus({ officialKeyConfigured: true, officialKeyTrusted: true }, false),
    { state: "official", tone: "ok", label: "已配置官方公钥" },
  );
  assert.deepEqual(
    mod.resolveOfficialKeyStatus({ officialKeyConfigured: true, officialKeyTrusted: false }, false),
    { state: "unofficial", tone: "waiting", label: "非官方构建公钥" },
  );
  assert.deepEqual(
    mod.resolveOfficialKeyStatus({ officialKeyConfigured: true, officialKeyTrusted: undefined }, true),
    { state: "unverified", tone: "waiting", label: "Unverified" },
  );
  assert.deepEqual(
    mod.resolveOfficialKeyStatus({ officialKeyConfigured: false, officialKeyTrusted: false }, false),
    { state: "missing", tone: "waiting", label: "未配置" },
  );
});

test("MarketUpgradeDiffSection aligns 3-way hunks, avoids fake expand, updates live choice counts, and hides raw secretary ID", () => {
  const baseDoc = ["l1", "l2", "l3", "l4", "base-rule", "t1", "t2", "t3", "t4"].join("\n");
  const localDoc = ["l1", "l2", "l3", "l4", "local-rule", "t1", "t2", "t3", "t4"].join("\n");
  const upstreamDoc = ["l1", "l2", "l3", "l4", "new-rule", "t1", "t2", "t3", "t4"].join("\n");
  const region = mod.summarizeTextDiffRegion(localDoc, upstreamDoc, baseDoc);
  assert.ok(region && region.canExpand && region.hiddenAbove === 2 && region.hiddenBelow === 2);
  assert.match(region.changedBase, /^… \(2\)\nl3\nl4\nbase-rule/);
  assert.match(region.changedBefore, /^… \(2\)\nl3\nl4\nlocal-rule/);
  assert.match(region.changedAfter, /^… \(2\)\nl3\nl4\nnew-rule/);
  assert.match(mod.formatTextDiffRegionHint(region, { expanded: false, canExpand: true, truncated: false, en: false }), /已折叠上方 2 行/);
  assert.equal(mod.formatTextDiffRegionHint(region, { expanded: true, canExpand: true, truncated: false, en: false }), "当前已展开全文");
  assert.equal(mod.formatTextDiffRegionHint(region, { expanded: true, canExpand: true, truncated: true, en: false }), "超出预览长度上限，仅展示前段内容");

  // Fully rewritten text with nothing folded must not render a no-op expand toggle.
  const noFold = mod.summarizeTextDiffRegion("A".repeat(420), "B".repeat(420));
  assert.ok(noFold && noFold.canExpand === false);

  // Single-line long text with trailing edit focuses near the diff and marks 64 Ki backend truncation.
  const longLine = mod.summarizeTextDiffRegion(`${"x".repeat(2500)}a`, `${"x".repeat(2500)}b`);
  assert.ok(longLine && longLine.canExpand && longLine.charFocused && longLine.changedBefore.endsWith("a"));
  const truncated = mod.summarizeTextDiffRegion(`${"x".repeat(65536)}\n…`, `${"x".repeat(65535)}y\n…`);
  assert.ok(truncated && truncated.truncated);

  const preview = {
    target: { id: "secretary-templates/lead-sec", type: "secretary_template" },
    upgrades: [{
      packageId: "secretary-templates/lead-sec", type: "secretary_template", name: "总控秘书", localId: "lead-sec",
      baseVersion: "1.0.0", targetVersion: "2.0.0", status: "conflicts",
      fields: [
        { id: "identity", path: "identity", kind: "conflict", base: "old-id", local: "local-id", upstream: "new-id", defaultChoice: null },
        { id: "bio", path: "bio", kind: "local", base: "orig", local: "my bio", upstream: "orig", defaultChoice: "keep-local" },
      ],
    }],
  };
  const resolvedHtml = mod.renderWithBridge(
    mod.createElement(mod.MarketUpgradeDiffSection, {
      preview,
      options: { choices: { "secretary-templates/lead-sec": { identity: "use-upstream", bio: "use-upstream" } } },
      onSelectChoice: () => {},
      secIdentityConflict: null,
      onlySecIdentityConflict: false,
      resolveIdentName: (id) => ({ "old-id": "旧身份", "local-id": "本机猫猫", "new-id": "新版圣女" })[id] ?? id,
      renderFieldValue: (v) => String(v ?? ""),
      en: false,
    }),
  );
  assert.match(resolvedHtml, /1 项冲突已决定/);
  assert.doesNotMatch(resolvedHtml, /1 项冲突待决定/);
  assert.match(resolvedHtml, /1 项将合入新版/);
  assert.doesNotMatch(resolvedHtml, /<code>local-id<\/code>|<code>new-id<\/code>/);
  assert.match(resolvedHtml, /本机受保护项/);
  assert.ok(mod.describeProtectedLocalFields("mcp", true).includes("credentials"));
});

test("M-01: MarketUpgradeDiffSection renders same-version secretary identity conflict for pending, keep-local, and up-to-date-with-conflict, while hiding plain up-to-date", () => {
  const conflictField = {
    id: "identity", path: "identity", kind: "conflict",
    base: "id-a", local: "id-b", upstream: "id-a", defaultChoice: null,
  };
  const sameVersionItem = {
    packageId: "secretary-templates/chief", type: "secretary_template", name: "主秘书", localId: "chief",
    baseVersion: "1.0.0", targetVersion: "1.0.0", status: "conflicts",
    fields: [conflictField],
  };

  // Primary fault capture: same-version unresolved conflict shows 1 pending & keep-local / use-upstream choices
  const pendingSummary = mod.classifyActiveUpgradeItems([sameVersionItem]);
  assert.equal(pendingSummary.activeUpgrades.length, 1);
  assert.equal(pendingSummary.pendingConflictCount, 1);
  const pendingHtml = mod.renderWithBridge(
    mod.createElement(mod.MarketUpgradeDiffSection, {
      preview: { target: { id: "secretary-templates/chief", type: "secretary_template" }, upgrades: [sameVersionItem] },
      options: {},
      onSelectChoice: () => {},
      secIdentityConflict: { packageId: "secretary-templates/chief", field: conflictField, localId: "id-b", upstreamId: "id-a", choice: null, resolvedLocalId: null },
      onlySecIdentityConflict: true,
      resolveIdentName: (id) => ({ "id-a": "身份A", "id-b": "身份B" })[id] ?? id,
      renderFieldValue: (v) => String(v ?? ""),
      en: false,
    }),
  );
  assert.match(pendingHtml, /保留本机/);
  assert.match(pendingHtml, /采纳所选/);
  assert.match(pendingHtml, /1 项冲突待决定/);

  // Boundary 1: after choosing keep-local even if status becomes up-to-date, conflict card stays visible so user can switch
  const keptOnUpToDate = mod.classifyActiveUpgradeItems(
    [{ ...sameVersionItem, status: "up-to-date" }],
    { "secretary-templates/chief": { identity: "keep-local" } },
  );
  assert.equal(keptOnUpToDate.activeUpgrades.length, 1);
  assert.equal(keptOnUpToDate.resolvedConflictCount, 1);

  // Boundary 2: plain up-to-date item without conflict fields remains hidden
  const plainUpToDate = mod.classifyActiveUpgradeItems([
    { ...sameVersionItem, status: "up-to-date", fields: [{ ...conflictField, kind: "local", defaultChoice: "keep-local" }] },
  ]);
  assert.equal(plainUpToDate.activeUpgrades.length, 0);
});
