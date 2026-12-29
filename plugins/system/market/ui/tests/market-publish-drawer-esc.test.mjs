import { installFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

function installMinimalDom(t) {
  const { document, window: win, restore } = installFakeDom();
  win.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  win.requestAnimationFrame = (cb) => { cb(0); return 1; };
  win.cancelAnimationFrame = () => {};
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;
  win.dispatchWindowKeydown = (evt) => {
    const event = {
      key: "Escape",
      defaultPrevented: false,
      isComposing: false,
      keyCode: 27,
      target: document.body,
      preventDefault() { this.defaultPrevented = true; },
      ...evt,
    };
    win.dispatchEvent({ type: "keydown", ...event });
    return event;
  };
  t.after(restore);
  return { document, win };
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

test("F-14 (market-of-ai): publish drawer Esc guards IME composition, defaultPrevented, and active child overlays, and still closes cleanly otherwise", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "market-f14-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const outfile = join(tmp, "bundle.cjs");
  const require = createRequire(import.meta.url);
  const reactRoot = dirname(require.resolve("react/package.json"));
  const reactDomRoot = dirname(require.resolve("react-dom/package.json"));

  const stubPublicationPanelPlugin = {
    name: "stub-market-publication-panel",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^\.\/MarketPublicationPanel\.js$/ }, () => ({
        path: "stub:MarketPublicationPanel",
        namespace: "stub",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        loader: "tsx",
        contents: `
          import React from "react";
          export function MarketPublicationPanel() {
            return React.createElement("div", { "data-stub-pub-panel": "true" }, React.createElement("input", { "data-stub-input": "true" }));
          }
        `,
      }));
    },
  };

  await build({
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile,
    jsx: "automatic",
    logLevel: "silent",
    alias: { react: reactRoot, "react-dom": reactDomRoot },
    define: { "process.env.NODE_ENV": '"development"' },
    plugins: [stubPublicationPanelPlugin],
    stdin: {
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
      loader: "tsx",
      contents: `
        import React, { act } from "react";
        import { createRoot } from "react-dom/client";
        import { UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
        import { MarketPublishDrawerApp } from "../src/components/MarketPublishDrawerApp.tsx";
        export { React, act, createRoot, UiBridgeProvider, MarketPublishDrawerApp };
      `,
    },
  });

  const OrigMessageChannel = globalThis.MessageChannel;
  const channels = [];
  globalThis.MessageChannel = class extends OrigMessageChannel {
    constructor() { super(); channels.push(this); }
  };
  t.after(() => {
    for (const ch of channels) { ch.port1.close(); ch.port2.close(); }
    globalThis.MessageChannel = OrigMessageChannel;
  });

  const { React, act, createRoot, UiBridgeProvider, MarketPublishDrawerApp } = require(outfile);
  const { document, win } = installMinimalDom(t);
  const container = document.createElement("div");
  document.body.appendChild(container);

  const closeCalls = [];
  const bridge = {
    pluginId: "hikoo.market",
    getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "reduced", sound: false }),
    onPreferencesChange: () => () => {},
    onEvent: () => () => {},
    invoke: async (method, params) => {
      if (method === "shell.overlay.marketPublishState") {
        return { open: true, request: { seq: 1, mode: "identity" } };
      }
      if (method === "shell.overlay.setMarketPublish") {
        closeCalls.push(params);
        return { ok: true };
      }
      if (method === "market.list") return { items: [] };
      return {};
    },
  };

  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        React.createElement(
          UiBridgeProvider,
          { bridge, scrollbars: "native" },
          React.createElement(MarketPublishDrawerApp, null),
        ),
      );
      await flush();
    });

    const isDrawerOpen = () => container.findAll((el) => el.className.includes("publish-drawer-root")).length === 1;
    const inputEl = container.findAll((el) => el.hasAttribute("data-stub-input"))[0];
    assert.equal(isDrawerOpen(), true, "publish drawer must start open");
    assert.ok(inputEl);

    // 1. IME composition (isComposing=true and keyCode=229) must NOT close drawer
    await act(async () => { win.dispatchWindowKeydown({ key: "Escape", isComposing: true, target: inputEl }); });
    assert.equal(isDrawerOpen(), true, "Esc during isComposing=true must keep drawer open");
    assert.equal(closeCalls.length, 0);

    await act(async () => { win.dispatchWindowKeydown({ key: "Escape", keyCode: 229, target: inputEl }); });
    assert.equal(isDrawerOpen(), true, "Esc with keyCode=229 must keep drawer open");
    assert.equal(closeCalls.length, 0);

    // 2. Already defaultPrevented Esc must NOT close drawer
    await act(async () => { win.dispatchWindowKeydown({ key: "Escape", defaultPrevented: true, target: inputEl }); });
    assert.equal(isDrawerOpen(), true, "already-prevented Esc must keep drawer open");
    assert.equal(closeCalls.length, 0);

    // 3. Active child overlays (.paper-popover, [role="listbox"], [role="alertdialog"]) must block drawer close
    for (const makeOverlay of [
      () => { const el = document.createElement("div"); el.className = "paper-popover"; return el; },
      () => { const el = document.createElement("div"); el.setAttribute("role", "listbox"); return el; },
      () => { const el = document.createElement("div"); el.setAttribute("role", "alertdialog"); return el; },
    ]) {
      const overlay = makeOverlay();
      document.body.appendChild(overlay);
      await act(async () => { win.dispatchWindowKeydown({ key: "Escape", target: inputEl }); });
      assert.equal(isDrawerOpen(), true, "active child overlay must prevent closing publish drawer");
      assert.equal(closeCalls.length, 0);
      document.body.removeChild(overlay);
    }

    // 4. Anti-case: background hidden dialog must NOT block closing the drawer on plain Escape
    const hiddenWrap = document.createElement("div");
    hiddenWrap.hidden = true;
    const bgDialog = document.createElement("div");
    bgDialog.setAttribute("role", "dialog");
    hiddenWrap.appendChild(bgDialog);
    document.body.appendChild(hiddenWrap);

    await act(async () => {
      win.dispatchWindowKeydown({ key: "Escape", target: inputEl });
      await flush();
    });
    assert.equal(isDrawerOpen(), false, "plain Escape with no active child overlays must close publish drawer");
    assert.deepEqual(closeCalls, [{ open: false }]);
    document.body.removeChild(hiddenWrap);
  } finally {
    await act(async () => { root.unmount(); });
    document.body.removeChild(container);
  }
});
