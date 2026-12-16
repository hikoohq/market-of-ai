import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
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
  marketTypeName,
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
import { resolveUpstreamAttribution } from "../upstream-attribution.js";
import {
  MARKET_BOOKMARKS_EVENT,
  buildCatalogFilters,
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

/** Local Market catalog presentation with Style 1 upstream attribution and zero vortex-of-ai changes. */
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
  const hasMultipleCatalogTypes = useMemo(() => {
    const seen = new Set<string>();
    for (const item of bookmarkScopedItems) {
      seen.add(item.type);
      if (seen.size > 1) return true;
    }
    return false;
  }, [bookmarkScopedItems]);
  const typeOptions = useMemo(
    () => filterFields.find((f) => f.id === "type")?.options ?? [],
    [filterFields],
  );
  const typeTotalCount = useMemo(
    () => typeOptions.reduce((sum, opt) => sum + (opt.count ?? 0), 0),
    [typeOptions],
  );
  const toolbarFields = useMemo(() => filterFields.filter((f) => f.id !== "type"), [filterFields]);
  const activeTypes = filter.values.type ?? [];
  const handleFilterChange = useCallback(
    (next: FilterState) => {
      setFilter((prev) => reconcileCatalogFilter(bookmarkScopedItems, prev, next));
    },
    [bookmarkScopedItems],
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

  const emptyTitle = loading
    ? en ? "Loading the Market of AI catalog…" : "正在获取市场目录…"
    : error
      ? en ? "Catalog unavailable" : "目录暂不可用"
      : filtering
        ? en ? "No matching resources" : "没有匹配的资源"
        : en ? "No published resources" : "暂无已发布的资源";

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
              <div className="sp-market-type-bar" role="group" aria-label={en ? "Resource types" : "资源类型"}>
                <button
                  type="button"
                  className="sp-market-type-pill"
                  aria-pressed={activeTypes.length === 0}
                  onClick={() => selectType()}
                >
                  <span>{en ? "All" : "全部"}</span>
                  <span className="sp-market-type-count">{typeTotalCount}</span>
                </button>
                {typeOptions.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className="sp-market-type-pill"
                    aria-pressed={activeTypes.includes(opt.value)}
                    onClick={() => selectType(opt.value)}
                  >
                    <span>{opt.label}</span>
                    {opt.count !== undefined && <span className="sp-market-type-count">{opt.count}</span>}
                  </button>
                ))}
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
              searchPlaceholder={en ? "Search resources, authors or tags…" : "搜索资源、作者或标签…"}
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
              <WorkbenchList
                items={items}
                getKey={(item) => item.id}
                selectedKey={selectedId}
                density={density}
                ariaLabel={en ? "Market resources" : "市场资源"}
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
                  const metrics = attribution
                    ? item.dependency_lock && item.dependency_lock.length > 0
                      ? [{ label: en ? "Pinned dependencies" : "锁定依赖", value: item.dependency_lock.length }]
                      : undefined
                    : [
                        { label: en ? "Maintainer" : "维护者", value: item.owner_github || item.source },
                        ...(item.dependency_lock
                          ? [{ label: en ? "Pinned dependencies" : "锁定依赖", value: item.dependency_lock.length }]
                          : []),
                      ];

                  return {
                    title: item.name,
                    leading,
                    status:
                      item.local_status === "updatable"
                        ? { tone: "waiting", label: en ? "Update available" : "可更新" }
                        : item.local_status === "installed"
                          ? {
                              tone: "ok",
                              label:
                                item.local_copies && item.local_copies > 1
                                  ? en
                                    ? `Installed (${item.local_copies})`
                                    : `已安装 (${item.local_copies})`
                                  : en
                                    ? "Installed"
                                    : "已安装",
                            }
                          : undefined,
                    meta: (
                      <>
                        {marketTypeName(item.type, en)} · v{item.version}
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
                    badge: attribution
                      ? undefined
                      : item.source === "official"
                        ? en ? "Official" : "官方"
                        : en ? "Community" : "社区",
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
              <EmptyState center title={en ? "Select a resource to preview" : "选择资源以预览安装"} />
            )
          }
        />
      </div>
    </div>
  );
}
