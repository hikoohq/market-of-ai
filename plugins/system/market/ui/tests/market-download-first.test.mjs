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
      'import { MarketAdopted } from "./src/components/MarketAdopted.tsx";',
      'import { MarketCatalogList } from "./src/components/MarketCatalogList.tsx";',
      'import { MarketInstallPanel } from "./src/components/MarketInstallPanel.tsx";',
      'import { MarketBrowsePanel } from "./src/components/MarketBrowsePanel.tsx";',
      'export {',
      '  buildToolConsumerNavigatePayload,',
      '  describeSecretaryUninstallPreview,',
      '  formatToolConsumerKindLabel,',
      '  parseGroupIdentityInUseDetails,',
      '  parseSecretaryChannelConfirmationDetails,',
      '  parseSecretaryIdentityInUseDetails,',
      '  parseToolInUseDetails,',
      '} from "./src/secretary-uninstall-preview.ts";',
      'export const capturedSharedProps = [];',
      'function makeBridge(invokeImpl) {',
      '  return {',
      '    invoke: invokeImpl ?? (async () => undefined),',
      '    onEvent: () => () => undefined,',
      '    getPreferences: async () => DEFAULT_UI_PREFERENCES,',
      '    setPreferences: async () => DEFAULT_UI_PREFERENCES,',
      '    onPreferencesChange: () => () => undefined,',
      '  };',
      '}',
      'export function renderAdopted(props, invokeImpl) {',
      '  return renderToStaticMarkup(createElement(UiBridgeProvider, { bridge: makeBridge(invokeImpl), scrollbars: "native" }, createElement(MarketAdopted, props)));',
      '}',
      'export function renderCatalogList(props) {',
      '  return renderToStaticMarkup(createElement(UiBridgeProvider, { bridge: makeBridge(), scrollbars: "native" }, createElement(MarketCatalogList, props)));',
      '}',
      'export function renderInstallPanel(props, invokeImpl) {',
      '  capturedSharedProps.length = 0;',
      '  const html = renderToStaticMarkup(createElement(UiBridgeProvider, { bridge: makeBridge(invokeImpl), scrollbars: "native" }, createElement(MarketInstallPanel, props)));',
      '  return { html, sharedProps: capturedSharedProps.at(-1) };',
      '}',
      'export function renderBrowsePanel(props, invokeImpl) {',
      '  capturedSharedProps.length = 0;',
      '  const html = renderToStaticMarkup(createElement(UiBridgeProvider, { bridge: makeBridge(invokeImpl), scrollbars: "native" }, createElement(MarketBrowsePanel, props)));',
      '  return { html, sharedProps: capturedSharedProps.at(-1) };',
      '}',
      'export function renderNode(node, invokeImpl) {',
      '  return renderToStaticMarkup(createElement(UiBridgeProvider, { bridge: makeBridge(invokeImpl), scrollbars: "native" }, node));',
      '}',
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
  plugins: [
    {
      name: "spy-shared-market-install-panel",
      setup(buildApi) {
        buildApi.onLoad({ filter: /MarketInstallPanel\.tsx$/ }, async (args) => {
          const { readFile } = await import("node:fs/promises");
          const src = await readFile(args.path, "utf8");
          const patched = src.replace(
            "MarketInstallPanel as SharedMarketInstallPanel,",
            "MarketInstallPanel as _RealSharedMarketInstallPanel,",
          ) + "\nfunction SharedMarketInstallPanel(p: any) { (globalThis as any).__capturedSharedInstallProps?.push(p); return null; }\n";
          return { contents: patched, loader: "tsx" };
        });
      },
    },
  ],
  alias: {
    react: `${nodeModules}/react`,
    "react-dom": `${nodeModules}/react-dom`,
  },
  define: { "process.env.NODE_ENV": '"production"' },
});

const {
  renderAdopted,
  renderCatalogList,
  renderInstallPanel,
  renderBrowsePanel,
  renderNode,
  buildToolConsumerNavigatePayload,
  describeSecretaryUninstallPreview,
  formatToolConsumerKindLabel,
  parseGroupIdentityInUseDetails,
  parseSecretaryChannelConfirmationDetails,
  parseSecretaryIdentityInUseDetails,
  parseToolInUseDetails,
} = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

function withViewportWidth(width, fn) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  try {
    globalThis.window = {
      innerWidth: width,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
    };
    globalThis.document = {
      visibilityState: "visible",
      documentElement: { dataset: {} },
      addEventListener() {},
      removeEventListener() {},
    };
    return fn();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
}

test("MarketAdopted renders native-page actions, tabular version numbers, and supports local uninstall for all 6 non-plugin types", () => {
  const copies = [
    {
      type: "identity_template",
      localId: "neko",
      name: "猫猫",
      base: { id: "identity-templates/neko", version: "1.0.0", commit: "a".repeat(40) },
      update: { id: "identity-templates/neko", version: "1.0.1", commit: "b".repeat(40) },
    },
    {
      type: "group_template",
      localId: "flagship",
      name: "旗舰研发组",
      base: { id: "group-templates/flagship", version: "1.0.0", commit: "c".repeat(40) },
    },
    {
      type: "provider_preset",
      localId: "openrouter",
      name: "OpenRouter",
      base: { id: "provider-presets/openrouter", version: "1.0.0", commit: "d".repeat(40) },
    },
    {
      type: "secretary_template",
      localId: "assistant",
      name: "小秘书",
      base: { id: "secretary-templates/assistant", version: "1.0.0", commit: "e".repeat(40) },
    },
    {
      type: "mcp",
      localId: "audit",
      name: "社区审计 MCP",
      base: { id: "mcps/audit", version: "1.0.0", commit: "f".repeat(40) },
    },
  ];
  const baseProps = {
    adopted: { copies, loading: false, error: "", reload: async () => {} },
    busy: false,
    onPreview: () => {},
    onClose: () => {},
    onApplied: () => {},
    onBusy: () => {},
    onMarket: () => {},
  };

  const identityHtml = renderAdopted({ ...baseProps, selected: copies[0] });
  assert.equal(identityHtml.includes("mup-num"), false);
  assert.equal(identityHtml.includes("market-num"), true);
  assert.equal(identityHtml.includes("前往身份查看"), true);
  assert.equal(identityHtml.includes(">卸载<"), true);
  assert.equal(identityHtml.includes("v1.0.0"), true);
  assert.equal(identityHtml.includes("v1.0.1"), true);

  const templateHtml = renderAdopted({ ...baseProps, selected: copies[1] });
  assert.equal(templateHtml.includes("前往模板页查看"), true);
  assert.equal(templateHtml.includes(">卸载<"), true);

  const presetHtml = renderAdopted({ ...baseProps, selected: copies[2] });
  assert.equal(presetHtml.includes("前往网关查看"), true);
  assert.equal(presetHtml.includes(">卸载<"), true);

  const secretaryHtml = renderAdopted({ ...baseProps, selected: copies[3] });
  assert.equal(secretaryHtml.includes("前往秘书页查看"), true);
  assert.equal(secretaryHtml.includes(">卸载<"), true);

  const mcpHtml = renderAdopted({ ...baseProps, selected: copies[4] });
  assert.equal(mcpHtml.includes("前往工具查看"), true);
  assert.equal(mcpHtml.includes(">卸载<"), true);
});

test("MarketCatalogList renders a pinned mobile back-to-list bar at 390px and omits it on desktop", () => {
  const props = {
    title: "浏览市场",
    catalog: { items: [], releases: [], rollbacks: [], catalog_revision: 1, taxonomy: { version: "1.0.0", officialCategories: [], allowedLicenses: ["MIT"] } },
    loading: false,
    error: "",
    selectionKey: 1,
    selectedId: "group-templates/flagship",
    onRefresh: () => {},
    onOpen: () => {},
    onClearSelection: () => {},
    detail: "Detail content",
  };

  const mobileHtml = withViewportWidth(390, () => renderCatalogList(props));
  assert.equal(mobileHtml.includes("market-mobile-back"), true);
  assert.equal(mobileHtml.includes("返回列表"), true);

  const desktopHtml = withViewportWidth(1280, () => renderCatalogList(props));
  assert.equal(desktopHtml.includes("market-mobile-back"), false);
});

test("MarketInstallPanel passes onUninstallLocal for all package types, protects hikoo.market, and routes native handoff CTAs without settings/plugins", async () => {
  const captured = [];
  globalThis.__capturedSharedInstallProps = captured;
  const calls = [];
  const invokeImpl = async (method, payload) => {
    calls.push({ method, payload });
    return undefined;
  };

  try {
    const cases = [
      { id: "identity-templates/neko", type: "identity_template" },
      { id: "skills/example", type: "skill" },
      { id: "mcps/audit", type: "mcp" },
      { id: "group-templates/flagship", type: "group_template" },
      { id: "secretary-templates/assistant", type: "secretary_template" },
      { id: "provider-presets/anthropic", type: "provider_preset" },
      { id: "channels/demo", type: "channel" },
      { id: "harness-adapters/demo", type: "harness_adapter" },
    ];

    for (const item of cases) {
      captured.length = 0;
      renderInstallPanel({
        pin: { id: item.id, version: "1.0.0", commit: "a".repeat(40) },
        subjectMeta: { id: item.id, name: item.id, type: item.type },
        versions: [],
        active: true,
        onSelect: () => {},
        onCancel: () => {},
        onInstalled: () => {},
        onBusy: () => {},
      }, invokeImpl);
      const shared = captured.at(-1);
      assert.ok(shared, `expected SharedMarketInstallPanel props for ${item.type}`);
      assert.equal(typeof shared.onUninstallLocal, "function", `onUninstallLocal expected for ${item.type}`);
    }

    // Verify uninstall calls route to market.uninstall / throne.plugins.uninstall + forgetPlugin and protect hikoo.market.
    const latestShared = captured.at(-1);
    await latestShared.onUninstallLocal({ kind: "skill", id: "example" });
    await latestShared.onUninstallLocal({ kind: "identity", id: "neko" }, { removeBrowsers: true });
    await latestShared.onUninstallLocal({ kind: "secretary", id: "sec-1" });
    await latestShared.onUninstallLocal({ kind: "plugin", id: "hikoo.channel-telegram" });
    await assert.rejects(
      () => latestShared.onUninstallLocal({ kind: "plugin", id: "hikoo.market" }),
      /插件与市场|Plugins & Market/,
    );
    assert.deepEqual(calls, [
      { method: "market.uninstall", payload: { type: "skill", localId: "example" } },
      { method: "market.uninstall", payload: { type: "identity_template", localId: "neko", removeBrowsers: true } },
      { method: "market.uninstall", payload: { type: "secretary_template", localId: "sec-1" } },
      { method: "throne.plugins.uninstall", payload: { id: "hikoo.channel-telegram" } },
      { method: "market.adopted.forgetPlugin", payload: { pluginId: "hikoo.channel-telegram" } },
    ]);
    calls.length = 0;

    // Verify typed focus key conversion on onManageInstalled and non-throwing receiptPending uninstall.
    const managedTargets = [];
    captured.length = 0;
    renderInstallPanel({
      pin: { id: "mcps/audit", version: "1.0.0", commit: "a".repeat(40) },
      subjectMeta: { id: "mcps/audit", name: "Audit MCP", type: "mcp" },
      versions: [],
      active: true,
      onSelect: () => {},
      onCancel: () => {},
      onInstalled: () => {},
      onBusy: () => {},
      onManageInstalled: (itemId) => managedTargets.push(itemId),
    }, async (method, payload) => {
      calls.push({ method, payload });
      if (method === "market.uninstall") {
        return { removed: true, type: "mcp", localId: "audit", dataPreserved: true, receiptPending: true };
      }
      return undefined;
    });
    const mcpShared = captured.at(-1);
    mcpShared.onManageInstalled("audit");
    assert.deepEqual(managedTargets, ["adopted:mcp/audit"]);
    await mcpShared.onUninstallLocal({ kind: "mcp", id: "audit" });
    calls.length = 0;

    // Verify native page navigation targets and result handoff CTAs on an identity install panel.
    captured.length = 0;
    renderInstallPanel({
      pin: { id: "identity-templates/neko", version: "1.0.0", commit: "a".repeat(40) },
      subjectMeta: { id: "identity-templates/neko", name: "猫猫", type: "identity_template" },
      versions: [],
      active: true,
      onSelect: () => {},
      onCancel: () => {},
      onInstalled: () => {},
      onBusy: () => {},
    }, invokeImpl);
    const shared = captured.at(-1);
    assert.ok(shared);

    shared.onViewLocal({ kind: "identity", id: "neko" });
    shared.onViewLocal({ kind: "group-template", id: "flagship" });
    shared.onViewLocal({ kind: "secretary", id: "assistant" });
    shared.onViewLocal({ kind: "gateway", id: "anthropic" });
    shared.onViewLocal({ kind: "skill", id: "example" });
    shared.onViewLocal({ kind: "mcp", id: "audit" });
    shared.onViewLocal(
      { kind: "plugin", id: "community.trusted.webhook" },
      { id: "channels/community-trusted-webhook", type: "channel" },
    );
    shared.onViewLocal(
      { kind: "plugin", id: "vortex.adapter.demo" },
      { id: "harness-adapters/demo", type: "harness_adapter" },
    );

    // Fallback when onViewLocal is called with 1 arg (no pkg) for channel / harness_adapter pins.
    captured.length = 0;
    renderInstallPanel({
      pin: { id: "channels/community-trusted-webhook", version: "1.0.0", commit: "a".repeat(40) },
      versions: [],
      active: true,
      onSelect: () => {},
      onCancel: () => {},
      onInstalled: () => {},
      onBusy: () => {},
    }, invokeImpl);
    captured.at(-1).onViewLocal({ kind: "plugin", id: "community.trusted.webhook" });

    captured.length = 0;
    renderInstallPanel({
      pin: { id: "harness-adapters/demo", version: "1.0.0", commit: "a".repeat(40) },
      versions: [],
      active: true,
      onSelect: () => {},
      onCancel: () => {},
      onInstalled: () => {},
      onBusy: () => {},
    }, invokeImpl);
    captured.at(-1).onViewLocal({ kind: "plugin", id: "vortex.adapter.demo" });

    assert.deepEqual(calls, [
      { method: "shell.navigate", payload: { pageId: "plugin-hikoo-path-of-ai", tab: "identities", itemId: "neko" } },
      { method: "shell.navigate", payload: { pageId: "written-templates", section: "templates", tab: "mine", itemId: "flagship" } },
      { method: "shell.navigate", payload: { pageId: "written-secretary", section: "secretary", secretaryId: "assistant", tab: "mine" } },
      { method: "shell.navigate", payload: { pageId: "plugin-hikoo-gate-of-ai", itemId: "anthropic" } },
      { method: "shell.navigate", payload: { pageId: "plugin-hikoo-hand-of-ai", itemId: "example", tab: "skill" } },
      { method: "shell.navigate", payload: { pageId: "plugin-hikoo-hand-of-ai", itemId: "audit", tab: "mcp" } },
      { method: "shell.navigate", payload: { pageId: "written-secretary", section: "secretary", tab: "channels" } },
      { method: "shell.navigate", payload: { pageId: "plugin-hikoo-path-of-ai", tab: "harness" } },
      { method: "shell.navigate", payload: { pageId: "written-secretary", section: "secretary", tab: "channels" } },
      { method: "shell.navigate", payload: { pageId: "plugin-hikoo-path-of-ai", tab: "harness" } },
    ]);

    const resultSamples = [
      { type: "identity_template", targets: [{ kind: "identity", id: "neko" }], expect: "前往身份配置引擎" },
      { type: "group_template", targets: [{ kind: "group-template", id: "flagship" }], expect: "前往模板页查看与配置" },
      { type: "secretary_template", targets: [{ kind: "secretary", id: "assistant" }], expect: "前往秘书页配置并启用" },
      { type: "provider_preset", targets: [{ kind: "gateway", id: "anthropic" }], expect: "前往网关配置密钥并启用" },
      { type: "channel", targets: [{ kind: "plugin", id: "demo" }], expect: "前往外部渠道配置" },
      { type: "mcp", targets: [{ kind: "mcp", id: "audit" }], expect: "前往工具查看" },
    ];
    for (const sample of resultSamples) {
      const html = renderNode(shared.renderResultActions({
        id: `${sample.type}/demo`,
        version: "1.0.0",
        commit: "a".repeat(40),
        type: sample.type,
        targets: sample.targets,
      }), invokeImpl);
      assert.equal(html.includes(sample.expect), true, `missing "${sample.expect}" for ${sample.type}`);
      assert.equal(html.includes("启用并对话"), false);
      assert.equal(html.includes("立即建组"), false);
    }
  } finally {
    delete globalThis.__capturedSharedInstallProps;
  }
});

test("MarketBrowsePanel keeps active decoupled from list loading and returns a reload Promise from onInstalled", async () => {
  const captured = [];
  globalThis.__capturedSharedInstallProps = captured;
  const listCalls = [];
  let notifiedParent = 0;

  try {
    renderBrowsePanel({
      active: true,
      selection: { sequence: 1, pin: { id: "provider-presets/anthropic", version: "1.0.0", commit: "a".repeat(40) }, source: "user" },
      onSelect: () => {},
      onClear: () => {},
      onBusy: () => {},
      onInstalled: () => { notifiedParent += 1; },
      updates: [],
      onAdopted: () => {},
      reloadAdopted: async () => {},
    }, async (method, payload) => {
      if (method === "market.list") {
        listCalls.push(payload);
        return { items: [], releases: [], rollbacks: [], catalog_revision: 1, taxonomy: { version: "1.0.0", officialCategories: [], allowedLicenses: ["MIT"] } };
      }
      return undefined;
    });

    const shared = captured.at(-1);
    assert.ok(shared, "expected SharedMarketInstallPanel to mount inside MarketBrowsePanel");
    assert.equal(shared.active, true);
    const readbackPromise = shared.onInstalled();
    assert.ok(readbackPromise && typeof readbackPromise.then === "function", "onInstalled must return a Promise so readBack awaits catalog reload");
    await readbackPromise;
    assert.equal(notifiedParent, 1);
    assert.deepEqual(listCalls, [{ refresh: false }]);
  } finally {
    delete globalThis.__capturedSharedInstallProps;
  }
});

test("secretary uninstall preview helpers parse identity-in-use and per-account transfer/unbind/chat-only plans", async () => {
  const inUse = parseSecretaryIdentityInUseDetails({
    code: "FAILED_PRECONDITION",
    details: {
      code: "SECRETARY_IDENTITY_IN_USE",
      identityId: "neko",
      secretaries: [
        { id: "sec-a", name: "大秘书", match: "primary" },
        { id: "sec-b", name: "副秘书", match: "both" },
      ],
    },
  });
  assert.deepEqual(inUse, {
    identityId: "neko",
    secretaries: [
      { id: "sec-a", name: "大秘书", match: "primary" },
      { id: "sec-b", name: "副秘书", match: "both" },
    ],
  });

  const preview = parseSecretaryChannelConfirmationDetails({
    code: "FAILED_PRECONDITION",
    details: {
      code: "SECRETARY_CHANNEL_CONFIRMATION_REQUIRED",
      secretaryName: "渠道值班秘书",
      takeoverSecretary: { id: "chief", name: "秘书长" },
      affectedChannels: [
        { pluginId: "hikoo.channel-telegram", accountId: "bot-1", label: "主群 Bot", reassignedToSecretaryId: "chief" },
        { pluginId: "hikoo.channel-lark", accountId: "lark-2", reassignedToSecretaryId: null, chatBindingsOnly: true },
      ],
    },
  });
  assert.ok(preview);
  assert.equal(preview.secretaryName, "渠道值班秘书");
  assert.equal(preview.affectedChannels[1].chatBindingsOnly, true);
  const zhCopy = describeSecretaryUninstallPreview(preview, "模板名", false);
  assert.equal(zhCopy.hasAffected, true);
  assert.equal(zhCopy.hasReassigned, true);
  assert.match(zhCopy.summaryText, /渠道值班秘书/);
  assert.match(zhCopy.accountLines[0], /主群 Bot.*秘书长/);
  assert.match(zhCopy.accountLines[1], /仅清理会话级绑定/);

  // M3 positive case: chatBindingsOnly with takeoverSecretary=null (account ownership stays with another secretary).
  const chatOnlyCopy = describeSecretaryUninstallPreview(
    {
      secretaryName: "渠道值班秘书",
      takeoverSecretary: null,
      affectedChannels: [{ pluginId: "hikoo.channel-lark", accountId: "default", reassignedToSecretaryId: null, chatBindingsOnly: true }],
    },
    "模板名",
    true,
  );
  assert.equal(chatOnlyCopy.hasReassigned, false);
  assert.match(chatOnlyCopy.accountLines[0], /Clear chat bindings only/i);
  assert.doesNotMatch(chatOnlyCopy.accountLines[0], /Unbind|Transfer/i);
  assert.equal(chatOnlyCopy.confirmLabel, "Confirm clear & uninstall");

  const unbindCopy = describeSecretaryUninstallPreview(
    {
      secretaryName: "唯一秘书",
      takeoverSecretary: null,
      affectedChannels: [{ pluginId: "hikoo.channel-telegram", accountId: "bot-1", reassignedToSecretaryId: null }],
    },
    "模板名",
    true,
  );
  assert.equal(unbindCopy.hasReassigned, false);
  assert.match(unbindCopy.accountLines[0], /Unbind/i);
  assert.equal(unbindCopy.confirmLabel, "Confirm unbind & uninstall");

  // S1: Discover uninstall invokes market.uninstall directly and surfaces backend confirmation error without synthetic preview throw.
  const captured = [];
  globalThis.__capturedSharedInstallProps = captured;
  const calls = [];
  const backendConfirmErr = Object.assign(new Error("confirm required"), {
    code: "FAILED_PRECONDITION",
    details: { code: "SECRETARY_CHANNEL_CONFIRMATION_REQUIRED", ...preview },
  });
  try {
    renderInstallPanel({
      pin: { id: "secretary-templates/assistant", version: "1.0.0", commit: "a".repeat(40) },
      subjectMeta: { id: "secretary-templates/assistant", name: "模板名", type: "secretary_template" },
      versions: [],
      active: true,
      onSelect: () => {},
      onCancel: () => {},
      onInstalled: () => {},
      onBusy: () => {},
    }, async (method, payload) => {
      calls.push({ method, payload });
      if (method === "market.uninstall") throw backendConfirmErr;
      return undefined;
    });
    const shared = captured.at(-1);
    await assert.rejects(
      () => shared.onUninstallLocal({ kind: "secretary", id: "sec-bound" }),
      (err) => err === backendConfirmErr,
    );
    assert.deepEqual(calls, [{ method: "market.uninstall", payload: { type: "secretary_template", localId: "sec-bound" } }]);
  } finally {
    delete globalThis.__capturedSharedInstallProps;
  }

  // W18-D4-04 & D4-05: parse TOOL_IN_USE and GROUP_IDENTITY_IN_USE blocking details & navigation payloads
  const toolInUse = parseToolInUseDetails({
    code: "FAILED_PRECONDITION",
    details: {
      code: "TOOL_IN_USE",
      kind: "mcp",
      id: "github-mcp",
      users: [{ ref: "member:ws-core:lead", label: "项目组席位", name: "核心组 · 负责人" }],
      combinations: [{ id: "combo-dev", name: "研发组合" }],
      complete: true,
    },
  });
  assert.deepEqual(toolInUse, {
    kind: "mcp",
    id: "github-mcp",
    users: [{ ref: "member:ws-core:lead", label: "项目组席位", name: "核心组 · 负责人" }],
    combinations: [{ id: "combo-dev", name: "研发组合" }],
    complete: true,
  });
  assert.equal(formatToolConsumerKindLabel("member:ws-core:lead", "项目组席位", true), "Group seat");
  assert.deepEqual(buildToolConsumerNavigatePayload("member:ws-core:lead"), {
    pageId: "written-groups",
    section: "groups",
    workspaceId: "ws-core",
    tab: "members",
    memberId: "lead",
  });
  assert.equal(parseToolInUseDetails({ code: "FAILED_PRECONDITION", details: { code: "TOOL_IN_USE", kind: "skill", id: "empty", users: [], combinations: [] } }), null);

  const groupInUse = parseGroupIdentityInUseDetails({
    code: "FAILED_PRECONDITION",
    details: {
      code: "GROUP_IDENTITY_IN_USE",
      identityId: "worker",
      seats: [{ workspaceId: "ws-core", groupName: "核心组", memberId: "lead", memberName: "负责人", match: "fallback" }],
    },
  });
  assert.deepEqual(groupInUse, {
    identityId: "worker",
    seats: [{ workspaceId: "ws-core", groupName: "核心组", memberId: "lead", memberName: "负责人", match: "fallback" }],
  });
});
