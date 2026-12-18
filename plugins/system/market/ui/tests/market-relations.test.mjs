import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pkgRequire = createRequire(fileURLToPath(new URL("../../package.json", import.meta.url)));
const singleReactPlugin = {
  name: "single-react",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (args) => ({
      path: pkgRequire.resolve(args.path),
    }));
  },
};

const bundled = await build({
  stdin: {
    contents: `
      export { createElement } from "react";
      export { renderToStaticMarkup } from "react-dom/server";
      export {
        resolveMarketPackageDependencies,
        resolveMarketReferencingTemplates,
        pushBrowseHistory,
        popBrowseHistory,
        formatFallbackPackageName,
      } from "./src/market-relations.ts";
      export { MarketHistoryBackBar, MarketPackageRelations } from "./src/components/MarketPackageRelations.tsx";
      export { MarketInstallPanel } from "./src/components/MarketInstallPanel.tsx";
    `,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  plugins: [singleReactPlugin],
  banner: {
    js: 'import { createRequire as __cr } from "node:module"; const require = __cr(process.cwd() + "/package.json");',
  },
  write: false,
  define: { "process.env.NODE_ENV": '"production"' },
});

const {
  createElement,
  renderToStaticMarkup,
  resolveMarketPackageDependencies,
  resolveMarketReferencingTemplates,
  pushBrowseHistory,
  popBrowseHistory,
  formatFallbackPackageName,
  MarketHistoryBackBar,
  MarketPackageRelations,
  MarketInstallPanel,
} = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64"));

const COMMIT_1 = "9f3ca815f25f1dd9b30ab093aaf217d63029db93";
const COMMIT_2 = "fce27c24fb2f263a5579a6aaa672ced32b77c9da";
const SHA = "722afaf11d2169905801bef74dff19a4d6ad0ea46b7c247482ea42bc881c09a4";

const SAMPLE_CATALOG = {
  catalog_revision: 1,
  rollbacks: [],
  taxonomy: {},
  items: [
    {
      id: "group-templates/flagship-team",
      version: "1.2.0",
      commit_sha: COMMIT_1,
      content_sha256: SHA,
      type: "group_template",
      market_group: "templates",
      name: "旗舰全栈研发组",
      summary: "全栈研发编组模板",
      source: "official",
      dependency_lock: [
        { id: "skills/group-lead", version: "1.0.0", commit_sha: COMMIT_2, content_sha256: SHA },
        { id: "identity-templates/neko", version: "1.0.1", commit_sha: COMMIT_1, content_sha256: SHA },
        { id: "identity-templates/whale", version: "1.0.2", commit_sha: COMMIT_1, content_sha256: SHA },
        { id: "mcps/playwright", version: "1.0.0", commit_sha: COMMIT_2, content_sha256: SHA },
      ],
    },
    {
      id: "secretary-templates/neko-secretary",
      version: "1.0.0",
      commit_sha: COMMIT_1,
      content_sha256: SHA,
      type: "secretary_template",
      market_group: "templates",
      name: "猫猫秘书模板",
      summary: "默认猫猫秘书",
      source: "official",
      dependency_lock: [
        { id: "identity-templates/neko", version: "1.0.1", commit_sha: COMMIT_1, content_sha256: SHA },
      ],
    },
    {
      id: "identity-templates/neko",
      version: "1.0.1",
      commit_sha: COMMIT_1,
      content_sha256: SHA,
      type: "identity_template",
      market_group: "templates",
      name: "前端猫猫",
      summary: "前端与交互精修专家",
      source: "official",
      dependency_lock: [
        { id: "skills/group-lead", version: "1.0.0", commit_sha: COMMIT_2, content_sha256: SHA },
      ],
    },
    {
      id: "identity-templates/whale",
      version: "1.0.2",
      commit_sha: COMMIT_1,
      content_sha256: SHA,
      type: "identity_template",
      market_group: "templates",
      name: "大肥鱼架构师",
      summary: "系统架构与审校",
      source: "official",
      dependency_lock: [],
    },
    {
      id: "skills/group-lead",
      version: "1.0.0",
      commit_sha: COMMIT_2,
      content_sha256: SHA,
      type: "skill",
      market_group: "tools",
      name: "项目组领队协作",
      summary: "编组拆解与交棒规范",
      source: "official",
      dependency_lock: [],
    },
    {
      id: "mcps/playwright",
      version: "1.0.0",
      commit_sha: COMMIT_2,
      content_sha256: SHA,
      type: "mcp",
      market_group: "tools",
      name: "Playwright MCP",
      summary: "浏览器自动化工具",
      source: "official",
      dependency_lock: [],
    },
  ],
  releases: [
    {
      id: "identity-templates/neko",
      version: "1.0.1",
      commit_sha: COMMIT_1,
      content_sha256: SHA,
      dependency_lock: [
        { id: "skills/group-lead", version: "1.0.0", commit_sha: COMMIT_2, content_sha256: SHA },
      ],
    },
    {
      id: "identity-templates/whale",
      version: "1.0.2",
      commit_sha: COMMIT_1,
      content_sha256: SHA,
      dependency_lock: [],
    },
    {
      id: "skills/group-lead",
      version: "1.0.0",
      commit_sha: COMMIT_2,
      content_sha256: SHA,
      dependency_lock: [],
    },
    {
      id: "mcps/playwright",
      version: "1.0.0",
      commit_sha: COMMIT_2,
      content_sha256: SHA,
      dependency_lock: [],
    },
  ],
};

test("resolveMarketPackageDependencies resolves and sorts template dependencies with pins and readable names", () => {
  const pin = { id: "group-templates/flagship-team", version: "1.2.0", commit: COMMIT_1 };
  const deps = resolveMarketPackageDependencies({ pin, catalog: SAMPLE_CATALOG, en: false });
  assert.deepEqual(
    deps.map((d) => ({ id: d.id, name: d.name, type: d.type, version: d.version })),
    [
      { id: "identity-templates/whale", name: "大肥鱼架构师", type: "identity_template", version: "1.0.2" },
      { id: "identity-templates/neko", name: "前端猫猫", type: "identity_template", version: "1.0.1" },
      { id: "skills/group-lead", name: "项目组领队协作", type: "skill", version: "1.0.0" },
      { id: "mcps/playwright", name: "Playwright MCP", type: "mcp", version: "1.0.0" },
    ],
  );
  assert.deepEqual(deps[1].pin, {
    id: "identity-templates/neko",
    version: "1.0.1",
    commit: COMMIT_1,
  });
});

test("resolveMarketReferencingTemplates finds group and secretary templates referencing a resource", () => {
  const nekoRefs = resolveMarketReferencingTemplates({
    targetId: "identity-templates/neko",
    catalog: SAMPLE_CATALOG,
    en: false,
  });
  assert.deepEqual(
    nekoRefs.map((r) => ({ id: r.id, type: r.type, name: r.name })),
    [
      { id: "group-templates/flagship-team", type: "group_template", name: "旗舰全栈研发组" },
      { id: "secretary-templates/neko-secretary", type: "secretary_template", name: "猫猫秘书模板" },
    ],
  );

  const skillRefs = resolveMarketReferencingTemplates({
    targetId: "skills/group-lead",
    catalog: SAMPLE_CATALOG,
    en: false,
  });
  assert.deepEqual(
    skillRefs.map((r) => r.id),
    ["group-templates/flagship-team"],
  );

  const orphanRefs = resolveMarketReferencingTemplates({
    targetId: "provider-presets/none",
    catalog: SAMPLE_CATALOG,
    en: false,
  });
  assert.deepEqual(orphanRefs, []);
});

test("pushBrowseHistory and popBrowseHistory manage stack, deduplicate consecutive pins, and cap depth", () => {
  const a = { pin: { id: "group-templates/a", version: "1.0.0", commit: COMMIT_1 }, label: "模板 A", type: "group_template" };
  const b = { pin: { id: "identity-templates/b", version: "1.0.0", commit: COMMIT_1 }, label: "身份 B", type: "identity_template" };

  let stack = pushBrowseHistory([], a);
  stack = pushBrowseHistory(stack, a);
  assert.equal(stack.length, 1);

  stack = pushBrowseHistory(stack, b);
  assert.equal(stack.length, 2);

  const popped1 = popBrowseHistory(stack);
  assert.equal(popped1.entry.label, "身份 B");
  assert.equal(popped1.next.length, 1);

  const popped2 = popBrowseHistory(popped1.next);
  assert.equal(popped2.entry.label, "模板 A");
  assert.equal(popped2.next.length, 0);

  let capped = [];
  for (let i = 0; i < 16; i += 1) {
    capped = pushBrowseHistory(capped, {
      pin: { id: `skills/item-${i}`, version: "1.0.0", commit: COMMIT_2 },
      label: `Skill ${i}`,
      type: "skill",
    });
  }
  assert.equal(capped.length, 12);
  assert.equal(capped[0].pin.id, "skills/item-4");
});

test("MarketPackageRelations and MarketHistoryBackBar render bilingual readable labels with zero raw IDs", () => {
  assert.equal(formatFallbackPackageName("skills/hikoo-group-lead", "skill", true), "Hikoo Group Lead");

  const emptyHtml = renderToStaticMarkup(
    createElement(MarketPackageRelations, {
      dependencies: [],
      referencedBy: [],
      en: false,
      onJump: () => {},
    }),
  );
  assert.equal(emptyHtml, "");

  const pin = { id: "identity-templates/neko", version: "1.0.1", commit: COMMIT_1 };
  const deps = resolveMarketPackageDependencies({ pin, catalog: SAMPLE_CATALOG, en: false });
  const refs = resolveMarketReferencingTemplates({ targetId: pin.id, catalog: SAMPLE_CATALOG, en: false });

  const zhHtml = renderToStaticMarkup(
    createElement(MarketPackageRelations, {
      dependencies: deps,
      referencedBy: refs,
      en: false,
      onJump: () => {},
    }),
  );
  assert.match(zhHtml, /包含的依赖资源包/);
  assert.match(zhHtml, /被以下模板引用/);
  assert.match(zhHtml, /项目组领队协作/);
  assert.match(zhHtml, /旗舰全栈研发组/);
  assert.match(zhHtml, /猫猫秘书模板/);
  assert.match(zhHtml, /data-market-dep-jump="skills\/group-lead"/);
  assert.match(zhHtml, /data-market-ref-jump="group-templates\/flagship-team"/);
  // Visible text (stripping tags) must never expose raw catalog paths.
  const visibleZh = zhHtml.replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(visibleZh, /skills\/group-lead|group-templates\/flagship-team|secretary-templates\/neko-secretary/);

  const enHtml = renderToStaticMarkup(
    createElement(MarketPackageRelations, {
      dependencies: deps,
      referencedBy: refs,
      en: true,
      onJump: () => {},
    }),
  );
  assert.match(enHtml, /Included dependencies/);
  assert.match(enHtml, /Referenced by templates/);

  const backHtml = renderToStaticMarkup(
    createElement(MarketHistoryBackBar, {
      previousEntry: {
        pin: { id: "group-templates/flagship-team", version: "1.2.0", commit: COMMIT_1 },
        label: "旗舰全栈研发组",
        type: "group_template",
      },
      depth: 2,
      en: false,
      onBack: () => {},
    }),
  );
  assert.match(backHtml, /返回「旗舰全栈研发组」/);
  assert.match(backHtml, /可回退 2 步/);
  assert.match(backHtml, /data-action="market-history-back"/);
});

test("MarketInstallPanel renders MarketHistoryBackBar before market-inspector when previousEntry is provided", () => {
  const html = renderToStaticMarkup(
    createElement(MarketInstallPanel, {
      pin: { id: "identity-templates/neko", version: "1.0.1", commit: COMMIT_1 },
      catalog: SAMPLE_CATALOG,
      previousEntry: {
        pin: { id: "group-templates/flagship-team", version: "1.2.0", commit: COMMIT_1 },
        label: "旗舰全栈研发组",
        type: "group_template",
      },
      historyDepth: 1,
      onHistoryBack: () => {},
      onJumpPackage: () => {},
      versions: [],
      active: true,
      onSelect: () => {},
      onCancel: () => {},
      onInstalled: () => {},
      onBusy: () => {},
    }),
  );
  const backIdx = html.indexOf("market-history-bar-wrap");
  const inspectorIdx = html.indexOf("market-inspector");
  assert.ok(backIdx >= 0, "expected history back bar");
  assert.ok(inspectorIdx > backIdx, "history back bar should render before market-inspector");
});
