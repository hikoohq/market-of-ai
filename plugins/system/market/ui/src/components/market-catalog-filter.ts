import { marketTypeName, type FilterField, type FilterState, type MarketCatalogRow, type MarketRows } from "@hikoo-core/ai-weaver-ui/react";
import { resolveUpstreamAttribution, upstreamSearchTokens } from "../upstream-attribution.js";

const BOOKMARKS_STORAGE_KEY = "hikoo.market.bookmarks.v1";
export const MARKET_BOOKMARKS_EVENT = "hikoo:market-bookmarks-changed";

export type MarketBookmarkMap = Record<string, string[]>;

export type CatalogItemWithUpstream = MarketCatalogRow & {
  upstream?: unknown;
};

const MARKET_TYPE_ORDER = [
  "identity_template",
  "secretary_template",
  "group_template",
  "skill",
  "mcp",
  "provider_preset",
  "channel",
  "harness_adapter",
] as const;
const MARKET_INSTALL_ORDER = ["updatable", "installed", "not_installed"] as const;
const MARKET_FILTER_FIELD_ORDER = ["type", "install", "category", "tag", "source"] as const;

const MARKET_TYPE_ZH: Record<string, string> = {
  skill: "Skill",
  mcp: "MCP",
  identity_template: "身份模板",
  group_template: "项目组模板",
  secretary_template: "秘书模板",
  provider_preset: "供应商预设",
  harness_adapter: "Harness 适配器",
  channel: "渠道",
};
const MARKET_TYPE_EN: Record<string, string> = {
  skill: "Skill",
  mcp: "MCP",
  identity_template: "Identity template",
  group_template: "Group template",
  secretary_template: "Secretary template",
  provider_preset: "Provider preset",
  harness_adapter: "Harness adapter",
  channel: "Channel",
};

function normalizeTokens(input: readonly string[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function readStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readMarketBookmarks(): MarketBookmarkMap {
  const storage = readStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(BOOKMARKS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: MarketBookmarkMap = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanId = id.trim();
      if (!cleanId || !Array.isArray(value)) continue;
      const tags = normalizeTokens(
        value.filter((entry): entry is string => typeof entry === "string"),
        32,
      );
      if (tags.length > 0) out[cleanId] = tags;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveMarketItemBookmarks(itemId: string, nextTags: readonly string[]): MarketBookmarkMap {
  const cleanId = itemId.trim();
  const next: MarketBookmarkMap = { ...readMarketBookmarks() };
  if (cleanId) {
    const normalized = normalizeTokens(nextTags, 32);
    if (normalized.length > 0) next[cleanId] = normalized;
    else delete next[cleanId];
  }
  const storage = readStorage();
  if (storage) {
    try {
      storage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota / private-mode storage errors; keep in-memory state responsive.
    }
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent(MARKET_BOOKMARKS_EVENT));
    } catch {
      // Ignore environments without CustomEvent support.
    }
  }
  return next;
}

export function filterMarketItemsByBookmarks<T extends { id: string }>(
  items: readonly T[],
  bookmarks: Readonly<MarketBookmarkMap>,
  activeTags: readonly string[],
): T[] {
  if (activeTags.length === 0) return [...items];
  const wanted = new Set(activeTags.map((tag) => tag.trim()).filter(Boolean));
  if (wanted.size === 0) return [...items];
  return items.filter((item) => {
    const itemTags = bookmarks[item.id];
    return Boolean(itemTags?.some((tag) => wanted.has(tag)));
  });
}

function facetValues(item: CatalogItemWithUpstream): Record<string, readonly string[]> {
  const install =
    item.local_status === "updatable"
      ? ["installed", "updatable"]
      : item.local_status === "installed"
        ? ["installed"]
        : ["not_installed"];
  return {
    group: item.market_group ? [item.market_group] : [],
    type: [item.type],
    install,
    category: item.categories ?? [],
    tag: item.tags ?? [],
    source: [item.source],
  };
}

function matchesQuery(item: CatalogItemWithUpstream, options: Record<string, readonly string[]>, query: string): boolean {
  if (!query) return true;
  const attribution = resolveUpstreamAttribution(item.upstream);
  const tokens = [
    item.name,
    item.id,
    item.summary,
    attribution ? undefined : item.owner_github,
    item.type,
    marketTypeName(item.type),
    marketTypeName(item.type, true),
    ...options.category,
    ...options.tag,
    ...upstreamSearchTokens(item.upstream),
  ];
  return tokens.filter(Boolean).join(" ").toLocaleLowerCase().includes(query);
}

function filterExcluding<T extends CatalogItemWithUpstream>(
  items: readonly T[],
  filter: FilterState | undefined,
  excludeField?: string,
  includeQuery = true,
): T[] {
  if (!filter) return [...items];
  const query = includeQuery ? filter.query.trim().toLocaleLowerCase() : "";
  const activeEntries = Object.entries(filter.values).filter(
    ([field, selected]) => field !== excludeField && selected.length > 0,
  );
  if (!query && activeEntries.length === 0) return [...items];
  return items.filter((item) => {
    const options = facetValues(item);
    if (!activeEntries.every(([field, selected]) => selected.some((value) => options[field]?.includes(value)))) {
      return false;
    }
    return matchesQuery(item, options, query);
  });
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameFilterValues(
  a: Readonly<Record<string, readonly string[]>>,
  b: Readonly<Record<string, readonly string[]>>,
): boolean {
  const aKeys = Object.keys(a).filter((key) => (a[key]?.length ?? 0) > 0);
  const bKeys = Object.keys(b).filter((key) => (b[key]?.length ?? 0) > 0);
  return aKeys.length === bKeys.length && aKeys.every((key) => sameStringList(a[key], b[key]));
}

export function filterCatalogItems<T extends CatalogItemWithUpstream>(items: readonly T[], filter: FilterState): T[] {
  return filterExcluding(items, filter, undefined, true);
}

export function buildCatalogFilters<T extends CatalogItemWithUpstream>(
  catalog: MarketRows<T>,
  quickField = "type",
  english = false,
  filter?: FilterState,
): FilterField[] {
  const fields: { id: string; label: string; titles?: Record<string, string> }[] = [
    { id: "type", label: english ? "Type" : "资源类型", titles: english ? MARKET_TYPE_EN : MARKET_TYPE_ZH },
    {
      id: "install",
      label: english ? "Status" : "安装状态",
      titles: english
        ? { updatable: "Update available", installed: "Installed", not_installed: "Not installed" }
        : { updatable: "可更新", installed: "已安装", not_installed: "未安装" },
    },
    { id: "category", label: english ? "Category" : "分类" },
    { id: "tag", label: english ? "Tag" : "标签" },
    {
      id: "source",
      label: english ? "Source" : "来源",
      titles: english ? { official: "Official", community: "Community" } : { official: "官方", community: "社区" },
    },
  ];
  const hasAnyInstalled =
    catalog.items.some((item) => Boolean(item.local_status)) || Boolean(filter?.values.install?.length);
  const taxonomy = catalog.taxonomy?.officialCategories;

  return fields
    .map(({ id, label, titles }) => {
      const scopedItems = filterExcluding(catalog.items, filter, id, true);
      const counts = new Map<string, number>();
      for (const item of scopedItems) {
        for (const value of new Set(facetValues(item)[id])) {
          counts.set(value, (counts.get(value) ?? 0) + 1);
        }
      }
      for (const selectedValue of filter?.values[id] ?? []) {
        if (!counts.has(selectedValue)) counts.set(selectedValue, 0);
      }
      const keys = [...counts.keys()];
      const ordered =
        id === "type"
          ? [...new Set([...MARKET_TYPE_ORDER.filter((v) => counts.has(v)), ...keys])]
          : id === "install"
            ? [...new Set([...MARKET_INSTALL_ORDER.filter((v) => counts.has(v)), ...keys])]
            : id === "category" && Array.isArray(taxonomy)
              ? [...new Set([...taxonomy.filter((v): v is string => typeof v === "string" && counts.has(v)), ...keys])]
              : keys;
      return {
        id,
        label,
        multiple: true,
        quick: id === quickField,
        options: ordered.map((value) => ({ value, label: titles?.[value] ?? value, count: counts.get(value) })),
      };
    })
    .filter((field) => field.options.length > 0 && (field.id !== "install" || hasAnyInstalled));
}

export function reconcileCatalogFilter<T extends CatalogItemWithUpstream>(
  items: readonly T[],
  previous: FilterState,
  next: FilterState,
): FilterState {
  const allFields = new Set([...Object.keys(previous.values), ...Object.keys(next.values)]);
  const changedFields: string[] = [];
  for (const field of allFields) {
    if (!sameStringList(previous.values[field], next.values[field])) {
      changedFields.push(field);
    }
  }
  if (changedFields.length === 0) return next;

  const kept: Record<string, readonly string[]> = {};
  for (const field of changedFields) {
    const selected = next.values[field];
    if (selected?.length) kept[field] = [...selected];
  }

  const orderedOthers = [
    ...MARKET_FILTER_FIELD_ORDER.filter((field) => !changedFields.includes(field)),
    ...Object.keys(next.values).filter(
      (field) => !changedFields.includes(field) && !(MARKET_FILTER_FIELD_ORDER as readonly string[]).includes(field),
    ),
  ];

  for (const field of orderedOthers) {
    const selected = next.values[field];
    if (!selected?.length) continue;
    const candidates = filterExcluding(items, { query: "", values: kept }, undefined, false);
    const available = new Set<string>();
    for (const item of candidates) {
      for (const value of facetValues(item)[field] ?? []) available.add(value);
    }
    const valid = selected.filter((value) => available.has(value));
    if (valid.length > 0) kept[field] = valid;
  }

  return sameFilterValues(next.values, kept) ? next : { ...next, values: kept };
}

export function pruneStaleCatalogFilter<T extends CatalogItemWithUpstream>(
  items: readonly T[],
  filter: FilterState,
): FilterState {
  const entries = Object.entries(filter.values).filter(([, selected]) => selected.length > 0);
  if (entries.length === 0) return filter;
  const kept: Record<string, readonly string[]> = {};
  const orderedFields = [
    ...MARKET_FILTER_FIELD_ORDER,
    ...entries.map(([field]) => field).filter((field) => !(MARKET_FILTER_FIELD_ORDER as readonly string[]).includes(field)),
  ];
  for (const field of orderedFields) {
    const selected = filter.values[field];
    if (!selected?.length) continue;
    const candidates = filterExcluding(items, { query: "", values: kept }, undefined, false);
    const available = new Set<string>();
    for (const item of candidates) {
      for (const value of facetValues(item)[field] ?? []) available.add(value);
    }
    const valid = selected.filter((value) => available.has(value));
    if (valid.length > 0) kept[field] = valid;
  }
  return sameFilterValues(filter.values, kept) ? filter : { ...filter, values: kept };
}
