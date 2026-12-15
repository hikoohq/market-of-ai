import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { isEvaluationFeatureEnabled } from "@hikoo-core/ai-law-contracts";

const evalSrc = (rel) => fileURLToPath(new URL(`../src/${rel}`, import.meta.url));

const bundle = await build({
  stdin: {
    contents: [
      'import { createElement } from "react";',
      'import { renderToStaticMarkup } from "react-dom/server";',
      'import { DEFAULT_UI_PREFERENCES } from "@hikoo-core/ai-law-contracts";',
      'import { UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";',
      'import { EvaluationHubApp } from "./src/components/EvaluationHubApp.tsx";',
      'import { EvaluationDrawerApp } from "./src/components/EvaluationDrawerApp.tsx";',
      'export { EvaluationHubApp, EvaluationDrawerApp };',
      'export function renderComingSoonHub() {',
      '  const calls = [];',
      '  const bridge = {',
      '    invoke: async (method, params) => { calls.push({ method, params }); return undefined; },',
      '    onEvent: () => () => undefined,',
      '    getPreferences: async () => DEFAULT_UI_PREFERENCES,',
      '    setPreferences: async () => DEFAULT_UI_PREFERENCES,',
      '    onPreferencesChange: () => () => undefined,',
      '  };',
      '  const html = renderToStaticMarkup(createElement(UiBridgeProvider, { bridge, scrollbars: "native" }, createElement(EvaluationHubApp, {})));',
      '  return { html, calls };',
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
  alias: {
    react: fileURLToPath(new URL("../../node_modules/react", import.meta.url)),
    "react-dom": fileURLToPath(new URL("../../node_modules/react-dom", import.meta.url)),
  },
  define: { "process.env.NODE_ENV": '"production"' },
});
const { EvaluationHubApp, EvaluationDrawerApp, renderComingSoonHub } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

test("EvaluationHubApp & EvaluationDrawerApp guard coming-soon with zero RPCs and restore when enabled", () => {
  assert.equal(isEvaluationFeatureEnabled(), false);

  // Coming-soon hub renders lightweight EmptyState fallback with zero RPC invocations.
  const { html, calls } = renderComingSoonHub();
  assert.equal(html.includes('data-evaluation-mode="coming-soon"'), true);
  assert.equal(html.includes("~/.hikoo/evaluation/"), true);
  assert.equal(calls.length, 0);

  // Coming-soon drawer renders null with zero RPC invocations.
  assert.equal(EvaluationDrawerApp({}), null);
  assert.equal(EvaluationDrawerApp({ evaluationMode: "coming-soon" }), null);

  // Explicit enabled mode restores both inner apps.
  const enabledHub = EvaluationHubApp({ evaluationMode: "enabled" });
  const enabledDrawer = EvaluationDrawerApp({ evaluationMode: "enabled" });
  assert.ok(enabledHub && typeof enabledHub.type === "function");
  assert.equal(enabledHub.type.name, "EvaluationHubAppEnabled");
  assert.ok(enabledDrawer && typeof enabledDrawer.type === "function");
  assert.equal(enabledDrawer.type.name, "EvaluationDrawerAppEnabled");

  // Enabled publish flow returns to the independent "evaluation" bookmark.
  const hubSrc = readFileSync(evalSrc("components/EvaluationHubApp.tsx"), "utf8");
  assert.equal(hubSrc.includes('originBookmark: "evaluation"'), true);
  assert.equal(hubSrc.includes('returnPageId: "evaluation"'), true);
});
