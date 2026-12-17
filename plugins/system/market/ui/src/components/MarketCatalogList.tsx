import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AvatarBadge,
  Button,
  EMPTY_FILTER_STATE,
  EmptyState,
  FilterBar,
  ListDetailLayout,
  TagBookmarkBar,
  WorkbenchList,
  buildTagBookmarkOptions,
  hasActiveFilters,
  resolveAvatarSrc,
  useCardDensity,
  useUiBridge,
  useUiLocale,
  useViewportTier,
  type FilterState,
  type ListDetailMode,
  type MarketRevocation,
  type MarketRows,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  discoverCardBadge,
  fineTypeLabel,
  pluginSourceLabel,
  pluginStatusBadge,
  type MarketMajorGroupId,
} from "../plugin-inventory.js";
import { resolveUpstreamAttribution } from "../upstream-attribution.js";
import {
  MARKET_BOOKMARKS_EVENT,
  buildCatalogFilters,
  buildFineTypeOptions,
  buildMajorGroupOptions,
  filterCatalogItems,
  filterMarketItemsByBookmarks,
  pruneStaleCatalogFilter,
  readMarketBookmarks,
  reconcileCatalogFilter,
  saveMarketItemBookmarks,
  type CatalogItemWithUpstream,
  type MarketBookmarkMap,
} from "./market-catalog-filter.js";
import { UpstreamCardAttribution } from "./UpstreamAttributionView.js";

function RefreshCatalogIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? "sp-market-refresh-icon sp-market-refresh-icon--spin" : "sp-market-refresh-icon"}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72" />
      <path d="M13.5 2.75v2.75h-2.75" />
    </svg>
  );
}

function ReleaseNotice({
  severity,
  reason,
  fixedVersion,
  en,
}: {
  severity: MarketRevocation["severity"];
  reason?: string;
  fixedVersion?: string;
  en: boolean;
}) {
  const labels = en
    ? { advisory: "Security advisory", yank: "Version withdrawn", critical: "Release critically revoked" }
    : { advisory: "安全通告", yank: "版本已撤回", critical: "严重吊销" };
  return (
    <>
      <strong>{labels[severity]}</strong>
      {reason && <> · {reason}</>}
      {fixedVersion && (
        <>
          {" · "}
          {en ? "Fixed in " : "修复版本 "}
          {fixedVersion}
        </>
      )}
    </>
  );
}

function resolveCardStatus(
  item: CatalogItemWithUpstream,
  en: boolean,
): { tone: "ok" | "waiting" | "error" | "info" | "idle"; label: string } | undefined {
  if (item.runtimePlugin) {
    return pluginStatusBadge(item.runtimePlugin, en, item.local_status === "updatable");
  }
  if (item.local_status === "updatable") {
    return { tone: "waiting", label: en ? "Update available" : "可更新" };
  }
  if (item.local_status === "installed") {
    return {
      tone: "ok",
      label:
        item.local_copies && item.local_copies > 1
          ? en
            ? `Installed (${item.local_copies})`
            : `已安装 (${item.local_copies})`
          : en
            ? "Installed"
            : "已安装",
    };
  }
  return undefined;
}

export interface MarketCatalogListProps<T extends CatalogItemWithUpstream> {
  title: string;
  catalog?: MarketRows<T>;
  loading: boolean;
  error: string;
  quickField?: string;
  selectionKey?: string | number;
  selectedId?: string;
  busy?: boolean;
  onRefresh: () => void;
  onOpen: (row: T) => void;
  onClearSelection?: () => void;
  actions?: ReactNode;
  detail?: ReactNode;
  showCompactSummary?: boolean;
  cardComposition?: (row: T, en: boolean) => ReactNode;
}

/** Unified Market & Plugins discovery catalog with 3 major groups × 9 fine types and Style 1 upstream attribution. */
export function MarketCatalogList<T extends CatalogItemWithUpstream>({
  title,
  catalog,
  loading,
  error,
  quickField,
  selectionKey,
  selectedId,
  busy,
  onRefresh,
  onOpen,
  onClearSelection,
  actions,
  detail,
  showCompactSummary,
  cardComposition,
}: MarketCatalogListProps<T>) {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");
  const tier = useViewportTier();
  const [filter, setFilter] = useState<FilterState>(EMPTY_FILTER_STATE);
  const [bookmarks, setBookmarks] = useState<MarketBookmarkMap>(() => readMarketBookmarks());
  const [activeBookmarkTags, setActiveBookmarkTags] = useState<string[]>([]);
  const [view, setView] = useState<ListDetailMode>("split");
  const listWrapRef = useRef<HTMLDivElement | null>(null);
  const selected = selectionKey !== undefined;
  const mode = selected ? view : "list";
  const { density, setDensity } = useCardDensity(tier === "mobile" ? (selected ? "detail" : "list") : mode);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => setBookmarks(readMarketBookmarks());
    window.addEventListener("storage", sync);
    window.addEventListener(MARKET_BOOKMARKS_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(MARKET_BOOKMARKS_EVENT, sync);
    };
  }, []);

  const bookmarkTags = useMemo(
    () => buildTagBookmarkOptions(catalog?.items ?? [], (item) => bookmarks[item.id] ?? []),
    [bookmarks, catalog?.items],
  );

  const selectedRow = useMemo(
    () => (selectedId && catalog ? catalog.items.find((item) => item.id === selectedId) ?? null : null),
    [catalog, selectedId],
  );

  const handleSaveSelectedBookmarks = useCallback(
    (nextTags: string[]) => {
      if (!selectedRow) return;
      const updated = saveMarketItemBookmarks(selectedRow.id, nextTags);
      setBookmarks(updated);
    },
    [selectedRow],
  );

  const currentBookmarkTarget = useMemo(() => {
    if (!selectedRow) return null;
    return {
      name: selectedRow.name,
      tags: bookmarks[selectedRow.id] ?? [],
      onSave: handleSaveSelectedBookmarks,
    };
  }, [bookmarks, handleSaveSelectedBookmarks, selectedRow]);

  const bookmarkScopedItems = useMemo(
    () => (catalog ? filterMarketItemsByBookmarks(catalog.items, bookmarks, activeBookmarkTags) : []),
    [activeBookmarkTags, bookmarks, catalog],
  );
  const items = useMemo(() => filterCatalogItems(bookmarkScopedItems, filter), [bookmarkScopedItems, filter]);
  const filterFields = useMemo(() => {
    if (!catalog) return [];
    const scopedCatalog: MarketRows<T> = { ...catalog, items: bookmarkScopedItems };
    return buildCatalogFilters(scopedCatalog, activeBookmarkTags.length === 0 && quickField === "type" ? "type" : "", en, filter);
  }, [activeBookmarkTags.length, bookmarkScopedItems, catalog, en, filter, quickField]);

  const groupOptions = useMemo(
    () => buildMajorGroupOptions(bookmarkScopedItems, filter, en),
    [bookmarkScopedItems, en, filter],
  );
  const groupTotalCount = useMemo(
    () => groupOptions.reduce((sum, opt) => sum + opt.count, 0),
    [groupOptions],
  );
  const fineTypeOptions = useMemo(
    () => buildFineTypeOptions(bookmarkScopedItems, filter, en),
    [bookmarkScopedItems, en, filter],
  );
  const fineTotalCount = useMemo(
    () => fineTypeOptions.reduce((sum, opt) => sum + opt.count, 0),
    [fineTypeOptions],
  );
  const hasMultipleCatalogTypes = fineTypeOptions.length > 1 || groupOptions.length > 1;
  const toolbarFields = useMemo(() => filterFields.filter((f) => f.id !== "type"), [filterFields]);
  const activeGroups = filter.values.group ?? [];
  const activeTypes = filter.values.type ?? [];

  const handleFilterChange = useCallback(
    (next: FilterState) => {
      setFilter((prev) => reconcileCatalogFilter(bookmarkScopedItems, prev, next));
    },
    [bookmarkScopedItems],
  );

  const selectGroup = useCallback(
    (group?: MarketMajorGroupId) => {
      const nextGroup = !group || (activeGroups.length === 1 && activeGroups[0] === group) ? [] : [group];
      handleFilterChange({ ...filter, values: { ...filter.values, group: nextGroup, type: [] } });
    },
    [activeGroups, filter, handleFilterChange],
  );

  const selectType = useCallback(
    (value?: string) => {
      const next = !value || (activeTypes.length === 1 && activeTypes[0] === value) ? [] : [value];
      handleFilterChange({ ...filter, values: { ...filter.values, type: next } });
    },
    [activeTypes, filter, handleFilterChange],
  );

  useEffect(() => {
    if (!catalog || activeBookmarkTags.length === 0) return;
    const available = new Set(bookmarkTags.map((entry) => entry.tag));
    const next = activeBookmarkTags.filter((tag) => available.has(tag));
    if (next.length !== activeBookmarkTags.length) {
      setActiveBookmarkTags(next);
    }
  }, [activeBookmarkTags, bookmarkTags, catalog]);

  useEffect(() => {
    if (!catalog) return;
    setFilter((prev) => pruneStaleCatalogFilter(bookmarkScopedItems, prev));
  }, [bookmarkScopedItems, catalog]);

  const filtering = hasActiveFilters(filter) || activeBookmarkTags.length > 0;
  const selectedExistsInCatalog = Boolean(
    selectedId &&
      (catalog?.items.some((item) => item.id === selectedId) ||
        catalog?.releases?.some((release) => release.id === selectedId)),
  );
  const selectedMissingFromCatalog = Boolean(detail && selectedId && catalog && !loading && !selectedExistsInCatalog);
  const selectedHiddenByFilter = Boolean(
    detail && selectedId && filtering && selectedExistsInCatalog && !items.some((item) => item.id === selectedId),
  );

  useEffect(() => {
    if (selectionKey !== undefined) setView("split");
  }, [selectionKey]);

  useEffect(() => {
    const root = listWrapRef.current;
    if (!root) return;
    const nameByKey = new Map(items.map((item) => [item.id, item.name]));
    const cells = root.querySelectorAll<HTMLElement>(".paper-cardlist-cell[data-card-key]");
    for (const cell of cells) {
      const key = cell.dataset.cardKey;
      const titleEl = cell.querySelector<HTMLElement>(".paper-card-title");
      if (!titleEl || !key) continue;
      const fullName = nameByKey.get(key);
      if (fullName) titleEl.title = fullName;
      else titleEl.removeAttribute("title");
    }
  }, [items, density, mode]);

  const emptyTitle = loading
    ? en ? "Loading the Market of AI catalog…" : "正在获取插件与市场目录…"
    : error
      ? en ? "Catalog unavailable" : "目录暂不可用"
      : filtering
        ? en ? "No matching resources" : "没有匹配的资源"
        : en ? "No published resources" : "暂无可用资源";

  return (
    <div className="paper-scroll-body sp-market-market">
      <div className="sp-instrument">
        <TagBookmarkBar
          tags={bookmarkTags}
          totalCount={catalog?.items.length}
          activeTags={activeBookmarkTags}
          onChangeActiveTags={(next) => {
            setActiveBookmarkTags(next);
            setFilter((prev) => ({ ...EMPTY_FILTER_STATE, query: prev.query }));
          }}
          currentItem={currentBookmarkTarget}
        />
        <ListDetailLayout
          workbench
          splitShare={tier === "tablet" ? 40 : 34}
          mode={mode}
          onModeChange={setView}
          mobileView={selected ? "detail" : "list"}
          listTitle={title}
          listCount={catalog && (items.length === catalog.items.length ? items.length : `${items.length}/${catalog.items.length}`)}
          listHeadingContent={
            hasMultipleCatalogTypes ? (
              <div className="market-taxonomy-bars">
                {groupOptions.length > 1 && (
                  <div className="sp-market-type-bar market-major-group-bar" role="group" aria-label={en ? "Major groups" : "大类分组"}>
                    <button
                      type="button"
                      className="sp-market-type-pill market-major-pill"
                      aria-pressed={activeGroups.length === 0}
                      onClick={() => selectGroup()}
                    >
                      <span>{en ? "All" : "全部"}</span>
                      <span className="sp-market-type-count market-num">{groupTotalCount}</span>
                    </button>
                    {groupOptions.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className="sp-market-type-pill market-major-pill"
                        aria-pressed={activeGroups.includes(opt.value)}
                        onClick={() => selectGroup(opt.value)}
                      >
                        <span>{opt.label}</span>
                        <span className="sp-market-type-count market-num">{opt.count}</span>
                      </button>
                    ))}
                  </div>
                )}
                {fineTypeOptions.length > 1 && (
                  <div className="sp-market-type-bar market-fine-type-bar" role="group" aria-label={en ? "Resource types" : "细分品类"}>
                    <button
                      type="button"
                      className="sp-market-type-pill"
                      aria-pressed={activeTypes.length === 0}
                      onClick={() => selectType()}
                    >
                      <span>{activeGroups.length === 1 ? (en ? "All in group" : "本组全部") : (en ? "All types" : "全部品类")}</span>
                      <span className="sp-market-type-count market-num">{fineTotalCount}</span>
                    </button>
                    {fineTypeOptions.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className="sp-market-type-pill"
                        aria-pressed={activeTypes.includes(opt.value)}
                        onClick={() => selectType(opt.value)}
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
          listActions={
            <>
              {actions}
              <Button
                size="small"
                className="sp-market-refresh-btn"
                data-action="refresh-catalog"
                busy={loading}
                disabled={busy}
                title={en ? "Fetch latest catalog from market" : "从市场拉取最新目录"}
                onClick={onRefresh}
              >
                <RefreshCatalogIcon spinning={loading} />
                <span>{loading ? (en ? "Refreshing…" : "刷新中…") : en ? "Refresh catalog" : "刷新目录"}</span>
              </Button>
            </>
          }
          listToolbar={
            <FilterBar
              state={filter}
              onChange={handleFilterChange}
              fields={toolbarFields}
              searchPlaceholder={en ? "Search plugins, resources, SOUL personas, authors or tags…" : "搜索插件、资源、秘书人格、作者或标签…"}
              resultCount={items.length}
              density={density}
              onDensityChange={setDensity}
            />
          }
          list={
            <>
              {error && (
                <div className="sp-market-error" role="alert">
                  {error}{" "}
                  <Button size="small" disabled={busy || loading} onClick={onRefresh}>
                    {en ? "Retry" : "重试取目录"}
                  </Button>
                </div>
              )}
              <div ref={listWrapRef} className="market-catalog-list-wrap">
                <WorkbenchList
                  items={items}
                  getKey={(item) => item.id}
                  selectedKey={selectedId}
                  density={density}
                  ariaLabel={en ? "Market and plugin resources" : "插件与市场资源"}
                  onOpen={(item) => {
                    if (!busy) {
                      setView("split");
                      onOpen(item);
                    }
                  }}
                  card={(item) => {
                    const avatarSrc =
                      item.card_profile?.avatar && resolveAvatarSrc(item.card_profile.avatar)
                        ? item.card_profile.avatar
                        : undefined;
                    const leading =
                      item.type === "secretary_template" || item.type === "identity_template" ? (
                        <AvatarBadge
                          src={avatarSrc}
                          name={item.name}
                          tone={item.type === "secretary_template" ? "gold" : "seal"}
                        />
                      ) : undefined;
                    const attribution = resolveUpstreamAttribution(item.upstream);
                    const extraComposition = cardComposition?.(item, en);
                    const composition = attribution ? (
                      <>
                        <UpstreamCardAttribution
                          attribution={attribution}
                          en={en}
                          openExternal={bridge?.openExternal}
                        />
                        {extraComposition}
                      </>
                    ) : (
                      extraComposition
                    );
                    const isRuntimeOnly = item.originKind === "runtime";
                    const openCard = () => {
                      if (!busy) {
                        setView("split");
                        onOpen(item);
                      }
                    };
                    const pluginIdText = item.nativePluginId || item.id;
                    const metrics = isRuntimeOnly
                      ? [
                          {
                            label: en ? "Plugin ID" : "插件 ID",
                            value: (
                              <span
                                className="market-card-metric-val"
                                title={pluginIdText}
                                onClick={openCard}
                              >
                                {pluginIdText}
                              </span>
                            ),
                          },
                          {
                            label: en ? "Source" : "来源",
                            value: item.runtimePlugin
                              ? pluginSourceLabel(item.runtimePlugin.source, en)
                              : (en ? "Installed locally" : "本机已装"),
                          },
                        ]
                      : attribution
                        ? item.dependency_lock && item.dependency_lock.length > 0
                          ? [{ label: en ? "Pinned dependencies" : "锁定依赖", value: item.dependency_lock.length }]
                          : undefined
                        : [
                            { label: en ? "Maintainer" : "维护者", value: item.owner_github || item.source },
                            ...(item.dependency_lock && item.dependency_lock.length > 0
                              ? [{ label: en ? "Pinned dependencies" : "锁定依赖", value: item.dependency_lock.length }]
                              : []),
                          ];

                    const badge = attribution
                      ? undefined
                      : discoverCardBadge(
                          {
                            originKind: item.originKind ?? "online",
                            isShippedBundled: Boolean(item.isShippedBundled),
                            source: item.source === "official" ? "official" : "community",
                            runtimePlugin: item.runtimePlugin,
                          },
                          en,
                        );
                    const fineLabel = fineTypeLabel(item.type, en);
                    const metaSummary = `${fineLabel} · v${item.version}`;
                    const metaTooltip =
                      item.nativePluginId && item.nativePluginId !== item.name
                        ? `${metaSummary} · ${item.nativePluginId}`
                        : metaSummary;

                    return {
                      className: "market-discover-card",
                      title: item.name,
                      leading,
                      status: resolveCardStatus(item, en),
                      meta: (
                        <>
                          <span
                            className="market-card-meta-line"
                            title={metaTooltip}
                            onClick={openCard}
                          >
                            <span className="market-card-meta-type">{fineLabel}</span>
                            <span className="market-card-meta-sep" aria-hidden="true">·</span>
                            <span className="market-card-meta-ver market-num">v{item.version}</span>
                          </span>
                          {item.revocation && (
                            <span className="market-card-notice" data-severity={item.revocation.severity}>
                              <ReleaseNotice {...item.revocation} en={en} />
                            </span>
                          )}
                        </>
                      ),
                      summary: item.summary,
                      showCompactSummary,
                      composition,
                      tags: [...new Set([...(bookmarks[item.id] ?? []), ...(item.categories ?? []), ...(item.tags ?? [])])],
                      badge,
                      metrics,
                    };
                  }}
                  empty={
                    <EmptyState
                      center
                      title={emptyTitle}
                      actions={
                        filtering ? (
                          <Button
                            onClick={() => {
                              setFilter(EMPTY_FILTER_STATE);
                              setActiveBookmarkTags([]);
                            }}
                          >
                            {en ? "Clear filters" : "清除筛选"}
                          </Button>
                        ) : undefined
                      }
                    />
                  }
                />
              </div>
            </>
          }
          detail={
            detail ? (
              <div className="sp-market-detail-wrap">
                {tier === "mobile" && onClearSelection && (
                  <div className="market-mobile-back">
                    <Button size="small" variant="quiet" disabled={busy} onClick={onClearSelection}>
                      ← {en ? "List" : "返回列表"}
                    </Button>
                  </div>
                )}
                {selectedMissingFromCatalog ? (
                  <div className="sp-market-filter-notice" role="status">
                    <span>{en ? "This item is no longer in the catalog." : "该条目已不在当前目录中"}</span>
                    <span className="sp-market-filter-notice-actions">
                      {onClearSelection && (
                        <Button size="small" variant="quiet" disabled={busy} onClick={onClearSelection}>
                          {en ? "Close preview" : "关闭预览"}
                        </Button>
                      )}
                    </span>
                  </div>
                ) : (
                  selectedHiddenByFilter && (
                    <div className="sp-market-filter-notice" role="status">
                      <span>{en ? "Hidden by current filters." : "当前筛选无此条目"}</span>
                      <span className="sp-market-filter-notice-actions">
                        {items.length > 0 && (
                          <Button size="small" variant="quiet" disabled={busy} onClick={() => onOpen(items[0])}>
                            {en ? "Open first match" : "查看首条结果"}
                          </Button>
                        )}
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={busy}
                          onClick={() => {
                            setFilter(EMPTY_FILTER_STATE);
                            setActiveBookmarkTags([]);
                          }}
                        >
                          {en ? "Clear filters" : "清除筛选"}
                        </Button>
                        {onClearSelection && (
                          <Button size="small" variant="quiet" disabled={busy} onClick={onClearSelection}>
                            {en ? "Close preview" : "关闭预览"}
                          </Button>
                        )}
                      </span>
                    </div>
                  )
                )}
                {detail}
              </div>
            ) : (
              <EmptyState center title={en ? "Select a resource to preview" : "选择左侧插件或资源查看详情"} />
            )
          }
        />
      </div>
    </div>
  );
}
