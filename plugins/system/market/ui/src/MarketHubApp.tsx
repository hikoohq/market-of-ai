import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { normalizeScenarioRef, type ShellFocusPayload } from "@hikoo-core/ai-law-contracts";
import { Button, PaperSegmented, PaperToastProvider, StatusBadge, useUiBridge, useUiEvent, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { MarketCatalogItem, MarketCatalogView } from "@hikoo-plugins/system-shared/browser";
import { pt } from "./i18n.js";
import { clearConsumedHashFocus, marketHashFocus, readBrowseFocus, readInstalledFocus } from "./market-intent.js";
import { MarketAdopted, type InstalledFocusRequest } from "./components/MarketAdopted.js";
import { MarketBrowsePanel, type BrowseFocusRequest, type PublishLaunchRequest } from "./components/MarketBrowsePanel.js";
import type { MarketPublicationMode } from "./components/MarketPublicationPanel.js";
import { useMarketAdopted } from "./useMarketAdopted.js";
import { useMarketNavigation } from "./useMarketNavigation.js";
import { usePluginInventory } from "./usePluginInventory.js";

type MarketSubView = "browse" | "installed";

const DEFAULT_PLATFORM_ORIGIN = "https://hikoohq.com";

function normalizePlatformOrigin(raw?: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_PLATFORM_ORIGIN;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.origin;
  } catch {
    // Fall back to default origin.
  }
  return DEFAULT_PLATFORM_ORIGIN;
}

const VALID_PUBLISH_MODES = new Set<string>([
  "skill", "skillById", "skillContribution", "mcp", "mcpRevision", "mcpContribution",
  "identity", "identityRevision", "identityContribution",
  "group_template", "group_templateRevision", "group_templateContribution",
  "secretary_template", "secretary_templateRevision", "secretary_templateContribution",
  "provider_preset", "provider_presetRevision", "provider_presetContribution",
  "telegram",
]);

function resolvePublishMode(action?: string): MarketPublicationMode {
  return action && VALID_PUBLISH_MODES.has(action) ? (action as MarketPublicationMode) : "identity";
}

function initialPublishRequest(
  navigateBack: (pageId: string) => void,
): PublishLaunchRequest | null {
  const focus = marketHashFocus(window.location.hash);
  if (!focus) return null;
  if (focus.tab === "publish" || focus.action === "publish") {
    const returnPageId = focus.returnPageId;
    const companionScenarioRef = normalizeScenarioRef(focus.companionScenarioRef);
    return {
      seq: Date.now(),
      mode: focus.tab === "publish" ? resolvePublishMode(focus.action) : "identity",
      ...(focus.itemId ? { localId: focus.itemId } : {}),
      ...(companionScenarioRef ? { companionScenarioRef } : {}),
      ...(returnPageId ? { onReturn: () => navigateBack(returnPageId) } : {}),
    };
  }
  return null;
}

function initialFocusState(): {
  view: MarketSubView;
  installedFocus: InstalledFocusRequest | null;
  browseFocus: BrowseFocusRequest | null;
} {
  const focus = marketHashFocus(window.location.hash);
  const installed = readInstalledFocus(focus);
  if (installed) {
    return {
      view: "installed",
      installedFocus: installed.itemId
        ? {
            itemId: installed.itemId,
            ...(installed.action ? { action: installed.action } : {}),
            ...(installed.intentVersion ? { intentVersion: installed.intentVersion } : {}),
            ...(installed.intentCommit ? { intentCommit: installed.intentCommit } : {}),
            seq: 1,
          }
        : null,
      browseFocus: null,
    };
  }
  const browse = readBrowseFocus(focus);
  if (browse) {
    return {
      view: "browse",
      installedFocus: null,
      browseFocus: { itemId: browse.itemId, seq: 1 },
    };
  }
  return { view: "browse", installedFocus: null, browseFocus: null };
}

export function MarketHubApp() {
  return (
    <PaperToastProvider>
      <MarketHubAppInner />
    </PaperToastProvider>
  );
}

function MarketHubAppInner() {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");
  const navigateBack = useCallback((pageId: string) => {
    if (!bridge) return;
    void bridge.invoke("shell.navigate", { pageId }).catch(() => {});
  }, [bridge]);

  const initial = useMemo(() => initialFocusState(), []);
  const [marketView, setMarketView] = useState<MarketSubView>(initial.view);
  const [installedFocus, setInstalledFocus] = useState<InstalledFocusRequest | null>(initial.installedFocus);
  const [browseFocus, setBrowseFocus] = useState<BrowseFocusRequest | null>(initial.browseFocus);
  const [adoptedBusy, setAdoptedBusy] = useState(false);
  const [platformOrigin, setPlatformOrigin] = useState(DEFAULT_PLATFORM_ORIGIN);
  const [catalogItems, setCatalogItems] = useState<MarketCatalogItem[]>([]);
  const [publishRequest, setPublishRequest] = useState<PublishLaunchRequest | null>(() => initialPublishRequest(navigateBack));
  const [browseRefreshSeq, setBrowseRefreshSeq] = useState(0);
  const [browseLoading, setBrowseLoading] = useState(false);
  const focusSeqRef = useRef(1);
  const catalogLoadedOnceRef = useRef(false);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<{ origin?: string }>("market.publish.account", {})
      .then((res) => {
        if (alive) setPlatformOrigin(normalizePlatformOrigin(res?.origin));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge]);

  const adopted = useMarketAdopted();
  const { reload: reloadAdopted } = adopted;
  const pluginInventory = usePluginInventory(
    () => {
      void reloadAdopted(false);
    },
    () => {
      void reloadAdopted(false);
    },
  );
  const { reload: reloadInventory } = pluginInventory;

  const handleCatalogLoaded = useCallback((next: MarketCatalogView) => {
    catalogLoadedOnceRef.current = true;
    setCatalogItems(next.items);
  }, []);

  const refreshCatalogItems = useCallback(async (refresh: boolean) => {
    if (!bridge) return;
    try {
      const next = await bridge.invoke<MarketCatalogView>("market.list", { refresh });
      if (next?.items) {
        catalogLoadedOnceRef.current = true;
        setCatalogItems(next.items);
      }
    } catch {
      // Keep existing cached catalog items when online refresh is temporarily unreachable.
    }
  }, [bridge]);

  // When landing directly on Installed via deep link, fetch cached online catalog once so plugins can detect updates.
  useEffect(() => {
    if (marketView !== "installed" || catalogLoadedOnceRef.current || !bridge) return;
    void refreshCatalogItems(false);
  }, [bridge, marketView, refreshCatalogItems]);

  const openMarket = useCallback(() => {
    setMarketView("browse");
  }, []);

  const openBrowseItem = useCallback((itemId: string) => {
    setMarketView("browse");
    setPublishRequest(null);
    setBrowseFocus({ itemId: itemId.trim(), seq: ++focusSeqRef.current });
    void reloadInventory();
  }, [reloadInventory]);

  const openInstalled = useCallback(
    (
      itemId?: string,
      options?: { action?: string; intentVersion?: string; intentCommit?: string },
    ) => {
      setMarketView("installed");
      setBrowseFocus(null);
      if (itemId && itemId.trim()) {
        setInstalledFocus({
          itemId: itemId.trim(),
          ...(options?.action ? { action: options.action } : {}),
          ...(options?.intentVersion ? { intentVersion: options.intentVersion } : {}),
          ...(options?.intentCommit ? { intentCommit: options.intentCommit } : {}),
          seq: ++focusSeqRef.current,
        });
      } else {
        setInstalledFocus(null);
      }
      void reloadAdopted(false);
      void reloadInventory();
    },
    [reloadAdopted, reloadInventory],
  );

  const handleConsumeBrowseFocus = useCallback((seq: number) => {
    setBrowseFocus((prev) => (prev && prev.seq <= seq ? null : prev));
  }, []);

  const updates = useMemo(
    () => adopted.copies.filter((copy) => copy.type !== "provider_preset" && Boolean(copy.update)),
    [adopted.copies],
  );
  const marketNavigation = useMarketNavigation(openMarket);

  const handleFocus = useCallback((payload: ShellFocusPayload) => {
    const installedTarget = readInstalledFocus(payload);
    if (installedTarget) {
      openInstalled(installedTarget.itemId, {
        action: installedTarget.action,
        intentVersion: installedTarget.intentVersion,
        intentCommit: installedTarget.intentCommit,
      });
      return;
    }
    const browseTarget = readBrowseFocus(payload);
    if (browseTarget) {
      openBrowseItem(browseTarget.itemId);
      return;
    }
    if (payload.tab === "publish" || payload.tab === "market" || payload.intentId || payload.action === "publish") {
      setBrowseFocus(null);
      setMarketView("browse");
      if (payload.tab === "publish" || (payload.action === "publish" && payload.itemId)) {
        const returnPageId = payload.returnPageId;
        const companionScenarioRef = normalizeScenarioRef(payload.companionScenarioRef);
        setPublishRequest({
          seq: Date.now(),
          mode: payload.tab === "publish" ? resolvePublishMode(payload.action) : "identity",
          ...(payload.itemId ? { localId: payload.itemId } : {}),
          ...(companionScenarioRef ? { companionScenarioRef } : {}),
          ...(returnPageId ? { onReturn: () => navigateBack(returnPageId) } : {}),
        });
      }
    }
  }, [navigateBack, openBrowseItem, openInstalled]);

  useUiEvent("shell.focus", (raw) => {
    if (raw && typeof raw === "object") {
      handleFocus(raw as ShellFocusPayload);
    }
  });

  useEffect(() => {
    const hashFocus = marketHashFocus(window.location.hash);
    if (hashFocus?.intentId || readInstalledFocus(hashFocus) || readBrowseFocus(hashFocus)) {
      const cleaned = clearConsumedHashFocus(window.location.hash);
      if (cleaned !== window.location.hash) {
        window.history.replaceState(null, "", cleaned || window.location.pathname + window.location.search);
      }
    }
  }, []);

  const viewLocalIdentity = useCallback((localId: string) => {
    if (!bridge) return;
    void bridge.invoke("shell.navigate", {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "identities",
      itemId: localId,
    }).catch(() => {});
  }, [bridge]);

  const handleInstalledApplied = useCallback(() => {
    void reloadAdopted(false);
    void reloadInventory();
  }, [reloadAdopted, reloadInventory]);

  const totalInstalledCount = pluginInventory.installedPluginCount + adopted.copies.length;

  return (
    <main className="path-root path-market-root" id="market-page" data-dialog-inert-root="">
      <div className="path-market-source">
        <div className="path-market-subnav">
          <div className="path-market-subnav-left">
            <PaperSegmented
              size="small"
              ariaLabel={en ? "Plugins and Market view" : "插件与市场视图"}
              value={marketView}
              options={[
                { value: "browse", label: en ? "Discover" : "发现" },
                {
                  value: "installed",
                  label: en ? "Installed" : "已安装",
                  count: totalInstalledCount > 0 ? totalInstalledCount : undefined,
                },
              ]}
              onChange={(next) => {
                if (adoptedBusy) return;
                const view = next as MarketSubView;
                setMarketView(view);
                if (view === "installed") {
                  setBrowseFocus(null);
                  setInstalledFocus(null);
                  void reloadAdopted(false);
                  void reloadInventory();
                }
              }}
            />
            {pluginInventory.errorCount > 0 && marketView !== "installed" && (
              <button
                type="button"
                className="market-subnav-alert"
                onClick={() => openInstalled()}
              >
                <StatusBadge tone="error">
                  {en
                    ? `${pluginInventory.errorCount} plugin issue(s)`
                    : `${pluginInventory.errorCount} 项插件异常`}
                </StatusBadge>
              </button>
            )}
          </div>
          <div className="path-market-subnav-right">
            {marketView === "browse" && !publishRequest && (
              <>
                {updates.length > 0 && (
                  <Button size="small" onClick={() => openInstalled()}>
                    {pt("path.adopted.count", { count: updates.length })}
                  </Button>
                )}
                <Button
                  size="small"
                  variant="quiet"
                  disabled={adoptedBusy}
                  onClick={() => setPublishRequest({ seq: Date.now(), mode: "identity" })}
                >
                  {en ? "Publish / Update" : "发布 / 更新"}
                </Button>
                <Button
                  size="small"
                  variant="quiet"
                  data-action="refresh-catalog"
                  busy={browseLoading}
                  disabled={adoptedBusy}
                  title={en ? "Fetch latest catalog from market" : "从市场拉取最新目录"}
                  onClick={() => setBrowseRefreshSeq((n) => n + 1)}
                >
                  {browseLoading ? (en ? "Refreshing…" : "刷新中…") : en ? "Refresh catalog" : "刷新目录"}
                </Button>
              </>
            )}
            {bridge?.openExternal && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => void bridge.openExternal?.(`${platformOrigin}/market`).catch(() => undefined)}
              >
                {en ? "Open Web Market ↗" : "在 Web 查看开源市场 ↗"}
              </Button>
            )}
          </div>
        </div>
        <div className="path-market-view">
          {marketView === "installed" ? (
            <MarketAdopted
              adopted={adopted}
              inventory={pluginInventory.inventory}
              inventoryLoading={pluginInventory.loading}
              inventoryLoaded={pluginInventory.loaded}
              inventoryError={pluginInventory.error}
              managementAvailable={pluginInventory.managementAvailable}
              tools={pluginInventory.tools}
              catalogItems={catalogItems}
              focusRequest={installedFocus}
              busy={adoptedBusy}
              onBusy={(busy) => { setAdoptedBusy(busy); marketNavigation.onBusy(busy); }}
              onApplied={handleInstalledApplied}
              onMarket={(pin) => {
                setBrowseFocus(null);
                if (pin) marketNavigation.onSelect(pin);
                else marketNavigation.onClear();
                openMarket();
              }}
              onOpenBrowseItem={openBrowseItem}
              reloadInventory={reloadInventory}
              refreshCatalog={refreshCatalogItems}
              onViewLocalIdentity={viewLocalIdentity}
            />
          ) : (
            <MarketBrowsePanel
              active={marketView === "browse"}
              {...marketNavigation}
              browseFocus={browseFocus}
              onConsumeBrowseFocus={handleConsumeBrowseFocus}
              inventoryLoaded={pluginInventory.loaded}
              publishRequest={publishRequest}
              onClearPublishRequest={() => setPublishRequest(null)}
              externalRefreshSeq={browseRefreshSeq}
              onLoadingChange={setBrowseLoading}
              headerActionsMoved
              updates={updates}
              adoptedCopies={adopted.copies}
              reloadAdopted={reloadAdopted}
              inventory={pluginInventory.inventory}
              managementAvailable={pluginInventory.managementAvailable}
              tools={pluginInventory.tools}
              reloadInventory={reloadInventory}
              onCatalogLoaded={handleCatalogLoaded}
              onAdopted={openInstalled}
              onViewLocalIdentity={viewLocalIdentity}
              onReturnToPage={navigateBack}
              onInstalled={handleInstalledApplied}
            />
          )}
        </div>
      </div>
    </main>
  );
}
