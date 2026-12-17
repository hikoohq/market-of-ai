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
      'import { renderDiscoverCardComposition } from "./src/components/MarketBrowsePanel.tsx";',
      'import { MarketCatalogList } from "./src/components/MarketCatalogList.tsx";',
      'import { switchPrimaryIdentity, TemplatePublicationForm } from "./src/components/MarketTemplatePublicationForm.tsx";',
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
      'export { createElement, renderDiscoverCardComposition, MarketCatalogList, switchPrimaryIdentity, TemplatePublicationForm };',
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

test("Discover cards remove Pinned dependencies jargon, hide redundant official maintainer, and render clean group/identity facts", () => {
  const catalog = {
    catalog_revision: 1,
    taxonomy: {},
    releases: [],
    rollbacks: [],
    items: [
      {
        id: "group-templates/flagship",
        version: "1.2.0",
        commit_sha: "a".repeat(40),
        content_sha256: "0".repeat(64),
        dependency_lock: [{ id: "identity-templates/neko", version: "1.0.0", commit_sha: "b".repeat(40), content_sha256: "1".repeat(64) }],
        type: "group_template",
        market_group: "people",
        name: "旗舰研发组",
        summary: "双方向并行研发编组。",
        source: "official",
        owner_github: "official",
        card_profile: {
          kind: "group_template",
          member_count: 6,
          lead_name: "大肥鱼",
          identity_count: 4,
          patrol_enabled: true,
        },
      },
      {
        id: "identity-templates/neko",
        version: "1.0.0",
        commit_sha: "c".repeat(40),
        content_sha256: "2".repeat(64),
        dependency_lock: [],
        type: "identity_template",
        market_group: "people",
        name: "猫猫",
        summary: "架构与技术负责身份。",
        source: "community",
        owner_github: "alice",
        card_profile: {
          kind: "identity_template",
          harness: "claude-code-cli",
          model: "claude-opus-5-5",
          reasoning_effort: "max",
          tool_count: 0,
          has_system_prompt: true,
        },
      },
    ],
  };

  const html = mod.renderWithBridge(
    mod.createElement(mod.MarketCatalogList, {
      title: "发现插件与市场",
      catalog,
      loading: false,
      error: "",
      onRefresh: () => {},
      onOpen: () => {},
      cardComposition: mod.renderDiscoverCardComposition,
    }),
  );

  assert.equal(html.includes("锁定依赖"), false);
  assert.equal(html.includes("Pinned dependencies"), false);
  assert.equal(html.includes("0 个工具"), false);
  assert.equal(html.includes("6 个岗位 · 负责人 大肥鱼 · 定时巡检"), true);
  assert.equal(html.includes("@alice"), true);
  assert.equal(html.includes("维护者"), false);
});

test("TemplatePublicationForm renders and preserves fallback policy and fallbackIdentities for group and secretary templates", () => {
  const groupHtml = mod.renderWithBridge(
    mod.createElement(mod.TemplatePublicationForm, {
      draft: {
        localId: "flagship",
        form: {
          type: "group_template",
          slug: "flagship",
          name: "旗舰研发组",
          summary: "双方向并行研发编组，含岗位替补链与自动降级策略说明。",
          license: "MIT",
          categories: ["研发"],
          fields: {
            tags: ["研发"],
            leadMemberId: "lead",
            rules: "先验真后汇报。",
            fallback: { mode: "auto", maxWaitHours: 2 },
            members: [
              {
                id: "lead",
                name: "负责人",
                role: "总控与进度推进",
                identity: "neko",
                fallbackIdentities: ["saintess", "whale-max"],
                fallbackIdentityHints: { saintess: { model: "claude-opus-5-5", reasoningEffort: "high" } },
              },
            ],
          },
        },
      },
      sources: [],
      identities: ["identity-templates/neko", "identity-templates/saintess", "identity-templates/whale-max"],
      taxonomy: { allowedLicenses: ["MIT"], officialCategories: ["研发"] },
      signedIn: true,
      busy: false,
      onSelect: () => {},
      onChange: () => {},
      onPreview: () => {},
      onReload: () => {},
      draftKey: "group-1",
    }),
  );
  assert.equal(groupHtml.includes("替补身份链"), true);
  assert.equal(groupHtml.includes("替补 1 · saintess"), true);
  assert.equal(groupHtml.includes("替补 2 · whale-max"), true);
  assert.equal(groupHtml.includes("降级策略"), true);
  assert.equal(groupHtml.includes("自动降级等待阈值"), true);

  const secHtml = mod.renderWithBridge(
    mod.createElement(mod.TemplatePublicationForm, {
      draft: {
        localId: "neko-secretary",
        form: {
          type: "secretary_template",
          slug: "neko-secretary",
          name: "猫猫秘书",
          summary: "负责多项目组统筹、边界校验与例行巡检。",
          license: "MIT",
          categories: ["秘书"],
          fields: {
            tags: ["秘书"],
            identity: "neko",
            fallback: { mode: "auto", maxWaitHours: 2 },
            fallbackIdentities: ["saintess", "whale-max"],
            bio: "冷静克制的研发总控秘书。",
            soul: "先验真后汇报。",
            memory: "",
          },
        },
      },
      sources: [],
      identities: ["identity-templates/neko", "identity-templates/saintess", "identity-templates/whale-max"],
      taxonomy: { allowedLicenses: ["MIT"], officialCategories: ["秘书"] },
      signedIn: true,
      busy: false,
      onSelect: () => {},
      onChange: () => {},
      onPreview: () => {},
      onReload: () => {},
      draftKey: "sec-1",
    }),
  );
  assert.equal(secHtml.includes("替补 1 · saintess"), true);
  assert.equal(secHtml.includes("替补 2 · whale-max"), true);
  assert.equal(secHtml.includes("降级策略"), true);
});

test("switchPrimaryIdentity migrates promoted fallback hint and clears stale primary identityHint (B9)", () => {
  const base = {
    identity: "identity-templates/neko",
    identityHint: { name: "猫猫", model: "gemini-4-neon-xhigh" },
    fallbackIdentities: ["saintess", "whale-max"],
    fallbackIdentityHints: {
      saintess: { name: "大圣女", model: "claude-opus-5-5", reasoningEffort: "max" },
      "whale-max": { name: "大肥鱼", model: "deepseek-v4.1-flash" },
    },
  };
  const promoted = mod.switchPrimaryIdentity(base, "identity-templates/saintess");
  assert.equal(promoted.identity, "identity-templates/saintess");
  assert.deepEqual(promoted.identityHint, { name: "大圣女", model: "claude-opus-5-5", reasoningEffort: "max" });
  assert.deepEqual(promoted.fallbackIdentities, ["whale-max"]);
  assert.deepEqual(promoted.fallbackIdentityHints, { "whale-max": { name: "大肥鱼", model: "deepseek-v4.1-flash" } });

  const brandNew = mod.switchPrimaryIdentity(base, "identity-templates/dragon-sol");
  assert.equal(brandNew.identity, "identity-templates/dragon-sol");
  assert.equal(brandNew.identityHint, undefined);
  assert.deepEqual(brandNew.fallbackIdentities, ["saintess", "whale-max"]);
});
