import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScenarioRef } from "@hikoo-core/ai-law-contracts";
import { AvatarBadge, Button, formatGroupTemplateModelSummary, marketPin, nextSelectionAfterCatalogRefresh, resolveAvatarSrc, usePaperToast, useUiBridge, useUiEvent, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { MarketAdoptedCopy, MarketCatalogView, MarketPin, PurposeTemplateType } from "@hikoo-plugins/system-shared/browser";
import { errorText } from "../identity-model.js";
import { findDiscoverBrowseTarget } from "../market-intent.js";
import { formatGroupLeadFact } from "../market-validation.js";
import {
  mergeDiscoverCatalog,
  runtimeRowId,
  type DiscoverCatalogRow,
  type PluginInventory,
  type ShellToolEntry,
} from "../plugin-inventory.js";
import { BundledPluginDetail } from "./BundledPluginDetail.js";
import { MarketCatalogList } from "./MarketCatalogList.js";
import { MarketInstallPanel } from "./MarketInstallPanel.js";
import { MarketPublicationPanel, type MarketPublicationMode } from "./MarketPublicationPanel.js";
import { pt } from "../i18n.js";
import {
  formatFallbackPackageName,
  popBrowseHistory,
  pushBrowseHistory,
  type MarketBrowseHistoryEntry,
  type MarketRelationEntry,
} from "../market-relations.js";

export type MarketSelection =
  | { sequence: number; pin: MarketPin; source?: "focus" | "user" | "refresh"; returnPageId?: string }
  | { sequence: number; error: string; source?: "focus" | "user" | "refresh"; returnPageId?: string };

const FOCUS_REFRESH_TTL_MS = 30_000;

const templateDirectory = { identity_template: "identity-templates", secretary_template: "secretary-templates", group_template: "group-templates" } as const;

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

export function renderDiscoverCardComposition(item: DiscoverCatalogRow, en: boolean) {
  const profile = item.card_profile;
  if (item.type === "secretary_template" && profile?.kind === "secretary_template") {
    const hasSoulBlock = Boolean(profile.soul_title || profile.soul_summary || profile.guidelines?.length);
    const identityFacts = [
      profile.identity_name ?? profile.identity_id,
      !hasSoulBlock && profile.has_soul ? (en ? "Working boundaries" : "行事边界") : undefined,
      profile.has_memory_template ? (en ? "Initial memory" : "初始记忆") : undefined,
    ].filter(Boolean).join(" · ");
    return (
      <>
        {identityFacts && <p className="market-card-composition" title={identityFacts}>{identityFacts}</p>}
        {hasSoulBlock && (
          <div className="market-card-soul" aria-label={en ? "Secretary persona summary" : "秘书人格摘要"}>
            {profile.soul_title && <strong className="market-card-soul-title">{profile.soul_title}</strong>}
            {profile.soul_summary && <p className="market-card-soul-persona">{profile.soul_summary}</p>}
            {profile.guidelines && profile.guidelines.length > 0 && (
              <div className="market-card-soul-tags">
                {profile.guidelines.slice(0, 3).map((g, idx) => (
                  <span key={idx} className="market-card-soul-tag" title={g}>{g}</span>
                ))}
              </div>
            )}
          </div>
        )}
      </>
    );
  }
  const harness = profile?.kind === "identity_template" ? profile.harness
    : item.type === "identity_template" && typeof item.compat?.target_id === "string" ? item.compat.target_id : undefined;
  let facts: Array<string | undefined> = [];
  let overflowCount: string | undefined;
  if (profile?.kind === "identity_template") {
    facts = [
      formatMarketHarnessLabel(profile.harness, en),
      profile.model,
      profile.reasoning_effort,
      profile.tool_count > 0 ? (en ? `${profile.tool_count} tools` : `${profile.tool_count} 个工具`) : undefined,
    ];
  } else if (profile?.kind === "group_template") {
    const rawModels = ((profile as { model_summary?: readonly string[] }).model_summary ?? [])
      .map((entry) => entry.trim())
      .filter(Boolean);
    const last = rawModels[rawModels.length - 1];
    const hasOverflow = Boolean(last && /^\+\d+$/.test(last));
    const visibleModels = hasOverflow ? rawModels.slice(0, -1) : rawModels;
    if (hasOverflow) overflowCount = last;
    const modelSummary = formatGroupTemplateModelSummary(visibleModels, en);
    const leadFact = !modelSummary ? formatGroupLeadFact(profile.lead_name, en) : undefined;
    facts = [
      en ? `${profile.member_count} roles` : `${profile.member_count} 个岗位`,
      modelSummary,
      leadFact,
      !modelSummary && profile.patrol_enabled ? (en ? "Scheduled patrol" : "定时巡检") : undefined,
    ];
  } else if (harness) {
    facts = [formatMarketHarnessLabel(harness, en)];
  } else if (item.originKind === "runtime" && item.runtimePlugin?.capabilities?.length) {
    facts = [item.runtimePlugin.capabilities.slice(0, 3).join(" · ")];
  }
  const line = facts.filter(Boolean).join(" · ");
  const fullTitle = overflowCount && line ? `${line} ${overflowCount}` : line;
  const compositionNode = line ? (
    overflowCount ? (
      <p className="market-card-composition market-card-composition--with-overflow" title={fullTitle}>
        <span className="market-card-composition-text">{line}</span>
        <span className="market-card-composition-overflow">{overflowCount}</span>
      </p>
    ) : (
      <p className="market-card-composition" title={fullTitle}>{line}</p>
    )
  ) : null;
  const groupAvatar = profile?.kind === "group_template" && profile.avatar && resolveAvatarSrc(profile.avatar)
    ? profile.avatar
    : undefined;
  if (groupAvatar) {
    return (
      <div className="market-group-avatar-row">
        <AvatarBadge src={groupAvatar} name={item.name} size="s" tone="gold" />
        {compositionNode}
      </div>
    );
  }
  return compositionNode;
}

export interface PublishLaunchRequest {
  seq: number;
  mode: MarketPublicationMode;
  localId?: string;
  allowedTypes?: readonly ("skill" | "mcp" | "identity" | "group_template" | "secretary_template" | "provider_preset")[];
  companionScenarioRef?: ScenarioRef;
  returnLabel?: string;
  onReturn?: () => void;
  onOfflineExport?: () => void;
}

export interface BrowseFocusRequest {
  itemId: string;
  seq: number;
}

interface Props {
  active: boolean;
  selection: MarketSelection | null;
  browseFocus?: BrowseFocusRequest | null;
  onConsumeBrowseFocus?: (seq: number) => void;
  inventoryLoaded?: boolean;
  onSelect: (pin: MarketPin, options?: { source?: "user" | "refresh" }) => void;
  onClear: (options?: { source?: "user" | "refresh" }) => void;
  onBusy: (busy: boolean) => void;
  onInstalled: () => void;
  updates: MarketAdoptedCopy[];
  onAdopted: (itemId?: string) => void;
  reloadAdopted: (refresh: boolean) => Promise<void>;
  inventory?: PluginInventory;
  managementAvailable?: boolean;
  tools?: readonly ShellToolEntry[];
  reloadInventory?: () => Promise<void>;
  onCatalogLoaded?: (catalog: MarketCatalogView) => void;
  onViewLocalIdentity?: (localId: string) => void;
  onReturnToPage?: (pageId: string) => void;
  publishRequest?: PublishLaunchRequest | null;
  onClearPublishRequest?: () => void;
  externalRefreshSeq?: number;
  onLoadingChange?: (loading: boolean) => void;
  headerActionsMoved?: boolean;
}

function catalogSignature(catalog?: MarketCatalogView): string {
  if (!catalog) return "";
  const rows = [...catalog.items]
    .map(item => `${item.id}@${item.version}@${item.commit_sha}`)
    .sort();
  return `${catalog.catalog_revision}|${rows.join(",")}`;
}

export function MarketBrowsePanel({
  active,
  selection,
  browseFocus,
  onConsumeBrowseFocus,
  inventoryLoaded = true,
  onSelect,
  onClear,
  onBusy,
  onInstalled,
  updates,
  onAdopted,
  reloadAdopted,
  inventory,
  managementAvailable = true,
  tools,
  reloadInventory,
  onCatalogLoaded,
  onViewLocalIdentity,
  onReturnToPage,
  publishRequest,
  onClearPublishRequest,
  externalRefreshSeq = 0,
  onLoadingChange,
  headerActionsMoved = false,
}: Props) {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");
  const toast = usePaperToast();
  const [visible, setVisible] = useState(true);
  useUiEvent<{ visible?: boolean }>("shell.visibility", payload => {
    if (typeof payload?.visible === "boolean") setVisible(payload.visible);
  });
  const effectiveActive = active && visible;
  const [catalog, setCatalog] = useState<MarketCatalogView>();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [publication, setPublication] = useState<MarketPublicationMode>();
  const [publicationLocalId, setPublicationLocalId] = useState<string>();
  const [runtimeSelection, setRuntimeSelection] = useState<{ pluginId: string; sequence: number } | null>(null);
  const [browseHistory, setBrowseHistory] = useState<MarketBrowseHistoryEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const request = useRef(0);
  const runtimeSeq = useRef(0);
  const consumedBrowseFocusSeqRef = useRef(0);
  const catalogRef = useRef<MarketCatalogView | undefined>(undefined);
  const browseHistoryRef = useRef(browseHistory);
  browseHistoryRef.current = browseHistory;
  const loadingRef = useRef(false);
  const busyRef = useRef(false);
  const dirtyRef = useRef(false);
  const followLatestRef = useRef(false);
  const lastRefreshAtRef = useRef(0);
  const lastExternalRefreshRef = useRef(externalRefreshSeq);
  const activePublication = publishRequest?.mode ?? publication;
  const publicationOpenRef = useRef(Boolean(activePublication));
  publicationOpenRef.current = Boolean(activePublication);
  const pin = selection && "pin" in selection ? selection.pin : null;
  const pinRef = useRef(pin);
  pinRef.current = pin;

  // Keep parent callbacks in refs so parent re-renders never invalidate `reload` or cancel inflight catalog loads (B1).
  const onCatalogLoadedRef = useRef(onCatalogLoaded);
  onCatalogLoadedRef.current = onCatalogLoaded;
  const reloadAdoptedRef = useRef(reloadAdopted);
  reloadAdoptedRef.current = reloadAdopted;
  const reloadInventoryRef = useRef(reloadInventory);
  reloadInventoryRef.current = reloadInventory;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const mergedCatalog = useMemo(() => mergeDiscoverCatalog(catalog, inventory), [catalog, inventory]);

  const handleBusy = useCallback((value: boolean) => {
    busyRef.current = value;
    setBusy(value);
    onBusy(value);
  }, [onBusy]);
  const handleDirtyChange = useCallback((nextDirty: boolean) => {
    dirtyRef.current = nextDirty;
    setDirty(nextDirty);
  }, []);
  const syncSelectionWithCatalog = useCallback((next: MarketCatalogView, previousCatalog: MarketCatalogView | undefined) => {
    const currentPin = pinRef.current;
    if (!currentPin) return;
    if (publicationOpenRef.current || dirtyRef.current) {
      const stillPresent = next.items.some(item => item.id === currentPin.id && item.version === currentPin.version && item.commit_sha === currentPin.commit)
        || next.releases.some(release => release.id === currentPin.id && release.version === currentPin.version && release.commit_sha === currentPin.commit);
      if (!stillPresent) onClear({ source: "refresh" });
      return;
    }
    const updatedPin = nextSelectionAfterCatalogRefresh(currentPin, previousCatalog, next, followLatestRef.current);
    if (!updatedPin) {
      onClear({ source: "refresh" });
    } else if (
      updatedPin.id !== currentPin.id ||
      updatedPin.version !== currentPin.version ||
      updatedPin.commit !== currentPin.commit
    ) {
      onSelect(updatedPin, { source: "refresh" });
    }
  }, [onClear, onSelect]);

  const syncSelectionRef = useRef(syncSelectionWithCatalog);
  syncSelectionRef.current = syncSelectionWithCatalog;

  const reload = useCallback(async (refresh: boolean, manual = false) => {
    if (!bridge) return;
    const seq = ++request.current;
    loadingRef.current = true;
    setLoading(true);
    setLoadError("");
    const beforeSig = catalogSignature(catalogRef.current);
    try {
      const next = await bridge.invoke<MarketCatalogView>("market.list", { refresh });
      if (seq === request.current) {
        lastRefreshAtRef.current = Date.now();
        const previousCatalog = catalogRef.current;
        catalogRef.current = next;
        setCatalog(next);
        onCatalogLoadedRef.current?.(next);
        syncSelectionRef.current(next, previousCatalog);
        if (manual) {
          void reloadInventoryRef.current?.().catch(() => undefined);
          void reloadAdoptedRef.current(false).catch(() => undefined);
          const afterSig = catalogSignature(next);
          const count = next.items.length;
          if (beforeSig && beforeSig === afterSig) {
            toastRef.current.push({
              tone: "info",
              title: en ? "Catalog is up to date" : "目录已是最新",
              text: en ? `${count} online resources synced, no changes.` : `当前共 ${count} 项在线资源，暂无变更。`,
            });
          } else {
            toastRef.current.push({
              tone: "ok",
              title: en ? "Catalog refreshed" : "目录已更新",
              text: en ? `Synced latest catalog (${count} online resources).` : `已同步最新目录（共 ${count} 项在线资源）。`,
            });
          }
        }
      }
    } catch (failure) {
      if (seq === request.current) {
        const message = errorText(failure);
        if (refresh && !catalogRef.current) {
          try {
            const cached = await bridge.invoke<MarketCatalogView>("market.list", { refresh: false });
            if (seq === request.current && cached) {
              catalogRef.current = cached;
              setCatalog(cached);
              onCatalogLoadedRef.current?.(cached);
              setLoadError("");
            }
          } catch {
            // Keep primary refresh error visible when no local cache exists.
          }
        }
        if (catalogRef.current) {
          setLoadError("");
          if (manual || refresh) {
            toastRef.current.push({
              tone: "warn",
              title: en ? "Refresh failed" : "目录刷新失败",
              text: en ? `${message} Showing cached catalog.` : `${message} 当前仍显示本地缓存。`,
            });
          }
        } else {
          setLoadError(message);
          if (manual) {
            toastRef.current.push({
              tone: "warn",
              title: en ? "Refresh failed" : "目录刷新失败",
              text: message,
            });
          }
        }
      }
    } finally {
      if (seq === request.current) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [bridge, en]);

  useEffect(() => {
    onLoadingChange?.(loading);
  }, [loading, onLoadingChange]);

  useEffect(() => {
    if (externalRefreshSeq === lastExternalRefreshRef.current) return;
    lastExternalRefreshRef.current = externalRefreshSeq;
    void reload(true, true);
  }, [externalRefreshSeq, reload]);

  useEffect(() => {
    if (!effectiveActive) return;
    const timer = window.setTimeout(() => void reload(false), 0);
    return () => { window.clearTimeout(timer); loadingRef.current = false; request.current++; };
  }, [effectiveActive, reload]);
  useEffect(() => {
    if (!effectiveActive || !bridge || typeof window === "undefined") return;
    const onFocus = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (loadingRef.current || busyRef.current || publicationOpenRef.current) return;
      if (Date.now() - lastRefreshAtRef.current < FOCUS_REFRESH_TTL_MS) return;
      void reload(false);
    };
    window.addEventListener("focus", onFocus);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onFocus);
    };
  }, [bridge, effectiveActive, reload]);
  useEffect(() => {
    if (selection?.source === "focus") {
      followLatestRef.current = false;
      setBrowseHistory([]);
      if (browseFocus) {
        consumedBrowseFocusSeqRef.current = Math.max(consumedBrowseFocusSeqRef.current, browseFocus.seq);
        onConsumeBrowseFocus?.(browseFocus.seq);
      }
    }
    if (!selection || !("pin" in selection)) {
      setBrowseHistory([]);
    }
    if (selection && selection.source !== "refresh") {
      setRuntimeSelection(null);
      setPublication(undefined);
      setPublicationLocalId(undefined);
    }
  }, [browseFocus, onConsumeBrowseFocus, selection]);
  useEffect(() => {
    if (busy || dirty || busyRef.current || dirtyRef.current || activePublication || !catalog) return;
    syncSelectionWithCatalog(catalog, catalog);
  }, [activePublication, busy, catalog, dirty, syncSelectionWithCatalog]);

  const publishedPin = (type: PurposeTemplateType, slug: string) => {
    const item = catalog?.items.find(row => row.id === templateDirectory[type] + "/" + slug.trim());
    return item && marketPin(item);
  };
  const handleOpenRow = useCallback((item: DiscoverCatalogRow) => {
    if (browseFocus) {
      consumedBrowseFocusSeqRef.current = Math.max(consumedBrowseFocusSeqRef.current, browseFocus.seq);
      onConsumeBrowseFocus?.(browseFocus.seq);
    }
    setBrowseHistory([]);
    if (item.originKind === "runtime" && item.runtimePlugin) {
      followLatestRef.current = false;
      onClear({ source: "user" });
      setRuntimeSelection({ pluginId: item.runtimePlugin.id, sequence: ++runtimeSeq.current });
      return;
    }
    setRuntimeSelection(null);
    followLatestRef.current = true;
    onSelect(marketPin(item), { source: "user" });
  }, [browseFocus, onClear, onConsumeBrowseFocus, onSelect]);
  const handleSelectVersion = useCallback((nextPin: MarketPin) => {
    followLatestRef.current = Boolean(
      catalogRef.current?.items.some(
        item => item.id === nextPin.id && item.version === nextPin.version && item.commit_sha === nextPin.commit,
      ),
    );
    onSelect(nextPin, { source: "user" });
  }, [onSelect]);
  const handleJumpPackage = useCallback((target: MarketRelationEntry) => {
    if (busyRef.current) return;
    const currentPin = pinRef.current;
    if (currentPin) {
      if (
        currentPin.id === target.pin.id &&
        currentPin.version === target.pin.version &&
        currentPin.commit === target.pin.commit
      ) {
        return;
      }
      const currentItem = catalogRef.current?.items.find((row) => row.id === currentPin.id);
      const currentLabel =
        currentItem?.name?.trim() ||
        formatFallbackPackageName(currentPin.id, currentItem?.type, en);
      setBrowseHistory((prev) =>
        pushBrowseHistory(prev, {
          pin: currentPin,
          label: currentLabel,
          type: currentItem?.type,
        }),
      );
    }
    setRuntimeSelection(null);
    followLatestRef.current = Boolean(
      catalogRef.current?.items.some(
        (item) =>
          item.id === target.pin.id &&
          item.version === target.pin.version &&
          item.commit_sha === target.pin.commit,
      ),
    );
    onSelect(target.pin, { source: "user" });
  }, [en, onSelect]);
  const handleHistoryBack = useCallback(() => {
    if (busyRef.current) return;
    const { entry, next } = popBrowseHistory(browseHistoryRef.current);
    if (!entry) return;
    setBrowseHistory(next);
    setRuntimeSelection(null);
    followLatestRef.current = Boolean(
      catalogRef.current?.items.some(
        (item) =>
          item.id === entry.pin.id &&
          item.version === entry.pin.version &&
          item.commit_sha === entry.pin.commit,
      ),
    );
    onSelect(entry.pin, { source: "user" });
  }, [onSelect]);
  const handleClearSelection = useCallback(() => {
    if (browseFocus) {
      consumedBrowseFocusSeqRef.current = Math.max(consumedBrowseFocusSeqRef.current, browseFocus.seq);
      onConsumeBrowseFocus?.(browseFocus.seq);
    }
    followLatestRef.current = false;
    setBrowseHistory([]);
    setRuntimeSelection(null);
    onClear();
  }, [browseFocus, onClear, onConsumeBrowseFocus]);

  const catalogSettled = Boolean(catalog || loadError);
  useEffect(() => {
    if (!browseFocus || browseFocus.seq <= consumedBrowseFocusSeqRef.current) return;
    if (busy || dirty || activePublication) return;
    const matched = findDiscoverBrowseTarget(mergedCatalog?.items, browseFocus.itemId);
    if (matched) {
      consumedBrowseFocusSeqRef.current = browseFocus.seq;
      onConsumeBrowseFocus?.(browseFocus.seq);
      handleOpenRow(matched);
      return;
    }
    if (catalogSettled && inventoryLoaded) {
      consumedBrowseFocusSeqRef.current = browseFocus.seq;
      onConsumeBrowseFocus?.(browseFocus.seq);
    }
  }, [activePublication, browseFocus, busy, catalogSettled, dirty, handleOpenRow, inventoryLoaded, mergedCatalog, onConsumeBrowseFocus]);

  const selectedRuntimePlugin = useMemo(() => {
    if (!runtimeSelection) return undefined;
    return inventory?.plugins.find((p) => p.id === runtimeSelection.pluginId);
  }, [runtimeSelection, inventory]);

  useEffect(() => {
    if (runtimeSelection && inventory && !selectedRuntimePlugin) {
      setRuntimeSelection(null);
    }
  }, [runtimeSelection, inventory, selectedRuntimePlugin]);

  if (activePublication) {
    return (
      <MarketPublicationPanel
        key={publishRequest ? `req-${publishRequest.seq}` : `manual-${activePublication}-${publicationLocalId ?? ""}`}
        initialMode={activePublication}
        initialLocalId={publishRequest?.localId ?? publicationLocalId}
        allowedTypes={publishRequest?.allowedTypes}
        returnLabel={publishRequest?.returnLabel}
        companionScenarioRef={publishRequest?.companionScenarioRef}
        onOfflineExport={publishRequest?.onOfflineExport}
        publishedPin={publishedPin}
        onClose={() => {
          const onReturn = publishRequest?.onReturn;
          setPublication(undefined);
          setPublicationLocalId(undefined);
          onClearPublishRequest?.();
          onReturn?.();
        }}
      />
    );
  }

  const activeSelectionKey = selectedRuntimePlugin
    ? `runtime-${runtimeSelection?.sequence}`
    : selection?.sequence;
  const activeSelectedId = selectedRuntimePlugin
    ? runtimeRowId(selectedRuntimePlugin.id)
    : pin?.id;

  const detailNode = selectedRuntimePlugin ? (
    <BundledPluginDetail
      key={selectedRuntimePlugin.id}
      plugin={selectedRuntimePlugin}
      tool={tools?.find((t) => t.id === selectedRuntimePlugin.id)}
      managementAvailable={managementAvailable}
      busy={busy}
      onBusy={handleBusy}
      onChanged={onInstalled}
      onClose={handleClearSelection}
      onManageInstalled={
        selectedRuntimePlugin.source !== "available" ? (id) => onAdopted(`plugin:${id}`) : undefined
      }
    />
  ) : selection && "error" in selection ? (
    <section className="market-inspector">
      <h2>{en ? "Cannot open preview" : "无法打开安装预览"}</h2>
      <p role="alert" className="market-issue">{selection.error}</p>
      <Button onClick={() => {
        const ret = selection.returnPageId;
        handleClearSelection();
        if (ret) onReturnToPage?.(ret);
      }}>
        {selection.returnPageId ? (en ? "Back to previous page" : "返回原页面") : (en ? "Back to market" : "返回发现")}
      </Button>
    </section>
  ) : selection && pin ? (() => {
    const mergedRow = mergedCatalog?.items.find((row) => row.id === pin.id);
    const item = catalog?.items.find(row => row.id === pin.id);
    const subjectMeta = item
      ? { id: item.id, name: item.name, type: item.type, categories: item.categories, tags: item.tags }
      : mergedRow
        ? { id: mergedRow.id, name: mergedRow.name, type: mergedRow.type, categories: mergedRow.categories, tags: mergedRow.tags }
        : { id: pin.id };
    const returnPageId = selection.returnPageId;
    const returnToOrigin = returnPageId && onReturnToPage ? () => {
      handleClearSelection();
      onReturnToPage(returnPageId);
    } : undefined;
    const previousEntry = browseHistory[browseHistory.length - 1] ?? null;
    return (
      <MarketInstallPanel
        key={selection.sequence}
        pin={pin}
        subjectMeta={subjectMeta}
        bundledPlugin={mergedRow?.runtimePlugin}
        catalog={catalog}
        previousEntry={previousEntry}
        historyDepth={browseHistory.length}
        onHistoryBack={previousEntry ? handleHistoryBack : undefined}
        onJumpPackage={handleJumpPackage}
        active={effectiveActive}
        onSelect={handleSelectVersion}
        versions={catalog?.releases.filter(r => r.id === pin.id) || []}
        onCancel={returnToOrigin ?? handleClearSelection}
        onBusy={handleBusy}
        onDirtyChange={handleDirtyChange}
        onInstalled={async () => {
          onInstalled();
          await reload(false);
        }}
        onViewLocalIdentity={onViewLocalIdentity}
        onManageInstalled={(itemId) => onAdopted(itemId)}
        onOpenPublishForCopy={(mode, localId) => { setPublicationLocalId(localId); setPublication(mode); }}
        onSkillContribution={() => setPublication("skillContribution")}
        onAuthorRevision={resource => setPublication(`${resource}Revision`)}
      />
    );
  })() : undefined;

  return (
    <MarketCatalogList
      title={en ? "Discover Plugins & Market" : "发现插件与市场"}
      catalog={mergedCatalog}
      quickField="type"
      loading={loading}
      busy={busy}
      error={loadError}
      selectionKey={activeSelectionKey}
      selectedId={activeSelectedId}
      onRefresh={() => void reload(true, true)}
      hideHeaderRefresh={headerActionsMoved}
      showCompactSummary
      cardComposition={renderDiscoverCardComposition}
      actions={
        headerActionsMoved ? undefined : (
          <>
            {updates.length > 0 && (
              <Button size="small" onClick={() => onAdopted()}>
                {pt("path.adopted.count", { count: updates.length })}
              </Button>
            )}
            <Button size="small" onClick={() => setPublication("identity")}>
              {en ? "Publish / Update" : "发布 / 更新"}
            </Button>
          </>
        )
      }
      onOpen={handleOpenRow}
      onClearSelection={handleClearSelection}
      detail={detailNode}
    />
  );
}
