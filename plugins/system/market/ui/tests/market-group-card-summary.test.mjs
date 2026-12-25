import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

const weaverRequire = createRequire(import.meta.resolve("@hikoo-core/ai-weaver-ui/react"));
const resolveFromWeaver = (specifier) => pathToFileURL(weaverRequire.resolve(specifier)).href;
const { renderToStaticMarkup } = await import(resolveFromWeaver("react-dom/server"));

async function loadBrowsePanelHelpers() {
  const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
  const built = await esbuild({
    stdin: {
      contents: `export { renderDiscoverCardComposition } from "./components/MarketBrowsePanel.tsx";`,
      resolveDir,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    jsx: "automatic",
    write: false,
    plugins: [
      {
        name: "external-react-weaver",
        setup(b) {
          b.onResolve({ filter: /^react(?:-dom)?(?:\/|$)/ }, ({ path }) => ({
            path: resolveFromWeaver(path),
            external: true,
          }));
          b.onResolve({ filter: /^(?:@hikoo-core\/|@hikoo-plugins\/)/ }, ({ path }) => ({
            path: import.meta.resolve(path),
            external: true,
          }));
        },
      },
    ],
  });
  const url = "data:text/javascript;base64," + Buffer.from(built.outputFiles[0].contents).toString("base64");
  return import(url);
}

describe("MarketBrowsePanel group_template model_summary cards (#100)", () => {
  it("renders role count + model_summary in ZH and EN, and falls back gracefully for legacy profiles", async () => {
    const { renderDiscoverCardComposition } = await loadBrowsePanelHelpers();

    const modernRow = {
      id: "group-templates/hikoo-fullstack",
      name: "日常全栈研发组",
      summary: "适用于跨前后端的日常功能迭代。",
      type: "group_template",
      version: "2.0.3",
      commit_sha: "a".repeat(40),
      source: "official",
      originKind: "catalog",
      card_profile: {
        kind: "group_template",
        member_count: 9,
        lead_name: "项目组负责中肥鱼",
        identity_count: 6,
        patrol_enabled: true,
        model_summary: ["Claude Opus", "Gemini Pro", "GPT-5"],
      },
    };

    const zhHtml = renderToStaticMarkup(renderDiscoverCardComposition(modernRow, false));
    assert.ok(zhHtml.includes("9 个岗位 · 模型：Claude Opus / Gemini Pro / GPT-5"));
    assert.equal(zhHtml.includes("中肥鱼"), false, "nickname should not clutter model-summary discover cards");

    const enHtml = renderToStaticMarkup(renderDiscoverCardComposition(modernRow, true));
    assert.ok(enHtml.includes("9 roles · Models: Claude Opus / Gemini Pro / GPT-5"));

    // Long model slugs + "+3" overflow keep the "+3" outside the truncated span with full title tooltip (BEAR-7)
    const overflowRow = {
      ...modernRow,
      card_profile: {
        ...modernRow.card_profile,
        model_summary: ["deepseek-v4.1-flash", "claude-opus-5-6", "gemini-4-neon", "+3"],
      },
    };
    const overflowZh = renderToStaticMarkup(renderDiscoverCardComposition(overflowRow, false));
    assert.ok(overflowZh.includes('class="market-card-composition-overflow">+3</span>'));
    assert.ok(overflowZh.includes('title="9 个岗位 · 模型：deepseek-v4.1-flash / claude-opus-5-6 / gemini-4-neon +3"'));
    assert.equal(overflowZh.includes("/ +3"), false, "overflow token must not be joined with a trailing slash");

    const legacyRow = {
      ...modernRow,
      id: "group-templates/legacy-team",
      card_profile: {
        kind: "group_template",
        member_count: 4,
        lead_name: "项目调度",
        identity_count: 3,
        patrol_enabled: true,
      },
    };
    const legacyZh = renderToStaticMarkup(renderDiscoverCardComposition(legacyRow, false));
    assert.ok(legacyZh.includes("4 个岗位"));
    assert.ok(legacyZh.includes("定时巡检"));
  });
});
