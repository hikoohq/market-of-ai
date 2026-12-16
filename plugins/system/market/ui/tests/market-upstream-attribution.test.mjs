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
      export { resolveUpstreamAttribution, upstreamRecipeNote } from "./src/upstream-attribution.ts";
      export { filterCatalogItems, buildCatalogFilters } from "./src/components/market-catalog-filter.ts";
      export { UpstreamCardAttribution, UpstreamDetailCard } from "./src/components/UpstreamAttributionView.tsx";
      export { MarketCatalogList } from "./src/components/MarketCatalogList.tsx";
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
  resolveUpstreamAttribution,
  upstreamRecipeNote,
  filterCatalogItems,
  buildCatalogFilters,
  UpstreamCardAttribution,
  UpstreamDetailCard,
  MarketCatalogList,
  MarketInstallPanel,
} = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64"));

const COMMIT_A = "d0f06133e8e30f699c6ac7d435e4dd04c899beea";
const SHA_A = "722afaf11d2169905801bef74dff19a4d6ad0ea46b7c247482ea42bc881c09a4";
const COMMIT_B = "e00ed7ab4b53e5dbbe2a01600783b33ca97fbd29";
const SHA_B = "18512fade76cf2bd98f8fc4db8c2d7df72d25a9075f8d2947d5d2a22b8b61922";

const SAMPLE_ITEMS = [
  {
    id: "skills/agent-browser",
    version: "1.0.0",
    commit_sha: COMMIT_A,
    type: "skill",
    name: "agent-browser",
    summary: "Browser automation CLI skill for AI agents.",
    source: "official",
    owner_github: "official",
    categories: ["研发", "审校"],
    tags: ["browser"],
    dependency_lock: [],
    upstream: {
      repository: "vercel-labs/agent-browser",
      path: "skills/agent-browser",
      commit: COMMIT_A,
      subtree_sha256: SHA_A,
      author: "Vercel Labs",
    },
  },
  {
    id: "skills/agent-desktop",
    version: "1.0.0",
    commit_sha: COMMIT_B,
    type: "skill",
    name: "agent-desktop",
    summary: "Desktop automation skill.",
    source: "official",
    owner_github: "official",
    categories: ["研发"],
    tags: ["desktop"],
    dependency_lock: [],
    upstream: {
      repository: "vercel-labs/agent-desktop",
      path: "skills/agent-desktop",
      commit: COMMIT_B,
      subtree_sha256: SHA_B,
      author: "Vercel Labs",
    },
  },
  {
    id: "mcps/agent-desktop",
    version: "1.0.0",
    commit_sha: COMMIT_B,
    type: "mcp",
    name: "agent-desktop MCP",
    summary: "Native stdio MCP for desktop automation.",
    source: "official",
    owner_github: "official",
    categories: ["研发"],
    tags: ["desktop", "mcp"],
    dependency_lock: [],
    upstream: {
      origin: "npm",
      reference: "agent-desktop@1.4.1",
      author: "Vercel Labs",
      repository: "https://github.com/vercel-labs/agent-desktop",
    },
  },
  {
    id: "mcps/playwright",
    version: "1.0.2",
    commit_sha: COMMIT_A,
    type: "mcp",
    name: "Playwright MCP",
    summary: "Browser automation via Playwright.",
    source: "official",
    owner_github: "official",
    categories: ["研发"],
    tags: ["playwright"],
    dependency_lock: [],
    upstream: {
      origin: "npm",
      reference: "@playwright/mcp@0.0.77",
      author: "Microsoft",
      package_scope: "@playwright",
      repository: "https://github.com/microsoft/playwright-mcp",
    },
  },
  {
    id: "mcps/context7",
    version: "1.0.1",
    commit_sha: COMMIT_A,
    type: "mcp",
    name: "Context7 MCP",
    summary: "Live library documentation lookup.",
    source: "official",
    owner_github: "official",
    categories: ["研发"],
    tags: ["docs"],
    dependency_lock: [],
    upstream: {
      origin: "remote",
      reference: "https://mcp.context7.com/mcp",
      author: "Upstash",
      repository: "https://github.com/upstash/context7",
    },
  },
  {
    id: "mcps/github",
    version: "1.0.1",
    commit_sha: COMMIT_A,
    type: "mcp",
    name: "GitHub MCP",
    summary: "GitHub remote MCP server.",
    source: "official",
    owner_github: "official",
    categories: ["研发"],
    tags: ["git"],
    dependency_lock: [],
    upstream: {
      origin: "remote",
      reference: "https://api.githubcopilot.com/mcp/",
      author: "GitHub",
      repository: "https://github.com/github/github-mcp-server",
    },
  },
  {
    id: "mcps/fetch",
    version: "1.0.1",
    commit_sha: COMMIT_A,
    type: "mcp",
    name: "Fetch MCP",
    summary: "Web fetching MCP.",
    source: "official",
    owner_github: "official",
    categories: ["研发"],
    tags: ["fetch"],
    dependency_lock: [],
    upstream: {
      origin: "pypi",
      reference: "mcp-server-fetch==2026.12.11",
      author: "Model Context Protocol",
      repository: "https://github.com/modelcontextprotocol/servers",
    },
  },
  {
    id: "provider-presets/anthropic",
    version: "1.0.0",
    commit_sha: COMMIT_A,
    type: "provider_preset",
    name: "Anthropic",
    summary: "Hikoo built-in provider preset.",
    source: "official",
    owner_github: "official",
    categories: ["模型网关"],
    tags: ["claude"],
    dependency_lock: [],
    upstream: {
      repo: "hikoohq/market-of-ai",
      commit_sha: COMMIT_A,
      path: "provider-presets/anthropic.json",
      spec_version: "1",
      maintainer: "hikoohq",
      license: "Apache-2.0",
    },
  },
];

test("resolveUpstreamAttribution formats Style 1 primary label, links, and anchors for all Skill/MCP origins", () => {
  const browser = resolveUpstreamAttribution(SAMPLE_ITEMS[0].upstream);
  assert.equal(browser.primaryLabel, "Vercel Labs · GitHub");
  assert.equal(browser.repoUrl, "https://github.com/vercel-labs/agent-browser");
  assert.equal(browser.repoLabel, "vercel-labs/agent-browser");
  assert.equal(browser.pinnedUrl, `https://github.com/vercel-labs/agent-browser/tree/${COMMIT_A}/skills/agent-browser`);
  assert.equal(browser.anchorText, `vercel-labs/agent-browser @ ${COMMIT_A.slice(0, 7)}`);

  const desktopMcp = resolveUpstreamAttribution(SAMPLE_ITEMS[2].upstream);
  assert.equal(desktopMcp.primaryLabel, "Vercel Labs · npm");
  assert.equal(desktopMcp.repoUrl, "https://github.com/vercel-labs/agent-desktop");

  const playwright = resolveUpstreamAttribution(SAMPLE_ITEMS[3].upstream);
  assert.equal(playwright.primaryLabel, "Microsoft · npm");
  assert.equal(playwright.repoUrl, "https://github.com/microsoft/playwright-mcp");
  assert.equal(playwright.repoLabel, "microsoft/playwright-mcp");

  const context7 = resolveUpstreamAttribution(SAMPLE_ITEMS[4].upstream);
  assert.equal(context7.primaryLabel, "Upstash · Remote");
  assert.equal(context7.repoUrl, "https://github.com/upstash/context7");

  const github = resolveUpstreamAttribution(SAMPLE_ITEMS[5].upstream);
  assert.equal(github.primaryLabel, "GitHub · Remote");
  assert.equal(github.repoUrl, "https://github.com/github/github-mcp-server");

  const fetchMcp = resolveUpstreamAttribution(SAMPLE_ITEMS[6].upstream);
  assert.equal(fetchMcp.primaryLabel, "Model Context Protocol · PyPI");
  assert.equal(fetchMcp.repoUrl, "https://github.com/modelcontextprotocol/servers");
});

test("resolveUpstreamAttribution ignores legacy provider_preset upstream and blocks unsafe URL schemes", () => {
  assert.equal(resolveUpstreamAttribution(SAMPLE_ITEMS[7].upstream), null);
  assert.equal(resolveUpstreamAttribution(undefined), null);
  assert.equal(resolveUpstreamAttribution({ repository: "owner/repo", commit: "not-a-sha", path: "", subtree_sha256: SHA_A }), null);

  const unsafe = resolveUpstreamAttribution({
    origin: "npm",
    reference: "@acme/tool@1.2.3",
    repository: "javascript:alert(1)",
  });
  assert.equal(unsafe.primaryLabel, "@acme · npm");
  assert.equal(unsafe.repoUrl, "https://www.npmjs.com/package/%40acme/tool");
  assert.ok(!unsafe.repoUrl.startsWith("javascript:"));

  const httpRemote = resolveUpstreamAttribution({
    origin: "remote",
    reference: "http://insecure.example/mcp",
  });
  assert.equal(httpRemote.primaryLabel, "Remote");
  assert.equal(httpRemote.repoUrl, undefined);

  const fallbackSkill = resolveUpstreamAttribution({
    repository: "example-org/cool-skill",
    path: "",
    commit: COMMIT_A,
    subtree_sha256: SHA_A,
  });
  assert.equal(fallbackSkill.primaryLabel, "example-org · GitHub");
  assert.equal(fallbackSkill.pinnedUrl, `https://github.com/example-org/cool-skill/tree/${COMMIT_A}`);

  const pypiAtPin = resolveUpstreamAttribution({
    origin: "pypi",
    reference: "mcp-server-time@2026.11.18",
  });
  assert.equal(pypiAtPin.primaryLabel, "PyPI");
  assert.equal(pypiAtPin.repoUrl, "https://pypi.org/project/mcp-server-time/");
});

test("catalog filtering and facet counts include upstream authors without leaking internal owner_github", () => {
  const msFilter = { query: "Microsoft", values: {} };
  const msItems = filterCatalogItems(SAMPLE_ITEMS, msFilter);
  assert.deepEqual(msItems.map((i) => i.id), ["mcps/playwright"]);
  const msFacets = buildCatalogFilters({ items: SAMPLE_ITEMS }, "type", false, msFilter);
  const typeFacet = msFacets.find((f) => f.id === "type");
  assert.deepEqual(typeFacet.options, [{ value: "mcp", label: "MCP", count: 1 }]);

  const vercelFilter = { query: "Vercel Labs", values: {} };
  const vercelItems = filterCatalogItems(SAMPLE_ITEMS, vercelFilter);
  assert.deepEqual(vercelItems.map((i) => i.id), ["skills/agent-browser", "skills/agent-desktop", "mcps/agent-desktop"]);
  const vercelTypeFacet = buildCatalogFilters({ items: SAMPLE_ITEMS }, "type", false, vercelFilter).find((f) => f.id === "type");
  assert.deepEqual(vercelTypeFacet.options, [
    { value: "skill", label: "Skill", count: 2 },
    { value: "mcp", label: "MCP", count: 1 },
  ]);
  const vercelSelectedSkillFacet = buildCatalogFilters(
    { items: SAMPLE_ITEMS },
    "type",
    false,
    { query: "Vercel Labs", values: { type: ["skill"] } },
  ).find((f) => f.id === "type");
  assert.deepEqual(vercelSelectedSkillFacet.options, [
    { value: "skill", label: "Skill", count: 2 },
    { value: "mcp", label: "MCP", count: 1 },
  ]);

  const upstashItems = filterCatalogItems(SAMPLE_ITEMS, { query: "Upstash", values: {} });
  assert.deepEqual(upstashItems.map((i) => i.id), ["mcps/context7"]);

  const officialQuery = filterCatalogItems(SAMPLE_ITEMS, { query: "official", values: {} });
  assert.deepEqual(officialQuery.map((i) => i.id), ["provider-presets/anthropic"]);
});

test("Style 1 desktop catalog list and detail views forbid official/maintainer badges on upstream items while preserving non-upstream items", () => {
  const upstreamOnlyHtml = renderToStaticMarkup(
    createElement(MarketCatalogList, {
      title: "市场",
      catalog: { items: SAMPLE_ITEMS.slice(0, 7) },
      loading: false,
      error: "",
      onRefresh: () => {},
      onOpen: () => {},
    }),
  );
  assert.match(upstreamOnlyHtml, /Vercel Labs · GitHub/);
  assert.match(upstreamOnlyHtml, /Microsoft · npm/);
  assert.match(upstreamOnlyHtml, /Upstash · Remote/);
  assert.match(upstreamOnlyHtml, /GitHub · Remote/);
  assert.match(upstreamOnlyHtml, /Model Context Protocol · PyPI/);
  assert.match(upstreamOnlyHtml, /https:\/\/github\.com\/microsoft\/playwright-mcp/);
  assert.doesNotMatch(upstreamOnlyHtml, /paper-card-badge/);
  assert.doesNotMatch(upstreamOnlyHtml, /维护者/);
  assert.doesNotMatch(upstreamOnlyHtml, /Maintainer/);
  assert.doesNotMatch(upstreamOnlyHtml, /@official/);
  assert.doesNotMatch(upstreamOnlyHtml, /官方搬运|官方维护|配方维护者/);

  const presetHtml = renderToStaticMarkup(
    createElement(MarketCatalogList, {
      title: "市场",
      catalog: { items: [SAMPLE_ITEMS[7]] },
      loading: false,
      error: "",
      onRefresh: () => {},
      onOpen: () => {},
    }),
  );
  assert.match(presetHtml, /paper-card-badge/);
  assert.match(presetHtml, /官方/);

  const detailZh = renderToStaticMarkup(
    createElement(UpstreamDetailCard, {
      attribution: resolveUpstreamAttribution(SAMPLE_ITEMS[1].upstream),
      summary: "依赖系统辅助功能权限，在 Hikoo 隔离工作区 Seatbelt 沙箱内默认受限。",
      en: false,
    }),
  );
  assert.match(detailZh, /Vercel Labs · GitHub/);
  assert.match(detailZh, /Seatbelt 沙箱内默认受限/);
  assert.match(detailZh, new RegExp(upstreamRecipeNote(false)));
  assert.match(detailZh, /查看固定提交/);
  assert.doesNotMatch(detailZh, /官方|Official|@official|配方维护者/);

  const detailEn = renderToStaticMarkup(
    createElement(UpstreamDetailCard, {
      attribution: resolveUpstreamAttribution(SAMPLE_ITEMS[3].upstream),
      en: true,
    }),
  );
  assert.match(detailEn, /Microsoft · npm/);
  assert.match(detailEn, new RegExp(upstreamRecipeNote(true)));
  assert.doesNotMatch(detailEn, /官方|Official|@official|Maintainer/);

  const cardRow = renderToStaticMarkup(
    createElement(UpstreamCardAttribution, {
      attribution: resolveUpstreamAttribution(SAMPLE_ITEMS[4].upstream),
      en: false,
    }),
  );
  assert.match(cardRow, /Upstash · Remote/);
  assert.match(cardRow, /upstash\/context7/);
});

test("MarketInstallPanel renders upstream attribution banner before the shared inspector content and omits it for non-upstream items", () => {
  const upstreamHtml = renderToStaticMarkup(
    createElement(MarketInstallPanel, {
      pin: { id: "skills/agent-desktop", version: "1.0.0", commit: COMMIT_B },
      versions: [
        {
          id: "skills/agent-desktop",
          version: "1.0.0",
          commit_sha: COMMIT_B,
          content_sha256: SHA_B,
          dependency_lock: [],
          upstream: SAMPLE_ITEMS[1].upstream,
        },
      ],
      active: true,
      onSelect: () => {},
      onCancel: () => {},
      onInstalled: () => {},
      onBusy: () => {},
    }),
  );
  const bannerIdx = upstreamHtml.indexOf("market-upstream-banner-wrap");
  const inspectorIdx = upstreamHtml.indexOf("market-inspector");
  assert.ok(bannerIdx >= 0, "expected top upstream attribution banner");
  assert.ok(inspectorIdx > bannerIdx, "upstream attribution banner must render before market-inspector content");
  assert.match(upstreamHtml, /Vercel Labs · GitHub/);

  const nonUpstreamHtml = renderToStaticMarkup(
    createElement(MarketInstallPanel, {
      pin: { id: "provider-presets/anthropic", version: "1.0.0", commit: COMMIT_A },
      versions: [
        {
          id: "provider-presets/anthropic",
          version: "1.0.0",
          commit_sha: COMMIT_A,
          content_sha256: SHA_A,
          dependency_lock: [],
        },
      ],
      active: true,
      onSelect: () => {},
      onCancel: () => {},
      onInstalled: () => {},
      onBusy: () => {},
    }),
  );
  assert.doesNotMatch(nonUpstreamHtml, /market-upstream-banner-wrap/);
});
