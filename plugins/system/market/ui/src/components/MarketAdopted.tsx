import { useEffect, useMemo, useRef, useState } from "react";
import { isEvaluationFeatureEnabled } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  EmptyState,
  ListDetailLayout,
  SearchInput,
  StatusBadge,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  useViewportTier,
  type ListDetailMode,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  describeSecretaryUninstallPreview,
  parseGroupIdentityInUseDetails,
  parseSecretaryChannelConfirmationDetails,
  parseSecretaryDeletePreview,
  parseSecretaryIdentityInUseDetails,
  parseToolInUseDetails,
  type MarketSecretaryDeletePreview,
} from "../secretary-uninstall-preview.js";
import {
  assessmentSubjectType,
  type MarketAdoptedCopy,
  type MarketCatalogItem,
  type MarketPin,
} from "@hikoo-plugins/system-shared/browser";
import type { useMarketAdopted } from "../useMarketAdopted.js";
import { errorText } from "../identity-model.js";
import { pt } from "../i18n.js";
import {
  GROUP_FINE_TYPES,
  MARKET_FINE_TYPE_ORDER,
  MARKET_MAJOR_GROUP_ORDER,
  buildInstalledEntries,
  fineTypeLabel,
  majorGroupLabel,
  matchesInstalledStatusFilter,
  pluginPublisherLabel,
  pluginStatusBadge,
  resolveInstalledFocusMatch,
  resolveOnlineNativePluginId,
  uninstallAdoptedResource,
  type InstalledEntry,
  type InstalledStatusFilter,
  type MarketMajorGroupId,
  type MarketUnifiedType,
  type PluginInventory,
  type ShellToolEntry,
} from "../plugin-inventory.js";
import { PluginDetailPanel } from "./BundledPluginDetail.js";
import { MarketInstallPanel } from "./MarketInstallPanel.js";
import { MarketUninstallBlockCard, type MarketUninstallBlock } from "./MarketUninstallBlockCard.js";
import { OfflinePluginInstallDrawer } from "./OfflinePluginInstallDrawer.js";
import { TrustedPublishersDrawer } from "./TrustedPublishersDrawer.js";

export interface InstalledFocusRequest {
  itemId?: string;
  action?: string;
  intentVersion?: string;
  intentCommit?: string;
  seq: number;
}

interface TrustDrawerState {
  initialPluginId?: string;
  returnToImport: boolean;
}

interface Props {
  adopted: ReturnType<typeof useMarketAdopted>;
  inventory?: PluginInventory;
  inventoryLoading?: boolean;
  inventoryLoaded?: boolean;
  inventoryError?: string;
  managementAvailable?: boolean;
  tools?: readonly ShellToolEntry[];
  catalogItems?: readonly MarketCatalogItem[];
  focusRequest?: InstalledFocusRequest | null;
  selected?: MarketAdoptedCopy;
  busy: boolean;
  onPreview?: (copy: MarketAdoptedCopy) => void;
  onClose?: () => void;
  onApplied: () => void;
  onBusy: (busy: boolean) => void;
  onMarket: (pin?: MarketPin) => void;
  onOpenBrowseItem?: (itemId: string) => void;
  reloadInventory?: () => Promise<void>;
  refreshCatalog?: (refresh: boolean) => Promise<void>;
  onViewLocalIdentity?: (localId: string) => void;
}

function isProviderPresetType(type: string | undefined): boolean {
  return type === "provider_preset";
}

function entryStatusBadge(
  entry: InstalledEntry,
  en: boolean,
): { tone: "ok" | "waiting" | "error" | "info" | "idle"; label: string } {
  if (entry.entryKind === "plugin" && entry.plugin) {
    return pluginStatusBadge(entry.plugin, en, entry.hasUpdate);
  }
  if (entry.copy && isProviderPresetType(entry.copy.type)) {
    return { tone: "idle", label: en ? "Managed locally" : "本机自管" };
  }
  if (entry.hasUpdate) {
    return { tone: "waiting", label: pt("path.card.hasUpdate") };
  }
  return { tone: "ok", label: en ? "Up to date" : "已是最新" };
}

function matchesSearch(entry: InstalledEntry, query: string): boolean {
  if (!query) return true;
  const tokens = [
    entry.name,
    entry.id,
    entry.type,
    fineTypeLabel(entry.type, false),
    fineTypeLabel(entry.type, true),
    majorGroupLabel(entry.group, false),
    majorGroupLabel(entry.group, true),
    entry.copy?.base.id,
    entry.plugin?.description,
    ...(entry.plugin?.capabilities ?? []),
  ];
  return tokens.filter(Boolean).join(" ").toLocaleLowerCase().includes(query);
}

function adoptedUninstallConfirmText(copy: MarketAdoptedCopy, en: boolean): string {
  const display = copy.name ?? (en ? "Unnamed item" : "未命名条目");
  if (copy.type === "secretary_template") {
    return en
      ? `Uninstall secretary “${display}”? It will be archived and removed from active secretaries; your other data in ~/.hikoo stays untouched.`
      : `确定卸载秘书「${display}」？该秘书将被归档并移出活跃列表，你在 ~/.hikoo 中的历史资料与其他用户数据不受影响。`;
  }
  if (copy.type === "provider_preset") {
    return en
      ? `Uninstall provider “${display}”? This removes this local gateway config and revokes its stored credentials; other data in ~/.hikoo stays untouched.`
      : `确定卸载供应商「${display}」？将移除该网关的本机配置并撤销其关联凭据，你在 ~/.hikoo 中的其他用户数据不受影响。`;
  }
  if (copy.type === "mcp") {
    return en
      ? `Uninstall MCP “${display}”? This removes this MCP entry and its stored credentials; other data in ~/.hikoo stays untouched.`
      : `确定卸载 MCP「${display}」？将移除该 MCP 条目配置及其关联凭据，你在 ~/.hikoo 中的其他用户数据不受影响。`;
  }
  return en
    ? `Uninstall “${display}”? This removes this item's local definition/config; your other user data in ~/.hikoo stays untouched.`
    : `确定卸载「${display}」？将移除该条目在本地的配置文件，你在 ~/.hikoo 中的其他用户数据不受影响。`;
}

export function MarketAdopted({
  adopted,
  inventory,
  inventoryLoading = false,
  inventoryLoaded = true,
  inventoryError = "",
  managementAvailable = true,
  tools,
  catalogItems,
  focusRequest,
  selected,
  busy,
  onPreview,
  onClose,
  onApplied,
  onBusy,
  onMarket,
  onOpenBrowseItem,
  reloadInventory,
  refreshCatalog,
  onViewLocalIdentity,
}: Props) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  const tier = useViewportTier();
  const { copies, loading, error, catalogUnavailable, reload } = adopted;

  const [viewMode, setViewMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [selectedKey, setSelectedKey] = useState<string | undefined>(() => {
    if (selected) return `adopted:${selected.type}/${selected.localId}`;
    const initialItem = focusRequest?.itemId?.trim();
    if (initialItem && (initialItem.startsWith("plugin:") || initialItem.startsWith("adopted:"))) {
      return initialItem;
    }
    return undefined;
  });
  const [groupFilter, setGroupFilter] = useState<"all" | MarketMajorGroupId>("all");
  const [typeFilter, setTypeFilter] = useState<"all" | MarketUnifiedType>("all");
  const [statusFilter, setStatusFilter] = useState<InstalledStatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [ambiguousNotice, setAmbiguousNotice] = useState<string | null>(null);
  const [upgradeFocusNotice, setUpgradeFocusNotice] = useState<string | null>(null);
  const [showUpgradePreview, setShowUpgradePreview] = useState(false);
  const pendingAutoPreviewKeyRef = useRef<string | null>(null);
  const [confirmUninstallKey, setConfirmUninstallKey] = useState<string | null>(null);
  const [removeBrowsers, setRemoveBrowsers] = useState(false);
  const [secretaryPreview, setSecretaryPreview] = useState<
    | null
    | { key: string; status: "loading" }
    | { key: string; status: "ready"; data: MarketSecretaryDeletePreview; staleChanged?: boolean }
    | { key: string; status: "missing" }
    | { key: string; status: "error"; message: string }
  >(null);
  const [uninstallBlock, setUninstallBlock] = useState<{
    key: string;
    block: MarketUninstallBlock;
  } | null>(null);
  const previewSeqRef = useRef(0);
  const [workingKey, setWorkingKey] = useState<string | null>(null);
  const [refreshingManual, setRefreshingManual] = useState(false);

  const [importDrawerOpen, setImportDrawerOpen] = useState(false);
  const [trustDrawer, setTrustDrawer] = useState<TrustDrawerState | null>(null);
  const [reverifyToken, setReverifyToken] = useState(0);
  const consumedFocusSeq = useRef<number | null>(null);

  const allEntries = useMemo(
    () => buildInstalledEntries(inventory, copies, catalogItems, tools),
    [catalogItems, copies, inventory, tools],
  );

  // Honor external `selected` prop when passed (compatibility with direct callers/tests).
  useEffect(() => {
    if (selected) {
      setSelectedKey(`adopted:${selected.type}/${selected.localId}`);
    }
  }, [selected]);

  // Honor deep-link / focus itemId selection, waiting for initial data load if needed.
  useEffect(() => {
    if (!focusRequest?.itemId) return;
    if (consumedFocusSeq.current === focusRequest.seq) return;
    const wantsUpgradePreview = focusRequest.action === "preview-upgrade";
    const match = resolveInstalledFocusMatch(allEntries, focusRequest.itemId);
    if (match.kind === "exact") {
      const entry = match.entry;
      const entryUpgradePin =
        entry.entryKind === "adopted" && entry.copy && !isProviderPresetType(entry.copy.type)
          ? entry.copy.update
          : entry.entryKind === "plugin" && entry.hasUpdate
            ? entry.marketPin
            : undefined;
      const expectedVersion = focusRequest.intentVersion?.trim();
      const expectedCommit = focusRequest.intentCommit?.trim().toLowerCase();
      const targetMismatch = Boolean(
        entryUpgradePin &&
          ((expectedVersion && entryUpgradePin.version !== expectedVersion) ||
            (expectedCommit && entryUpgradePin.commit.toLowerCase() !== expectedCommit)),
      );
      if (wantsUpgradePreview && (loading || inventoryLoading) && (!entryUpgradePin || targetMismatch)) {
        return;
      }
      consumedFocusSeq.current = focusRequest.seq;
      setAmbiguousNotice(null);
      setGroupFilter("all");
      setTypeFilter("all");
      setStatusFilter("all");
      setSearchQuery("");
      setSelectedKey(entry.key);
      setViewMode("split");
      setMobileView("detail");
      if (entry.copy) onPreview?.(entry.copy);
      if (wantsUpgradePreview) {
        if (entryUpgradePin) {
          pendingAutoPreviewKeyRef.current = entry.key;
          setShowUpgradePreview(true);
          setUpgradeFocusNotice(
            targetMismatch
              ? en
                ? `Catalog refreshed to v${entryUpgradePin.version}. Reviewing the latest diff below (no changes written yet).`
                : `目录已更新至最新目标 v${entryUpgradePin.version}，以下为最新差异预览（不会自动写入）。`
              : null,
          );
        } else {
          pendingAutoPreviewKeyRef.current = null;
          setShowUpgradePreview(false);
          setUpgradeFocusNotice(
            en
              ? "This local copy currently has no pending update (it may already be up to date). No changes were made."
              : "该本机副本当前暂无待应用更新（可能已是最新版本），未执行任何写入。",
          );
        }
      } else {
        pendingAutoPreviewKeyRef.current = null;
        setShowUpgradePreview(false);
        setUpgradeFocusNotice(null);
      }
      return;
    }
    if (match.kind === "ambiguous") {
      consumedFocusSeq.current = focusRequest.seq;
      pendingAutoPreviewKeyRef.current = null;
      setGroupFilter("all");
      setTypeFilter("all");
      setStatusFilter("all");
      setSearchQuery(focusRequest.itemId);
      setSelectedKey(undefined);
      setShowUpgradePreview(false);
      setUpgradeFocusNotice(null);
      setMobileView("list");
      setAmbiguousNotice(
        en
          ? `Multiple installed items match “${focusRequest.itemId}”. Pick the exact item from the list.`
          : `发现多个名为「${focusRequest.itemId}」的跨类型条目，请从左侧列表中明确选择目标。`,
      );
      return;
    }
    if (!loading && !inventoryLoading && inventoryLoaded) {
      consumedFocusSeq.current = focusRequest.seq;
      pendingAutoPreviewKeyRef.current = null;
      setShowUpgradePreview(false);
      if (wantsUpgradePreview) {
        setSelectedKey(undefined);
        setAmbiguousNotice(
          en
            ? "Target local copy was not found (it may have been removed or renamed). No changes were made; refresh to verify."
            : "未找到目标本机副本（可能已被移除或重命名），未执行任何写入，请刷新核对。",
        );
      }
    }
  }, [allEntries, en, focusRequest, inventoryLoaded, inventoryLoading, loading, onPreview]);

  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();

  const searchAndStatusScoped = useMemo(
    () =>
      allEntries.filter((entry) => {
        if (!matchesInstalledStatusFilter(entry, statusFilter)) return false;
        return matchesSearch(entry, normalizedQuery);
      }),
    [allEntries, normalizedQuery, statusFilter],
  );

  const groupCounts = useMemo(() => {
    const map = new Map<MarketMajorGroupId, number>();
    for (const entry of searchAndStatusScoped) {
      map.set(entry.group, (map.get(entry.group) ?? 0) + 1);
    }
    return map;
  }, [searchAndStatusScoped]);

  const groupScoped = useMemo(
    () =>
      groupFilter === "all"
        ? searchAndStatusScoped
        : searchAndStatusScoped.filter((entry) => entry.group === groupFilter),
    [groupFilter, searchAndStatusScoped],
  );

  const fineTypeOptions = useMemo(() => {
    const allowed =
      groupFilter === "all" ? MARKET_FINE_TYPE_ORDER : GROUP_FINE_TYPES[groupFilter];
    const counts = new Map<MarketUnifiedType, number>();
    for (const entry of groupScoped) {
      counts.set(entry.type, (counts.get(entry.type) ?? 0) + 1);
    }
    return allowed
      .map((type) => ({
        value: type,
        label: fineTypeLabel(type, en),
        count: counts.get(type) ?? 0,
      }))
      .filter((opt) => opt.count > 0 || typeFilter === opt.value);
  }, [en, groupFilter, groupScoped, typeFilter]);

  const filteredEntries = useMemo(
    () =>
      typeFilter === "all"
        ? groupScoped
        : groupScoped.filter((entry) => entry.type === typeFilter),
    [groupScoped, typeFilter],
  );

  const statusCounts = useMemo(() => {
    const counts: Record<Exclude<InstalledStatusFilter, "all">, number> = {
      running: 0,
      disabled: 0,
      updatable: 0,
      error: 0,
    };
    for (const entry of allEntries) {
      if (matchesInstalledStatusFilter(entry, "running")) counts.running += 1;
      if (matchesInstalledStatusFilter(entry, "disabled")) counts.disabled += 1;
      if (matchesInstalledStatusFilter(entry, "updatable")) counts.updatable += 1;
      if (matchesInstalledStatusFilter(entry, "error")) counts.error += 1;
    }
    return counts;
  }, [allEntries]);

  // M5 / UX #1: activeEntry MUST come strictly from filteredEntries so hidden/filtered-out items can never be acted on.
  const activeEntry = useMemo(() => {
    if (filteredEntries.length === 0) return undefined;
    if (selectedKey) {
      const matched = filteredEntries.find((e) => e.key === selectedKey);
      if (matched) return matched;
    }
    if (selected) {
      const matched = filteredEntries.find((e) => e.key === `adopted:${selected.type}/${selected.localId}`);
      if (matched) return matched;
    }
    if (ambiguousNotice) return undefined;
    return filteredEntries[0];
  }, [ambiguousNotice, filteredEntries, selected, selectedKey]);

  useEffect(() => {
    previewSeqRef.current += 1;
    if (activeEntry?.key && pendingAutoPreviewKeyRef.current === activeEntry.key) {
      pendingAutoPreviewKeyRef.current = null;
      setShowUpgradePreview(true);
    } else {
      pendingAutoPreviewKeyRef.current = null;
      setShowUpgradePreview(false);
      setUpgradeFocusNotice(null);
    }
    setConfirmUninstallKey(null);
    setRemoveBrowsers(false);
    setSecretaryPreview(null);
    setUninstallBlock(null);
  }, [activeEntry?.key]);

  const hasFilters =
    groupFilter !== "all" || typeFilter !== "all" || statusFilter !== "all" || normalizedQuery.length > 0;
  const clearAllFilters = () => {
    setGroupFilter("all");
    setTypeFilter("all");
    setStatusFilter("all");
    setSearchQuery("");
    setAmbiguousNotice(null);
  };

  const totalUpdatable = error ? 0 : statusCounts.updatable;
  const totalErrors = statusCounts.error;
  const trustedCount = inventory?.trustedPublishers.length ?? 0;
  const evaluationEnabled = isEvaluationFeatureEnabled();
  const isBusyHere = workingKey !== null;
  const disabledAll = busy || isBusyHere;

  const handleManualRefresh = async () => {
    if (refreshingManual || disabledAll) return;
    setRefreshingManual(true);
    try {
      await Promise.all([
        reload(true),
        reloadInventory ? reloadInventory() : Promise.resolve(),
        refreshCatalog ? refreshCatalog(true) : Promise.resolve(),
      ]);
    } finally {
      setRefreshingManual(false);
    }
  };

  const openCopyEvaluation = (copy: MarketAdoptedCopy) => {
    if (!evaluationEnabled || !bridge) return;
    void bridge
      .invoke<{ evaluationOpen?: boolean }>("shell.overlay.setEvaluation", {
        open: true,
        request: {
          action: "market",
          itemId: copy.base.id,
          intentVersion: copy.base.version,
          intentCommit: copy.base.commit,
          mode: "run",
          subjectName: copy.name ?? copy.base.id,
          subjectType: copy.type,
          originBookmark: "market",
        },
      })
      .then((res) => {
        if (!res?.evaluationOpen) void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined);
      })
      .catch(() => void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined));
  };

  const openLocalResource = (copy: MarketAdoptedCopy) => {
    if (copy.type === "identity_template") {
      if (onViewLocalIdentity) {
        onViewLocalIdentity(copy.localId);
        return;
      }
      void bridge
        ?.invoke("shell.navigate", {
          pageId: "plugin-hikoo-path-of-ai",
          tab: "identities",
          itemId: copy.localId,
        })
        .catch(() => undefined);
      return;
    }
    if (!bridge) return;
    if (copy.type === "provider_preset") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-hikoo-gate-of-ai",
          itemId: copy.localId,
        })
        .catch(() => undefined);
    } else if (copy.type === "group_template") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "written-templates",
          section: "templates",
          tab: "mine",
          itemId: copy.localId,
        })
        .catch(() => undefined);
    } else if (copy.type === "secretary_template") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "written-secretary",
          section: "secretary",
          secretaryId: copy.localId,
          tab: "mine",
        })
        .catch(() => undefined);
    } else if (copy.type === "skill" || copy.type === "mcp") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-hikoo-hand-of-ai",
          itemId: copy.localId,
          tab: copy.type,
        })
        .catch(() => undefined);
    }
  };

  const openPluginModule = (entry: InstalledEntry) => {
    if (!bridge) return;
    if (entry.type === "channel") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "written-secretary",
          section: "secretary",
          tab: "channels",
        })
        .catch(() => undefined);
    } else if (entry.type === "harness_adapter") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-hikoo-path-of-ai",
          tab: "harness",
        })
        .catch(() => undefined);
    }
  };

  const loadSecretaryUninstallPreview = (entryKey: string, localId: string) => {
    if (!bridge) return;
    const seq = ++previewSeqRef.current;
    setSecretaryPreview({ key: entryKey, status: "loading" });
    void bridge
      .invoke<unknown>("market.secretaries.previewDelete", { id: localId })
      .then((res) => {
        if (seq !== previewSeqRef.current) return;
        const parsed = parseSecretaryDeletePreview(res);
        if (parsed) {
          setSecretaryPreview({ key: entryKey, status: "ready", data: parsed });
        } else {
          setSecretaryPreview({
            key: entryKey,
            status: "error",
            message: en ? "Could not read linked channel bindings for this secretary." : "未能读取该秘书关联的外部渠道，请重试。",
          });
        }
      })
      .catch((failure) => {
        if (seq !== previewSeqRef.current) return;
        const rec = failure as { code?: string; details?: { code?: string } } | null;
        if (rec?.code === "NOT_FOUND" || rec?.details?.code === "SECRETARY_NOT_FOUND") {
          setSecretaryPreview({ key: entryKey, status: "missing" });
        } else {
          setSecretaryPreview({ key: entryKey, status: "error", message: errorText(failure) });
        }
      });
  };

  async function handleUninstallAdopted(copy: MarketAdoptedCopy, entryKey: string) {
    if (!bridge || disabledAll) return;
    const activeSecPreview =
      copy.type === "secretary_template" && secretaryPreview?.key === entryKey ? secretaryPreview : null;
    if (copy.type === "secretary_template" && (activeSecPreview?.status === "loading" || activeSecPreview?.status === "error")) {
      return;
    }
    const confirmedChannels =
      copy.type === "secretary_template" &&
      activeSecPreview?.status === "ready" &&
      activeSecPreview.data.affectedChannels.length > 0
        ? activeSecPreview.data.affectedChannels
        : undefined;
    const actionKey = `uninstall:adopted:${copy.type}/${copy.localId}`;
    setWorkingKey(actionKey);
    setUninstallBlock(null);
    onBusy(true);
    try {
      const result = await uninstallAdoptedResource(
        bridge,
        copy.type,
        copy.localId,
        copy.type === "identity_template"
          ? { removeBrowsers }
          : confirmedChannels
            ? { confirmedChannels }
            : undefined,
      );
      previewSeqRef.current += 1;
      setConfirmUninstallKey(null);
      setRemoveBrowsers(false);
      setSecretaryPreview(null);
      setUninstallBlock(null);
      if (selected?.localId === copy.localId && selected.type === copy.type) onClose?.();
      setSelectedKey(undefined);
      const display =
        (copy.type === "secretary_template" && activeSecPreview?.status === "ready" && activeSecPreview.data.secretaryName) ||
        copy.name ||
        (en ? "Unnamed item" : "未命名条目");
      if (result.receiptPending) {
        toast.push({
          tone: "warn",
          text: en
            ? `Removed “${display}”, but the local market receipt is still syncing. The list has been refreshed.`
            : `已卸载「${display}」，本地市场安装记录暂未写回，已刷新列表并将自动收敛。`,
        });
      } else if (result.alreadyMissing) {
        toast.push({
          tone: "info",
          text: en
            ? `“${display}” was already absent locally; cleaned up its market record.`
            : `「${display}」在本机已不存在，已清理市场安装记录。`,
        });
      } else if (copy.type === "identity_template" && (removeBrowsers || result.dataPreserved === false)) {
        toast.push({
          tone: "ok",
          text: en
            ? `Uninstalled “${display}” and deleted its isolated browser profile. Other data in ~/.hikoo was untouched.`
            : `已卸载「${display}」并同步删除独立浏览器资料；其余 ~/.hikoo 用户数据不受影响。`,
        });
      } else if (copy.type === "secretary_template") {
        const channelCount = result.unboundChannels?.length ?? 0;
        toast.push({
          tone: "ok",
          text: channelCount > 0
            ? (en
                ? `Archived and removed secretary “${display}” (${channelCount} channel binding(s) updated). Other data in ~/.hikoo was untouched.`
                : `已将秘书「${display}」归档并移出活跃列表（同步处理 ${channelCount} 个关联渠道绑定），其余 ~/.hikoo 用户数据不受影响。`)
            : (en
                ? `Archived and removed secretary “${display}” from active list. Other data in ~/.hikoo was untouched.`
                : `已将秘书「${display}」归档并移出活跃列表，其余 ~/.hikoo 用户数据不受影响。`),
        });
      } else {
        toast.push({
          tone: "ok",
          text: en
            ? `Uninstalled “${display}”. Other user data in ~/.hikoo remains untouched.`
            : `已卸载「${display}」，~/.hikoo 中的其他用户数据不受影响。`,
        });
      }
      onApplied();
    } catch (failure) {
      const stalePreview = parseSecretaryChannelConfirmationDetails(failure);
      if (stalePreview && copy.type === "secretary_template") {
        setSecretaryPreview({ key: entryKey, status: "ready", data: stalePreview, staleChanged: true });
        toast.push({ tone: "warn", text: errorText(failure) });
        return;
      }
      const inUse = parseSecretaryIdentityInUseDetails(failure);
      if (inUse && copy.type === "identity_template") {
        setUninstallBlock({ key: entryKey, block: { kind: "secretary-identity", details: inUse } });
        toast.push({ tone: "error", text: errorText(failure) });
        return;
      }
      const groupInUse = parseGroupIdentityInUseDetails(failure);
      if (groupInUse && copy.type === "identity_template") {
        setUninstallBlock({ key: entryKey, block: { kind: "group-identity", details: groupInUse } });
        return;
      }
      const toolInUse = parseToolInUseDetails(failure);
      if (toolInUse && (copy.type === "skill" || copy.type === "mcp")) {
        setUninstallBlock({ key: entryKey, block: { kind: "tool", details: toolInUse } });
        return;
      }
      toast.push({ tone: "error", text: errorText(failure) });
    } finally {
      setWorkingKey(null);
      onBusy(false);
    }
  }

  const upgradePin =
    activeEntry?.entryKind === "adopted" && activeEntry.copy && !isProviderPresetType(activeEntry.copy.type)
      ? activeEntry.copy.update
      : activeEntry?.entryKind === "plugin" && activeEntry.hasUpdate
        ? activeEntry.marketPin
        : undefined;

  const previewKey =
    activeEntry && upgradePin && showUpgradePreview
      ? [activeEntry.key, upgradePin.commit, activeEntry.version].join("/")
      : undefined;

  const renderDetail = () => {
    if (!activeEntry) {
      if ((loading || inventoryLoading) && allEntries.length === 0) {
        return (
          <EmptyState
            center
            loading
            loadingText={en ? "Loading installed items…" : "正在读取已安装条目…"}
          />
        );
      }
      if (allEntries.length > 0 && filteredEntries.length === 0) {
        return (
          <EmptyState
            center
            title={en ? "No matching installed items" : "当前筛选下无匹配条目"}
            text={en ? "Adjust or clear filters on the left to inspect and manage installed items." : "请调整或清除左侧筛选条件后再查看或操作已安装条目。"}
            actions={
              hasFilters ? (
                <Button size="small" onClick={clearAllFilters}>
                  {en ? "Clear filters" : "清除筛选"}
                </Button>
              ) : undefined
            }
          />
        );
      }
      return (
        <EmptyState
          center
          title={en ? "Select an installed item" : "选择左侧已安装条目查看详情"}
          text={
            en
              ? "Manage runtime plugins (enable, disable, update, roll back, uninstall) and all adopted templates, skills, MCP tools, and presets."
              : "统一管理 9 类已安装组件：启停、更新、回滚或卸载运行时插件，以及升级、查看与卸载模板和工具副本。"
          }
        />
      );
    }

    if (showUpgradePreview && upgradePin) {
      return (
        <div className="sp-market-detail-wrap">
          {upgradeFocusNotice && (
            <p className="market-protected-note market-standalone-note" role="status" data-upgrade-focus-notice="true">
              {upgradeFocusNotice}
            </p>
          )}
          <MarketInstallPanel
            key={previewKey}
            pin={upgradePin}
            subjectMeta={{
              id: upgradePin.id,
              name: activeEntry.name,
              type: activeEntry.type === "system_plugin" ? undefined : activeEntry.type,
            }}
            initialLocalId={activeEntry.copy?.localId}
            versions={[]}
            active
            onSelect={() => undefined}
            onCancel={() => {
              pendingAutoPreviewKeyRef.current = null;
              setUpgradeFocusNotice(null);
              setShowUpgradePreview(false);
            }}
            onInstalled={() => {
              pendingAutoPreviewKeyRef.current = null;
              setUpgradeFocusNotice(null);
              setShowUpgradePreview(false);
              onApplied();
            }}
            onBusy={onBusy}
            onViewLocalIdentity={onViewLocalIdentity}
          />
        </div>
      );
    }

    if (activeEntry.entryKind === "plugin" && activeEntry.plugin) {
      return (
        <PluginDetailPanel
          key={activeEntry.key}
          plugin={activeEntry.plugin}
          tool={activeEntry.tool}
          managementAvailable={managementAvailable}
          busy={disabledAll}
          hasUpdate={activeEntry.hasUpdate}
          updateVersion={activeEntry.updateVersion}
          onBusy={onBusy}
          onChanged={onApplied}
          onClose={() => setSelectedKey(undefined)}
          onMobileBack={tier === "mobile" ? () => setMobileView("list") : undefined}
          onUpgrade={activeEntry.hasUpdate && activeEntry.marketPin ? () => setShowUpgradePreview(true) : undefined}
          onOpenModule={
            activeEntry.type === "channel" || activeEntry.type === "harness_adapter"
              ? () => openPluginModule(activeEntry)
              : undefined
          }
          onOpenDiscover={activeEntry.marketPin ? () => onMarket(activeEntry.marketPin) : undefined}
        />
      );
    }

    const activeCopy = activeEntry.copy!;
    const activeIsPreset = isProviderPresetType(activeCopy.type);
    const activeCanUpgrade = Boolean(!activeIsPreset && activeCopy.update);
    const badge = entryStatusBadge(activeEntry, en);
    const confirmingHere = confirmUninstallKey === activeEntry.key;
    const uninstallActionKey = `uninstall:adopted:${activeCopy.type}/${activeCopy.localId}`;

    return (
      <section className="market-inspector" aria-label={activeCopy.name ?? (en ? "Unnamed item" : "未命名条目")}>
        {tier === "mobile" && (
          <div className="market-mobile-back">
            <Button size="small" variant="quiet" onClick={() => setMobileView("list")}>
              ← {en ? "List" : "返回列表"}
            </Button>
          </div>
        )}
        <div className="market-adopted-detail-head">
          <h2>{activeCopy.name ?? (en ? "Unnamed item" : "未命名条目")}</h2>
          <div className="market-adopted-detail-badges">
            <StatusBadge tone="idle">{fineTypeLabel(activeCopy.type, en)}</StatusBadge>
            <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
          </div>
        </div>

        {upgradeFocusNotice && (
          <p className="market-protected-note" role="status" data-upgrade-focus-notice="true">
            {upgradeFocusNotice}
          </p>
        )}

        <dl className="market-adopted-detail-meta">
          <dt>{en ? "Local copy" : "本机副本"}</dt>
          <dd><code>{activeCopy.localId}</code></dd>
          <dt>{en ? "Installed version" : "当前版本"}</dt>
          <dd className="market-num">
            v{activeCopy.base.version}
            {activeCanUpgrade && activeCopy.update && <> → v{activeCopy.update.version}</>}
          </dd>
          <dt>{en ? "Market source" : "市场来源"}</dt>
          <dd title={activeCopy.base.id}>
            {activeEntry.marketItem?.name ?? fineTypeLabel(activeCopy.type, en)}
          </dd>
        </dl>

        {activeIsPreset && (
          <p className="market-field-note">
            {en
              ? "Provider presets are installed once and maintained locally in Gateway without upstream upgrades."
              : "供应商预设仅装一次，安装后即作为你在网关中自行维护的配置，不随上游升级。"}
          </p>
        )}

        <div className="market-actions">
          {activeCanUpgrade && (
            <Button
              size="small"
              variant="primary"
              disabled={disabledAll || !!error}
              onClick={() => setShowUpgradePreview(true)}
            >
              {pt("path.adopted.preview")}
            </Button>
          )}
          {activeIsPreset && (
            <Button
              size="small"
              variant="primary"
              disabled={disabledAll}
              onClick={() => openLocalResource(activeCopy)}
            >
              {en ? "Manage in Gateway ↗" : "前往网关查看 ↗"}
            </Button>
          )}
          {!activeIsPreset && (bridge || (activeCopy.type === "identity_template" && onViewLocalIdentity)) && (
            <Button
              size="small"
              variant={activeCanUpgrade ? "quiet" : "primary"}
              disabled={disabledAll}
              onClick={() => openLocalResource(activeCopy)}
            >
              {activeCopy.type === "identity_template"
                ? (en ? "Configure in Identities" : "前往身份查看")
                : activeCopy.type === "group_template"
                  ? (en ? "View in Templates" : "前往模板页查看")
                  : activeCopy.type === "secretary_template"
                    ? (en ? "View in Secretary" : "前往秘书页查看")
                    : (en ? "Open in Tools" : "前往工具查看")}
            </Button>
          )}
          {evaluationEnabled && assessmentSubjectType(activeCopy.base.id) && (
            <Button
              size="small"
              variant="quiet"
              disabled={disabledAll}
              onClick={() => openCopyEvaluation(activeCopy)}
            >
              {en ? "Evaluate" : "评测"}
            </Button>
          )}
          <Button
            size="small"
            variant="quiet"
            disabled={disabledAll}
            onClick={() => onMarket((!activeIsPreset && activeCopy.update) || activeCopy.base)}
          >
            {en ? "Open in Discover" : "在发现页查看"}
          </Button>
          {bridge && !confirmingHere && (
            <Button
              size="small"
              variant="quiet"
              disabled={disabledAll}
              data-action="installed-adopted-uninstall"
              onClick={() => {
                setRemoveBrowsers(false);
                setUninstallBlock(null);
                setSecretaryPreview(null);
                setConfirmUninstallKey(activeEntry.key);
                if (activeCopy.type === "secretary_template") {
                  loadSecretaryUninstallPreview(activeEntry.key, activeCopy.localId);
                }
              }}
            >
              {en ? "Uninstall" : "卸载"}
            </Button>
          )}
        </div>

        {confirmingHere && (() => {
          const activeSecPreview =
            activeCopy.type === "secretary_template" && secretaryPreview?.key === activeEntry.key
              ? secretaryPreview
              : null;
          const activeUninstallBlock =
            uninstallBlock?.key === activeEntry.key
              ? uninstallBlock.block
              : null;
          const display =
            (activeCopy.type === "secretary_template" && activeSecPreview?.status === "ready" && activeSecPreview.data.secretaryName) ||
            activeCopy.name ||
            (en ? "Unnamed item" : "未命名条目");
          const secPreviewCopy =
            activeSecPreview?.status === "ready"
              ? describeSecretaryUninstallPreview(activeSecPreview.data, display, en)
              : null;
          const secPreviewBlocked = Boolean(
            activeCopy.type === "secretary_template" &&
            (activeSecPreview?.status === "loading" || activeSecPreview?.status === "error"),
          );
          const confirmBtnText = activeUninstallBlock
            ? (en ? "Retry uninstall" : "重试卸载")
            : secPreviewCopy
              ? secPreviewCopy.confirmLabel
              : (en ? "Confirm uninstall" : "确认卸载");
          return (
            <div className="market-uninstall-confirm market-adopted-confirm" role="alert">
              {!(activeCopy.type === "secretary_template" && activeSecPreview?.status === "loading") && (
                <span>
                  {activeCopy.type === "secretary_template" && secPreviewCopy
                    ? secPreviewCopy.summaryText
                    : activeCopy.type === "secretary_template" && activeSecPreview?.status === "missing"
                      ? (en
                          ? `Secretary “${display}” was not found locally. Confirming will clean up its market record.`
                          : `本机未找到秘书「${display}」，确认后仅清理其市场安装记录。`)
                      : adoptedUninstallConfirmText(activeCopy, en)}
                </span>
              )}
              {activeCopy.type === "secretary_template" && activeSecPreview?.status === "loading" && (
                <div className="market-uninstall-preview" role="status">
                  <span className="market-uninstall-preview-note">
                    {en ? "Checking linked external channel accounts…" : "正在检查该秘书关联的外部渠道账号…"}
                  </span>
                </div>
              )}
              {activeCopy.type === "secretary_template" && activeSecPreview?.status === "error" && (
                <div className="market-uninstall-preview is-error">
                  <span>{activeSecPreview.message}</span>
                  <div className="market-uninstall-preview-actions">
                    <Button
                      size="small"
                      variant="quiet"
                      onClick={() => loadSecretaryUninstallPreview(activeEntry.key, activeCopy.localId)}
                    >
                      {en ? "Retry check" : "重试检查"}
                    </Button>
                  </div>
                </div>
              )}
              {activeCopy.type === "secretary_template" && secPreviewCopy?.hasAffected && (
                <div className="market-uninstall-preview" data-secretary-channel-preview="">
                  {activeSecPreview?.status === "ready" && activeSecPreview.staleChanged && (
                    <span className="market-uninstall-preview-stale">
                      {en
                        ? "Linked channel bindings changed before uninstall. Review the latest destination below and confirm again:"
                        : "渠道绑定状态在提交前发生了变化，请核对最新去向后再次确认："}
                    </span>
                  )}
                  <div className="market-uninstall-preview-list">
                    {secPreviewCopy.accountLines.map((line, idx) => (
                      <span key={idx} className="market-uninstall-preview-item">{line}</span>
                    ))}
                  </div>
                  {bridge && (
                    <div className="market-uninstall-preview-actions">
                      <Button
                        size="small"
                        variant="quiet"
                        onClick={() => {
                          void bridge
                            .invoke("shell.navigate", { pageId: "written-secretary", section: "secretary", tab: "channels" })
                            .catch(() => undefined);
                        }}
                      >
                        {en ? "Manage channel bindings first ↗" : "先去处理外部渠道绑定 ↗"}
                      </Button>
                    </div>
                  )}
                </div>
              )}
              {activeCopy.type === "identity_template" && (
                <label className="market-check">
                  <input
                    type="checkbox"
                    checked={removeBrowsers}
                    disabled={workingKey === uninstallActionKey}
                    onChange={(e) => setRemoveBrowsers(e.target.checked)}
                  />
                  <span>
                    {en
                      ? "Also delete isolated browser profile (kept locally by default)"
                      : "同时删除独立浏览器资料（默认保留本机资料目录）"}
                  </span>
                </label>
              )}
              {activeUninstallBlock && (
                <MarketUninstallBlockCard
                  block={activeUninstallBlock}
                  bridge={bridge}
                  en={en}
                  onViewLocalIdentity={onViewLocalIdentity}
                />
              )}
              <div className="market-installed-actions">
                <Button
                  size="small"
                  variant="danger"
                  busy={workingKey === uninstallActionKey}
                  disabled={secPreviewBlocked}
                  data-action="installed-confirm-uninstall"
                  onClick={() => void handleUninstallAdopted(activeCopy, activeEntry.key)}
                >
                  {confirmBtnText}
                </Button>
                <Button
                  size="small"
                  variant="quiet"
                  disabled={workingKey === uninstallActionKey}
                  onClick={() => {
                    previewSeqRef.current += 1;
                    setRemoveBrowsers(false);
                    setSecretaryPreview(null);
                    setUninstallBlock(null);
                    setConfirmUninstallKey(null);
                  }}
                >
                  {en ? "Cancel" : "取消"}
                </Button>
              </div>
            </div>
          );
        })()}
      </section>
    );
  };

  return (
    <div className="paper-scroll-body sp-market-market">
      <div className="sp-instrument">
        <ListDetailLayout
          workbench
          splitShare={tier === "tablet" ? 40 : 34}
          mode={allEntries.length > 0 ? viewMode : "list"}
          onModeChange={setViewMode}
          mobileView={mobileView}
          listTitle={en ? "Installed Plugins & Resources" : "已安装插件与资源"}
          listCount={
            allEntries.length === filteredEntries.length
              ? allEntries.length
              : `${filteredEntries.length}/${allEntries.length}`
          }
          listHeadingContent={
            allEntries.length > 0 ? (
              <div className="market-taxonomy-bars">
                <div className="sp-market-type-bar market-major-group-bar" role="group" aria-label={en ? "Major groups" : "大类分组"}>
                  <button
                    type="button"
                    className="sp-market-type-pill market-major-pill"
                    aria-pressed={groupFilter === "all"}
                    onClick={() => {
                      setGroupFilter("all");
                      setTypeFilter("all");
                    }}
                  >
                    <span>{en ? "All" : "全部"}</span>
                    <span className="sp-market-type-count market-num">{searchAndStatusScoped.length}</span>
                  </button>
                  {MARKET_MAJOR_GROUP_ORDER.map((group) => {
                    const count = groupCounts.get(group) ?? 0;
                    if (count === 0 && groupFilter !== group) return null;
                    return (
                      <button
                        key={group}
                        type="button"
                        className="sp-market-type-pill market-major-pill"
                        aria-pressed={groupFilter === group}
                        onClick={() => {
                          if (groupFilter === group) {
                            setGroupFilter("all");
                            setTypeFilter("all");
                          } else {
                            setGroupFilter(group);
                            setTypeFilter("all");
                          }
                        }}
                      >
                        <span>{majorGroupLabel(group, en)}</span>
                        <span className="sp-market-type-count market-num">{count}</span>
                      </button>
                    );
                  })}
                </div>
                {fineTypeOptions.length > 1 && (
                  <div className="sp-market-type-bar market-fine-type-bar" role="group" aria-label={en ? "Fine categories" : "细分品类"}>
                    <button
                      type="button"
                      className="sp-market-type-pill"
                      aria-pressed={typeFilter === "all"}
                      onClick={() => setTypeFilter("all")}
                    >
                      <span>{groupFilter === "all" ? (en ? "All types" : "全部品类") : (en ? "All in group" : "本组全部")}</span>
                      <span className="sp-market-type-count market-num">{groupScoped.length}</span>
                    </button>
                    {fineTypeOptions.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className="sp-market-type-pill"
                        aria-pressed={typeFilter === opt.value}
                        onClick={() => setTypeFilter(typeFilter === opt.value ? "all" : opt.value)}
                      >
                        <span>{opt.label}</span>
                        <span className="sp-market-type-count market-num">{opt.count}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : undefined
          }
          listToolbar={
            allEntries.length > 0 ? (
              <div className="market-installed-toolbar">
                <SearchInput
                  className="market-installed-search"
                  value={searchQuery}
                  onChange={(next) => {
                    setSearchQuery(next);
                    if (ambiguousNotice) setAmbiguousNotice(null);
                  }}
                  placeholder={en ? "Search installed plugins, local IDs, capabilities…" : "搜索已安装插件、本地 ID 或能力…"}
                />
                <div className="market-status-pills" role="group" aria-label={en ? "Status filter" : "状态筛选"}>
                  <button
                    type="button"
                    className="sp-market-type-pill"
                    aria-pressed={statusFilter === "all"}
                    onClick={() => setStatusFilter("all")}
                  >
                    <span>{en ? "All status" : "全部状态"}</span>
                  </button>
                  {(
                    [
                      ["running", en ? "Enabled" : "已启用"],
                      ["updatable", en ? "Updatable" : "可更新"],
                      ["disabled", en ? "Disabled" : "已停用"],
                      ["error", en ? "Errors" : "异常"],
                    ] as const
                  ).map(([code, label]) => {
                    const count = statusCounts[code];
                    if (count === 0 && statusFilter !== code) return null;
                    return (
                      <button
                        key={code}
                        type="button"
                        className="sp-market-type-pill"
                        aria-pressed={statusFilter === code}
                        onClick={() => setStatusFilter(statusFilter === code ? "all" : code)}
                      >
                        <span>{label}</span>
                        <span className="sp-market-type-count market-num">{count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : undefined
          }
          listActions={
            <>
              {totalErrors > 0 && (
                <StatusBadge tone="error">
                  {en ? `${totalErrors} error(s)` : `${totalErrors} 项异常`}
                </StatusBadge>
              )}
              {totalUpdatable > 0 && (
                <StatusBadge tone="waiting">{pt("path.adopted.count", { count: totalUpdatable })}</StatusBadge>
              )}
              {managementAvailable && bridge && (
                <>
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={disabledAll}
                    data-action="open-offline-import"
                    onClick={() => setImportDrawerOpen(true)}
                  >
                    {en ? "Import package" : "离线签名包导入"}
                  </Button>
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={disabledAll}
                    data-action="open-trusted-keys"
                    onClick={() => setTrustDrawer({ returnToImport: false })}
                  >
                    {trustedCount > 0
                      ? (en ? `Trusted keys (${trustedCount})` : `信任公钥 (${trustedCount})`)
                      : (en ? "Trusted keys" : "信任公钥")}
                  </Button>
                </>
              )}
              <Button
                size="small"
                busy={loading || inventoryLoading || refreshingManual}
                disabled={disabledAll}
                onClick={() => void handleManualRefresh()}
              >
                {pt("path.adopted.refresh")}
              </Button>
            </>
          }
          list={
            <>
              {!managementAvailable && (
                <p className="market-field-note market-standalone-note" role="status">
                  {en
                    ? "Runtime plugin management is only available in the main Hikoo window's Plugins & Market center."
                    : "运行时插件管理（启停/回滚/离线导入/公钥）仅在 Hikoo 主窗口的「插件与市场」中心可用。"}
                </p>
              )}
              {ambiguousNotice && (
                <p className="market-protected-note market-standalone-note" role="status">
                  {ambiguousNotice}
                </p>
              )}
              {(error || inventoryError || catalogUnavailable) && (
                <p className="market-issue" role="alert">
                  {error || inventoryError || pt("path.adopted.unavailable")}
                </p>
              )}
              {!allEntries.length && (loading || inventoryLoading) && (
                <EmptyState
                  center
                  loading
                  loadingText={en ? "Loading installed items…" : "正在读取已安装条目…"}
                />
              )}
              {!allEntries.length && !loading && !inventoryLoading && (
                <EmptyState
                  center
                  title={pt("path.adopted.empty")}
                  actions={<Button onClick={() => onMarket()}>{en ? "Discover Plugins & Market" : "前往发现页"}</Button>}
                />
              )}
              {allEntries.length > 0 && filteredEntries.length === 0 && (
                <EmptyState
                  center
                  title={en ? "No matching installed items" : "没有匹配的已安装条目"}
                  actions={
                    hasFilters ? (
                      <Button size="small" onClick={clearAllFilters}>
                        {en ? "Clear filters" : "清除筛选"}
                      </Button>
                    ) : undefined
                  }
                />
              )}
              {filteredEntries.length > 0 && (
                <ul className="market-adopted-copies" aria-label={en ? "Installed plugins and resources" : "已安装插件与资源"}>
                  {filteredEntries.map((entry) => {
                    const isSelected = activeEntry?.key === entry.key;
                    const badge = entryStatusBadge(entry, en);
                    const selectRow = () => {
                      if (disabledAll) return;
                      pendingAutoPreviewKeyRef.current = null;
                      setAmbiguousNotice(null);
                      setUpgradeFocusNotice(null);
                      setSelectedKey(entry.key);
                      if (entry.copy) onPreview?.(entry.copy);
                      setMobileView("detail");
                      if (viewMode === "list") setViewMode("split");
                    };
                    return (
                      <li
                        key={entry.key}
                        tabIndex={disabledAll ? -1 : 0}
                        className={isSelected ? "is-selected" : undefined}
                        aria-current={isSelected ? "true" : undefined}
                        data-installed-key={entry.key}
                        onClick={selectRow}
                        onKeyDown={(event) => {
                          if (disabledAll || (event.key !== "Enter" && event.key !== " ")) return;
                          event.preventDefault();
                          selectRow();
                        }}
                      >
                        <div>
                          <strong>
                            {entry.name}
                            {entry.protectedCore && (
                              <span className="market-core-pill">{en ? "Core" : "核心"}</span>
                            )}
                          </strong>
                          <p className="market-num" title={entry.id}>
                            {fineTypeLabel(entry.type, en)} ·{" "}
                            {entry.entryKind === "plugin"
                              ? pluginPublisherLabel(entry.plugin?.publisher ?? "official", en)
                              : (en ? "Market copy" : "市场副本")}{" "}
                            · v{entry.version}
                            {entry.hasUpdate && entry.updateVersion && <> → v{entry.updateVersion}</>}
                          </p>
                        </div>
                        <div className="market-adopted-detail-badges">
                          <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                          {entry.hasUpdate && badge.tone !== "waiting" && (
                            <StatusBadge tone="waiting">{pt("path.card.hasUpdate")}</StatusBadge>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          }
          detail={renderDetail()}
        />
      </div>

      <OfflinePluginInstallDrawer
        open={importDrawerOpen}
        reverifyToken={reverifyToken}
        onClose={() => setImportDrawerOpen(false)}
        onInstalled={(installedPluginId) => {
          onApplied();
          if (installedPluginId) {
            clearAllFilters();
            setSelectedKey(`plugin:${installedPluginId}`);
            setViewMode("split");
            setMobileView("detail");
          }
        }}
        onRequestTrustPublisher={(pluginId) => {
          setImportDrawerOpen(false);
          setTrustDrawer({ initialPluginId: pluginId, returnToImport: true });
        }}
        onOpenMarket={(pluginId) => {
          setImportDrawerOpen(false);
          const cleanId = pluginId?.trim();
          if (cleanId) {
            const matchedCatalog = (catalogItems ?? []).find(
              (item) =>
                item.id === cleanId ||
                resolveOnlineNativePluginId(item as MarketCatalogItem & { community?: { native_plugin_id?: string } }) === cleanId,
            );
            if (matchedCatalog) {
              onMarket({
                id: matchedCatalog.id,
                version: matchedCatalog.version,
                commit: matchedCatalog.commit_sha,
              });
              return;
            }
            if (onOpenBrowseItem) {
              onOpenBrowseItem(cleanId);
              return;
            }
          }
          onMarket();
        }}
      />

      <TrustedPublishersDrawer
        open={trustDrawer !== null}
        inventory={inventory}
        initialPluginId={trustDrawer?.initialPluginId}
        returnToImport={trustDrawer?.returnToImport ?? false}
        onClose={() => {
          const shouldReturn = trustDrawer?.returnToImport ?? false;
          setTrustDrawer(null);
          if (shouldReturn) setImportDrawerOpen(true);
        }}
        onChanged={async () => {
          if (reloadInventory) await reloadInventory();
        }}
        onTrustedForImport={() => {
          setTrustDrawer(null);
          setImportDrawerOpen(true);
          setReverifyToken((n) => n + 1);
        }}
      />
    </div>
  );
}
