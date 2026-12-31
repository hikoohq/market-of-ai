import type { MarketPin } from "@hikoo-plugins/system-shared/browser";
import { normalizeScenarioRef, type ShellNavigatePayload } from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";

export type MarketFocus = Pick<ShellNavigatePayload, "pageId" | "tab" | "itemId" | "intentVersion" | "intentCommit" | "intentId" | "action" | "returnPageId" | "workspaceId" | "secretaryId" | "companionScenarioRef">;

export function marketHashFocus(hash: string): MarketFocus | null {
  if (!hash.startsWith("#embedded?")) return null;
  const params = new URLSearchParams(hash.slice("#embedded?".length));
  const raw = Object.fromEntries(params) as Record<string, unknown>;
  if (typeof raw.companionScenarioRef === "string") {
    try {
      raw.companionScenarioRef = normalizeScenarioRef(JSON.parse(raw.companionScenarioRef));
    } catch {
      delete raw.companionScenarioRef;
    }
  }
  return raw as MarketFocus;
}

const TRANSIENT_FOCUS_KEYS = ["tab", "action", "itemId", "intentId", "intentVersion", "intentCommit", "returnPageId", "workspaceId", "secretaryId", "companionScenarioRef"] as const;

export function clearConsumedHashFocus(hash: string): string {
  if (!hash.startsWith("#embedded?")) return hash;
  const params = new URLSearchParams(hash.slice("#embedded?".length));
  for (const key of TRANSIENT_FOCUS_KEYS) params.delete(key);
  return params.size ? `#embedded?${params}` : "";
}

export type MarketIntent =
  | { key: string; pin: MarketPin; returnPageId?: string }
  | { key: string; error: string; returnPageId?: string }
  | { key: null };

const MARKET_INTENT_PAGES = new Set(["market", "plugin-hikoo-market"]);

export interface MarketInstalledFocus {
  itemId?: string;
  action?: string;
  intentVersion?: string;
  intentCommit?: string;
}

export interface MarketBrowseFocus {
  itemId: string;
  returnPageId?: string;
}

export interface DiscoverBrowseCandidate {
  id: string;
  nativePluginId?: string;
  runtimePlugin?: { id: string };
}

export function readInstalledFocus(focus: MarketFocus | null): MarketInstalledFocus | null {
  if (!focus) return null;
  if (focus.pageId === "settings" && focus.tab === "plugins") {
    return focus.itemId ? { itemId: focus.itemId } : {};
  }
  if (focus.pageId && !MARKET_INTENT_PAGES.has(focus.pageId)) return null;
  if (focus.tab !== "installed" && focus.tab !== "adopted") return null;
  const itemId = focus.itemId?.trim() || undefined;
  const action = focus.action?.trim() || undefined;
  const intentVersion = focus.intentVersion?.trim() || undefined;
  const intentCommit = focus.intentCommit?.trim() || undefined;
  return {
    ...(itemId ? { itemId } : {}),
    ...(action ? { action } : {}),
    ...(intentVersion ? { intentVersion } : {}),
    ...(intentCommit ? { intentCommit } : {}),
  };
}

export function readBrowseFocus(focus: MarketFocus | null): MarketBrowseFocus | null {
  if (focus?.tab !== "market" || (focus.pageId && !MARKET_INTENT_PAGES.has(focus.pageId))) return null;
  const itemId = focus.itemId?.trim();
  if (!itemId || focus.intentId || focus.intentVersion || focus.intentCommit) return null;
  return { itemId, ...(focus.returnPageId ? { returnPageId: focus.returnPageId } : {}) };
}

export function findDiscoverBrowseTarget<T extends DiscoverBrowseCandidate>(
  items: readonly T[] | undefined,
  itemId: string | undefined,
): T | undefined {
  const needle = itemId?.trim();
  if (!needle || !items?.length) return undefined;
  const runtimePrefix = "runtime:";
  const runtimeTargetId = needle.startsWith(runtimePrefix) ? needle.slice(runtimePrefix.length).trim() : needle;
  if (!runtimeTargetId) return undefined;
  const runtimeRow = `${runtimePrefix}${runtimeTargetId}`;
  return (
    items.find((row) => row.id === needle) ??
    items.find((row) => row.nativePluginId === runtimeTargetId || row.runtimePlugin?.id === runtimeTargetId) ??
    items.find((row) => row.id === runtimeRow)
  );
}

export function readMarketIntent(focus: MarketFocus | null, locale?: string): MarketIntent | null {
  if (focus?.tab !== "market" || (focus.pageId && !MARKET_INTENT_PAGES.has(focus.pageId))) return null;
  const { itemId, intentVersion, intentCommit, intentId, returnPageId } = focus;
  if (!intentId && !itemId && !intentVersion && !intentCommit) return { key: null };
  if (readBrowseFocus(focus)) return { key: null };
  const returnMeta = returnPageId ? { returnPageId } : {};
  const key = intentId || JSON.stringify([itemId, intentVersion, intentCommit]);
  const isEn = !(locale ?? i18n.get() ?? "zh-CN").toLowerCase().startsWith("zh");
  if (!itemId || !intentVersion || !intentCommit) {
    const missing = [!itemId && "id", !intentVersion && "version", !intentCommit && "commit"].filter(Boolean);
    return {
      key,
      error: isEn
        ? `Install link is missing ${missing.join(", ")}.`
        : "安装链接缺少 " + missing.join("、") + "。",
      ...returnMeta,
    };
  }
  if (!/^[0-9a-f]{40}$/i.test(intentCommit)) {
    return {
      key,
      error: isEn
        ? "Install link commit must be a 40-character Git commit SHA."
        : "安装链接的 commit 必须是 40 位 Git 提交。",
      ...returnMeta,
    };
  }
  return { key, pin: { id: itemId, version: intentVersion, commit: intentCommit.toLowerCase() }, ...returnMeta };
}

export function formatMarketHarnessLabel(harnessId: string, en: boolean): string {
  switch (harnessId) {
    case "codex-cli":
      return "Codex CLI";
    case "claude-code-cli":
      return "Claude Code CLI";
    case "antigravity-desktop":
      return en ? "Antigravity Desktop" : "Antigravity 桌面端";
    case "opencode-cli":
      return "OpenCode CLI";
    default:
      return harnessId;
  }
}
