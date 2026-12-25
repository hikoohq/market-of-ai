import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

function installMinimalDom(t) {
  const g = globalThis;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame",
  ];
  const saved = new Map(keys.filter((k) => k in g).map((k) => [k, g[k]]));
  const windowListeners = new Map();

  class FakeNode {
    constructor(nodeType, nodeName, ownerDocument, text = "") {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
      this._text = text;
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() {
      const siblings = this.parentNode?.childNodes;
      return siblings ? (siblings[siblings.indexOf(this) + 1] ?? null) : null;
    }
    get nodeValue() { return this._text; }
    set nodeValue(v) { this._text = String(v ?? ""); }
    set textContent(v) {
      if (this.nodeType === 3 || this.nodeType === 8) { this._text = String(v ?? ""); return; }
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(v)));
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx < 0) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName, ownerDocument, ns = "http://www.w3.org/1999/xhtml") {
      super(1, tagName.toUpperCase(), ownerDocument);
      this.tagName = tagName.toUpperCase();
      this.namespaceURI = ns;
      this.attributes = new Map();
      this.dataset = {};
      this.style = { setProperty(k, v) { this[k] = String(v); }, removeProperty(k) { delete this[k]; } };
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          this.className = [...set].join(" ");
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this.className = [...set].join(" ");
        },
      };
    }
    get className() { return this.attributes.get("class") ?? ""; }
    set className(v) { this.attributes.set("class", String(v ?? "")); }
    get hidden() { return this.hasAttribute("hidden"); }
    set hidden(v) { if (v) this.setAttribute("hidden", ""); else this.removeAttribute("hidden"); }
    get inert() { return this.hasAttribute("inert"); }
    set inert(v) { if (v) this.setAttribute("inert", ""); else this.removeAttribute("inert"); }
    setAttribute(name, val) {
      this.attributes.set(name, String(val));
      if (name.startsWith("data-")) {
        this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(val);
      }
    }
    removeAttribute(name) { this.attributes.delete(name); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    hasAttribute(name) { return this.attributes.has(name); }
    addEventListener() {}
    removeEventListener() {}
    focus() {}
    findAll(pred) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c instanceof FakeElement) { if (pred(c)) out.push(c); walk(c); }
        }
      };
      walk(this);
      return out;
    }
    matches(selector) {
      return selector.split(",").some((raw) => {
        const part = raw.trim();
        if (!part) return false;
        const multiAttr = /^\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]$/.exec(part);
        if (multiAttr) {
          return this.getAttribute(multiAttr[1]) === multiAttr[2] && this.getAttribute(multiAttr[3]) === multiAttr[4];
        }
        const attrEq = /^\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]$/.exec(part);
        if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
        const attrOnly = /^\[([^\]]+)\]$/.exec(part);
        if (attrOnly) return this.hasAttribute(attrOnly[1]);
        if (part.startsWith(".")) return this.className.split(/\s+/).includes(part.slice(1));
        return this.tagName === part.toUpperCase();
      });
    }
    closest(selector) {
      for (let cur = this; cur instanceof FakeElement; cur = cur.parentNode) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    querySelectorAll(sel) { return this.findAll((el) => el.matches(sel)); }
  }

  class FakeIFrameElement extends FakeElement {}
  class FakeDocument extends FakeNode {
    constructor() {
      super(9, "#document", null);
      this.documentElement = new FakeElement("html", this);
      this.body = new FakeElement("body", this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    createElement(tag) { return new FakeElement(tag, this); }
    createElementNS(ns, tag) { return new FakeElement(tag, this, ns); }
    createTextNode(text) { return new FakeNode(3, "#text", this, String(text)); }
    createComment(text) { return new FakeNode(8, "#comment", this, String(text)); }
    addEventListener() {}
    removeEventListener() {}
    querySelector(sel) { return this.documentElement.querySelector(sel); }
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  }

  const document = new FakeDocument();
  const win = {
    document,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type, fn) {
      let set = windowListeners.get(type);
      if (!set) { set = new Set(); windowListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn); },
    dispatchWindowKeydown(evt) {
      const event = {
        key: "Escape",
        defaultPrevented: false,
        isComposing: false,
        keyCode: 27,
        target: document.body,
        preventDefault() { this.defaultPrevented = true; },
        ...evt,
      };
      for (const fn of [...(windowListeners.get("keydown") ?? [])]) fn(event);
      return event;
    },
    requestAnimationFrame: (cb) => { cb(0); return 1; },
    cancelAnimationFrame() {},
  };
  document.defaultView = win;
  g.window = win;
  g.document = document;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.requestAnimationFrame = win.requestAnimationFrame;
  g.cancelAnimationFrame = win.cancelAnimationFrame;

  t.after(() => {
    for (const k of keys) {
      if (saved.has(k)) g[k] = saved.get(k);
      else delete g[k];
    }
  });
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
