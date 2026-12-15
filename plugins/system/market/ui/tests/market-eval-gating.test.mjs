import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { isEvaluationFeatureEnabled } from "@hikoo-core/ai-law-contracts";

const marketSrc = (rel) => fileURLToPath(new URL(`../src/${rel}`, import.meta.url));

const bundle = await build({
  stdin: {
    contents: [
      'import { createElement } from "react";',
      'import { renderToStaticMarkup } from "react-dom/server";',
      'import { DEFAULT_UI_PREFERENCES } from "@hikoo-core/ai-law-contracts";',
      'import { UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";',
      'import { MarketAdopted } from "./src/components/MarketAdopted.tsx";',
      'export function renderMarketAdopted(props) {',
      '  const bridge = {',
      '    invoke: async () => undefined,',
      '    onEvent: () => () => undefined,',
      '    getPreferences: async () => DEFAULT_UI_PREFERENCES,',
      '    setPreferences: async () => DEFAULT_UI_PREFERENCES,',
      '    onPreferencesChange: () => () => undefined,',
      '  };',
      '  return renderToStaticMarkup(createElement(UiBridgeProvider, { bridge, scrollbars: "native" }, createElement(MarketAdopted, props)));',
      '}',
    ].join("\n"),
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire("file:///");' },
  jsx: "automatic",
  write: false,
  nodePaths: [fileURLToPath(new URL("../../node_modules", import.meta.url))],
  alias: {
    react: fileURLToPath(new URL("../../node_modules/react", import.meta.url)),
    "react-dom": fileURLToPath(new URL("../../node_modules/react-dom", import.meta.url)),
  },
  define: { "process.env.NODE_ENV": '"production"' },
});
const { renderMarketAdopted } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

test("MarketAdopted hides evaluation copy and button in coming-soon mode", () => {
  assert.equal(isEvaluationFeatureEnabled(), false);
  const sampleCopy = {
    type: "identity_template",
    localId: "coder-1",
    name: "代码专家",
    base: { id: "identity-templates/coder", version: "1.0.0", commit: "a".repeat(40) },
  };

  // Empty installed list renders both list and detail EmptyStates without evaluation copy.
  const emptyHtml = renderMarketAdopted({
    adopted: { copies: [], loading: false, error: "", reload: async () => {} },
    selected: undefined,
    busy: false,
    onPreview: () => {},
    onClose: () => {},
    onApplied: () => {},
    onBusy: () => {},
    onMarket: () => {},
  });
  assert.equal(emptyHtml.includes("尚未从市场安装资源副本"), true);
  assert.equal(emptyHtml.includes("选择左侧已安装条目查看详情"), true);
  assert.equal(emptyHtml.includes("可在此查看版本状态、升级差异或管理本机副本。"), true);
  assert.equal(emptyHtml.includes("发起评测"), false);
  assert.equal(emptyHtml.includes("evaluations"), false);
  assert.equal(emptyHtml.includes(">评测<"), false);
  assert.equal(emptyHtml.includes(">Evaluate<"), false);

  // Installed copy detail keeps market navigation while hiding the Evaluate button.
  const detailHtml = renderMarketAdopted({
    adopted: { copies: [sampleCopy], loading: false, error: "", reload: async () => {} },
    selected: sampleCopy,
    busy: false,
    onPreview: () => {},
    onClose: () => {},
    onApplied: () => {},
    onBusy: () => {},
    onMarket: () => {},
  });
  assert.equal(detailHtml.includes("在市场查看"), true);
  assert.equal(detailHtml.includes(">评测<"), false);
  assert.equal(detailHtml.includes(">Evaluate<"), false);
});

test("MarketHubApp does not fold return navigation into tab:'evaluate' and Market subcopy omits evaluation", () => {
  const hubSrc = readFileSync(marketSrc("MarketHubApp.tsx"), "utf8");
  assert.equal(hubSrc.includes('tab: "evaluate"'), false);

  for (const rel of ["components/MarketInstallPanel.tsx", "components/MarketOnePageUpgradePreview.tsx"]) {
    const src = readFileSync(marketSrc(rel), "utf8");
    assert.equal(src.includes("isEvaluationFeatureEnabled()"), true, `${rel} must gate evaluation actions`);
  }

  const i18nSrc = readFileSync(marketSrc("i18n.ts"), "utf8");
  const subLine = i18nSrc.split("\n").find((line) => line.includes('"path.market.sub"')) ?? "";
  assert.ok(subLine.length > 0);
  assert.equal(subLine.includes("评测"), false);
  assert.equal(subLine.toLowerCase().includes("evaluation"), false);
});
