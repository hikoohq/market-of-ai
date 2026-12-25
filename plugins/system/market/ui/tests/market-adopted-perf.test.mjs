import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

async function loadMarketPerfHarness() {
  const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
  const stubPlugin = {
    name: "market-perf-stubs",
    setup(b) {
      b.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
        path: args.path,
        namespace: "react-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
        contents: [
          "let slots = [];",
          "let idx = 0;",
          "let pendingEffects = [];",
          "let cleanups = new Map();",
          "export function __reset() {",
          "  for (const fn of cleanups.values()) fn?.();",
          "  slots = []; idx = 0; pendingEffects = []; cleanups.clear();",
          "}",
          "export function __beginRender() { idx = 0; pendingEffects = []; }",
          "export function __flushEffects() {",
          "  for (const eff of pendingEffects) {",
          "    const prev = cleanups.get(eff.slot);",
          "    if (prev) prev();",
          "    const next = eff.fn();",
          "    cleanups.set(eff.slot, typeof next === 'function' ? next : null);",
          "  }",
          "  pendingEffects = [];",
          "}",
          "const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));",
          "export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });",
          "export const Fragment = Symbol.for('react.fragment');",
          "export function useState(init) {",
          "  const i = idx++;",
          "  if (!(i in slots)) {",
          "    const entry = { value: typeof init === 'function' ? init() : init, set: null };",
          "    entry.set = (v) => { entry.value = typeof v === 'function' ? v(entry.value) : v; };",
          "    slots[i] = entry;",
          "  }",
          "  return [slots[i].value, slots[i].set];",
          "}",
          "export function useRef(init) {",
          "  const i = idx++;",
          "  if (!(i in slots)) slots[i] = { current: init };",
          "  return slots[i];",
          "}",
          "export function useEffect(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) {",
          "    slots[i] = { deps };",
          "    pendingEffects.push({ slot: i, fn });",
          "  }",
          "}",
          "export const useLayoutEffect = useEffect;",
          "export function useMemo(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn() };",
          "  return slots[i].value;",
          "}",
          "export function useCallback(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn };",
          "  return slots[i].value;",
          "}",
          "export const jsx = createElement;",
          "export const jsxs = createElement;",
          "export default { createElement, Fragment, useState, useEffect, useMemo, useCallback, useRef };",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/react$/ }, () => ({
        path: "weaver-react-stub",
        namespace: "weaver-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "weaver-stub" }, () => ({
        contents: [
          "let activeBridge = null;",
          "let lastBrowsePanelProps = null;",
          "const listeners = new Map();",
          "export function __setBridge(b) { activeBridge = b; }",
          "export function __getBrowsePanelProps() { return lastBrowsePanelProps; }",
          "export function __setBrowsePanelProps(p) { lastBrowsePanelProps = p; }",
          "export function __clearState() { listeners.clear(); lastBrowsePanelProps = null; }",
          "export function __emitEvent(topic, payload) {",
          "  const set = listeners.get(topic);",
          "  if (!set) return;",
          "  for (const fn of [...set]) fn(payload);",
          "}",
          "const noop = () => null;",
          "export const Button = noop;",
          "export const PaperSegmented = noop;",
          "export const PaperToastProvider = ({ children }) => children;",
          "export const StatusBadge = noop;",
          "export const AvatarBadge = noop, EmptyState = noop, FilterBar = noop, ListDetailLayout = noop, TagBookmarkBar = noop, WorkbenchList = noop;",
          "export const EMPTY_FILTER_STATE = { query: '', values: {} };",
          "export const buildTagBookmarkOptions = () => [];",
          "export const hasActiveFilters = () => false;",
          "export const resolveAvatarSrc = (src) => src;",
          "export const useCardDensity = () => ({ density: 'compact', setDensity() {} });",
          "export const useViewportTier = () => 'desktop';",
          "export const formatVortexError = (e) => String(e ?? '');",
          "const stableToast = { push() {} };",
          "export const usePaperToast = () => stableToast;",
          "export const useUiBridge = () => activeBridge;",
          "export const useUiLocale = () => 'zh-CN';",
          "export function useUiEvent(topic, handler) {",
          "  let set = listeners.get(topic);",
          "  if (!set) listeners.set(topic, (set = new Set()));",
          "  set.add(handler);",
          "}",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^\.\/components\/(?:MarketAdopted|MarketBrowsePanel)\.js$/ }, (args) => ({
        path: args.path,
        namespace: "comp-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "comp-stub" }, () => ({
        contents: [
          "import { __setBrowsePanelProps } from '@hikoo-core/ai-weaver-ui/react';",
          "export const MarketAdopted = () => null;",
          "export const MarketBrowsePanel = (props) => { __setBrowsePanelProps(props); return null; };",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^\.\/usePluginInventory\.js$/ }, () => ({
        path: "inv-stub",
        namespace: "inv-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "inv-stub" }, () => ({
        contents: "export const usePluginInventory = () => ({ plugins: [], loading: false, reload: async () => {} });",
        loader: "js",
      }));
      b.onResolve({ filter: /^\.\/useMarketNavigation\.js$/ }, () => ({
        path: "nav-stub",
        namespace: "nav-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "nav-stub" }, () => ({
        contents: "export const useMarketNavigation = () => ({ openLocalResource() {} });",
        loader: "js",
      }));
    },
  };
  const built = await esbuild({
    stdin: {
      contents:
        'export { __reset, __beginRender, __flushEffects } from "react";\n' +
        'export { MARKET_CATALOG_REFRESHED_EVENT } from "@hikoo-core/ai-law-contracts";\n' +
        'export { __setBridge, __getBrowsePanelProps, __clearState, __emitEvent } from "@hikoo-core/ai-weaver-ui/react";\n' +
        'export { useMarketAdopted } from "./useMarketAdopted.ts";\n' +
        'export { MarketHubApp } from "./MarketHubApp.tsx";\n' +
        'export { MarketCatalogList } from "./components/MarketCatalogList.tsx";\n',
      resolveDir,
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [stubPlugin],
  });
  const code = built.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

function collectNodes(node) {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "function") {
    collectNodes(node.type(node.props ?? {}));
  }
  const kids = node.props?.children;
  if (Array.isArray(kids)) {
    for (const c of kids) collectNodes(c);
  } else if (kids) {
    collectNodes(kids);
  }
  if (Array.isArray(node.children)) {
    for (const c of node.children) collectNodes(c);
  }
}

/** First element, anywhere in a rendered tree or its props, that `matches`. */
function findElement(node, matches) {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, matches);
      if (found) return found;
    }
    return undefined;
  }
  if (!("type" in node && "props" in node)) return undefined;
  return matches(node) ? node : findElement([...Object.values(node.props ?? {}), ...(node.children ?? [])], matches);
}

describe("MarketCatalogList redraws", () => {
  it("keeps its card builder while only the selection, a loading state or the page's callbacks change", async () => {
    const mod = await loadMarketPerfHarness();
    mod.__reset();
    mod.__setBridge({ openExternal() {} });
    const item = { id: "skills/review", type: "skill", name: "代码评审", summary: "", version: "1.0.0", commit_sha: "a", source: "official" };
    const catalog = { items: [item] };
    const opened = [];
    const list = (props) => {
      mod.__beginRender();
      const tree = mod.MarketCatalogList({ title: "", catalog, loading: false, error: "", onRefresh() {}, ...props });
      mod.__flushEffects();
      return findElement(tree, (node) => typeof node.props?.card === "function").props;
    };
    try {
      const first = list({ onOpen: () => opened.push("first") });
      const metaLine = findElement(first.card(item).meta, (node) => node.props?.className === "market-card-meta-line");
      const second = list({ onOpen: () => opened.push("second"), selectionKey: 1, selectedId: item.id, loading: true });
      assert.equal(second.card, first.card);

      // A card drawn earlier still opens through the page's current callback, and not while it is busy.
      metaLine.props.onClick();
      assert.deepEqual(opened, ["second"]);
      list({ onOpen: () => opened.push("busy"), busy: true });
      metaLine.props.onClick();
      assert.deepEqual(opened, ["second"]);
    } finally {
      mod.__reset();
      mod.__clearState();
    }
  });
});

describe("Items 7 & 8: market-of-ai MarketHubApp single initial adopted load and useMarketAdopted hidden hibernation", () => {
  it("Item 8: useMarketAdopted sends 0 market.adopted.list RPCs while hidden, coalesces N opendata bursts into 1 reload on return, and converges on throne.reconnected", async () => {
    const mod = await loadMarketPerfHarness();
    mod.__reset();
    mod.__clearState();

    const docListeners = new Map();
    const prevDocument = globalThis.document;
    const fakeDocument = {
      hidden: false,
      documentElement: { dataset: {} },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
    };
    globalThis.document = fakeDocument;

    try {
      const calls = [];
      mod.__setBridge({
        invoke: async (method, params) => {
          calls.push({ method, params });
          if (method === "market.adopted.list") return { copies: [] };
          return {};
        },
      });

      const render = () => {
        mod.__beginRender();
        const res = mod.useMarketAdopted();
        mod.__flushEffects();
        return res;
      };

      // 1. Initial mount loads once.
      render();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.filter((c) => c.method === "market.adopted.list").length, 1);
      calls.length = 0;

      // 2. Hide -> 0 changes -> visible => 0 RPCs.
      mod.__emitEvent("shell.visibility", { visible: false });
      mod.__emitEvent("shell.visibility", { visible: true });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.length, 0);

      // 3. Hide -> 5 opendata.changed bursts => 0 RPCs while hidden, 1 coalesced reload on visible return!
      mod.__emitEvent("shell.visibility", { visible: false });
      for (let i = 0; i < 5; i++) {
        mod.__emitEvent("opendata.changed", { kind: "skill" });
      }
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.length, 0);

      mod.__emitEvent("shell.visibility", { visible: true });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.filter((c) => c.method === "market.adopted.list").length, 1);
      calls.length = 0;

      // 4. Occluded window (document.hidden = true) + throne.reconnected => 0 while hidden, 1 on shell.visibility=true!
      fakeDocument.hidden = true;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      mod.__emitEvent("throne.reconnected", {});
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.length, 0);

      mod.__emitEvent("shell.visibility", { visible: true });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.filter((c) => c.method === "market.adopted.list").length, 1);
      calls.length = 0;

      // 5. Item 6: MARKET_CATALOG_REFRESHED_EVENT reloads immediately (refresh:false) when visible,
      //    and hibernates + coalesces into 1 reload(false) when hidden!
      fakeDocument.hidden = false;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      mod.__emitEvent(mod.MARKET_CATALOG_REFRESHED_EVENT, { refreshedAt: "2026-12-25T10:00:00Z", itemCount: 42 });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0], { method: "market.adopted.list", params: { refresh: false } });
      calls.length = 0;

      mod.__emitEvent("shell.visibility", { visible: false });
      mod.__emitEvent(mod.MARKET_CATALOG_REFRESHED_EVENT, { refreshedAt: "2026-12-25T14:00:00Z", itemCount: 43 });
      mod.__emitEvent(mod.MARKET_CATALOG_REFRESHED_EVENT, { refreshedAt: "2026-12-25T18:00:00Z", itemCount: 44 });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.length, 0);

      mod.__emitEvent("shell.visibility", { visible: true });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0], { method: "market.adopted.list", params: { refresh: false } });
    } finally {
      mod.__reset();
      mod.__clearState();
      globalThis.document = prevDocument;
    }
  });

  it("Item 7: MarketHubApp initial browse triggers market.adopted.list exactly 1 time (2 -> 1) even when MarketBrowsePanel emits onCatalogLoaded", async () => {
    const mod = await loadMarketPerfHarness();
    mod.__reset();
    mod.__clearState();

    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = {
      location: { hash: "", pathname: "/", search: "" },
      history: { replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = {
      hidden: false,
      documentElement: { dataset: {} },
      addEventListener() {},
      removeEventListener() {},
    };

    try {
      const calls = [];
      mod.__setBridge({
        invoke: async (method, params) => {
          calls.push({ method, params });
          if (method === "market.adopted.list") return { copies: [] };
          if (method === "market.publish.account") return { origin: "https://hikoohq.com" };
          return {};
        },
      });

      const wrapper = mod.MarketHubApp();
      const Inner = wrapper.props.children.type;
      const render = () => {
        mod.__beginRender();
        const tree = Inner();
        mod.__flushEffects();
        collectNodes(tree);
        return tree;
      };

      render();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.filter((c) => c.method === "market.adopted.list").length, 1);

      // MarketBrowsePanel finishes initial market.list and notifies onCatalogLoaded: MUST NOT double-call market.adopted.list!
      const browseProps = mod.__getBrowsePanelProps();
      assert.equal(typeof browseProps?.onCatalogLoaded, "function");
      browseProps.onCatalogLoaded({ items: [] });
      render();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.filter((c) => c.method === "market.adopted.list").length, 1);
    } finally {
      mod.__reset();
      mod.__clearState();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });
});
