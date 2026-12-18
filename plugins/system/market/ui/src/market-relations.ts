import type {
  MarketCatalogItem,
  MarketCatalogView,
  MarketPackageType,
  MarketPin,
  MarketPreview,
  MarketRelease,
} from "@hikoo-plugins/system-shared/browser";

export interface MarketRelationEntry {
  id: string;
  name: string;
  type?: MarketPackageType;
  version: string;
  pin: MarketPin;
}

export interface MarketBrowseHistoryEntry {
  pin: MarketPin;
  label: string;
  type?: MarketPackageType;
}

const MAX_BROWSE_HISTORY = 12;

const RELATION_TYPE_ORDER: Readonly<Record<string, number>> = {
  identity_template: 0,
  skill: 1,
  mcp: 2,
  channel: 3,
  harness_adapter: 4,
  provider_preset: 5,
  group_template: 6,
  secretary_template: 7,
};

const RELATION_TYPE_LABEL_ZH: Readonly<Record<string, string>> = {
  identity_template: "身份模板",
  skill: "Skill",
  mcp: "MCP",
  channel: "外部渠道",
  harness_adapter: "引擎适配器",
  provider_preset: "供应商预设",
  group_template: "项目组模板",
  secretary_template: "秘书模板",
};

const RELATION_TYPE_LABEL_EN: Readonly<Record<string, string>> = {
  identity_template: "Identity",
  skill: "Skill",
  mcp: "MCP",
  channel: "Channel",
  harness_adapter: "Engine Adapter",
  provider_preset: "Provider",
  group_template: "Group Template",
  secretary_template: "Secretary Template",
};

export function inferPackageTypeFromId(id: string): MarketPackageType | undefined {
  if (id.startsWith("identity-templates/")) return "identity_template";
  if (id.startsWith("group-templates/")) return "group_template";
  if (id.startsWith("secretary-templates/")) return "secretary_template";
  if (id.startsWith("skills/")) return "skill";
  if (id.startsWith("mcps/")) return "mcp";
  if (id.startsWith("channels/")) return "channel";
  if (id.startsWith("harness-adapters/")) return "harness_adapter";
  if (id.startsWith("provider-presets/")) return "provider_preset";
  return undefined;
}

export function relationTypeLabel(type: MarketPackageType | undefined, en: boolean): string {
  if (!type) return en ? "Package" : "资源包";
  return (en ? RELATION_TYPE_LABEL_EN[type] : RELATION_TYPE_LABEL_ZH[type]) ?? (en ? "Package" : "资源包");
}

export function formatFallbackPackageName(
  id: string,
  type: MarketPackageType | undefined,
  en: boolean,
): string {
  const slug = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
  const words = slug
    .split(/[-_]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (words.length > 0) {
    return words
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
  }
  return relationTypeLabel(type, en);
}

function samePin(a: MarketPin, b: MarketPin): boolean {
  return a.id === b.id && a.version === b.version && a.commit === b.commit;
}

function relationTypeRank(type?: MarketPackageType): number {
  return type && type in RELATION_TYPE_ORDER ? RELATION_TYPE_ORDER[type] : 9;
}

function compareRelations(a: MarketRelationEntry, b: MarketRelationEntry, en: boolean): number {
  const rankDiff = relationTypeRank(a.type) - relationTypeRank(b.type);
  if (rankDiff !== 0) return rankDiff;
  return a.name.localeCompare(b.name, en ? "en" : "zh-Hans-CN");
}

function findMatchingRelease(
  releases: readonly MarketRelease[] | undefined,
  id: string,
  version: string,
  commit: string,
): MarketRelease | undefined {
  if (!releases?.length) return undefined;
  return (
    releases.find((r) => r.id === id && r.version === version && r.commit_sha === commit) ??
    releases.find((r) => r.id === id && r.commit_sha === commit)
  );
}

export function resolveMarketPackageDependencies(args: {
  pin: MarketPin;
  preview?: MarketPreview;
  catalog?: MarketCatalogView;
  en: boolean;
}): MarketRelationEntry[] {
  const { pin, preview, catalog, en } = args;
  const matchingPreview = preview && samePin(preview.pin, pin) ? preview : undefined;
  const itemById = new Map<string, MarketCatalogItem>(
    (catalog?.items ?? []).map((item) => [item.id, item]),
  );
  const previewPkgById = new Map(
    (matchingPreview?.packages ?? []).map((pkg) => [pkg.id, pkg]),
  );

  const lockById = new Map<string, MarketRelease["dependency_lock"][number]>();
  const targetRelease = findMatchingRelease(catalog?.releases, pin.id, pin.version, pin.commit);
  const targetItem = itemById.get(pin.id);
  const rawLocks =
    matchingPreview?.target.dependency_lock ??
    targetRelease?.dependency_lock ??
    targetItem?.dependency_lock ??
    [];
  for (const dep of rawLocks) {
    if (!dep?.id || dep.id === pin.id) continue;
    if (!lockById.has(dep.id)) lockById.set(dep.id, dep);
  }

  const depIds = new Set<string>(lockById.keys());
  for (const pkg of matchingPreview?.packages ?? []) {
    if (pkg.id && pkg.id !== pin.id) depIds.add(pkg.id);
  }

  const entries: MarketRelationEntry[] = [];
  for (const depId of depIds) {
    const previewPkg = previewPkgById.get(depId);
    const depLock = lockById.get(depId);
    const catalogItem = itemById.get(depId);
    const lockedRelease = depLock
      ? findMatchingRelease(catalog?.releases, depLock.id, depLock.version, depLock.commit_sha)
      : undefined;

    let targetPin: MarketPin | undefined;
    if (previewPkg) {
      targetPin = { id: previewPkg.id, version: previewPkg.version, commit: previewPkg.commit };
    } else if (lockedRelease) {
      targetPin = {
        id: lockedRelease.id,
        version: lockedRelease.version,
        commit: lockedRelease.commit_sha,
      };
    } else if (depLock && depLock.version && depLock.commit_sha) {
      targetPin = { id: depLock.id, version: depLock.version, commit: depLock.commit_sha };
    } else if (catalogItem) {
      targetPin = {
        id: catalogItem.id,
        version: catalogItem.version,
        commit: catalogItem.commit_sha,
      };
    }
    if (!targetPin) continue;

    // Avoid dangling links if neither preview nor catalog knows this package.
    if (!previewPkg && !lockedRelease && !catalogItem) continue;

    const type = previewPkg?.type ?? catalogItem?.type ?? inferPackageTypeFromId(depId);
    const name =
      previewPkg?.name?.trim() ||
      catalogItem?.name?.trim() ||
      formatFallbackPackageName(depId, type, en);

    entries.push({
      id: depId,
      name,
      type,
      version: targetPin.version,
      pin: targetPin,
    });
  }

  return entries.sort((a, b) => compareRelations(a, b, en));
}

export function resolveMarketReferencingTemplates(args: {
  targetId: string;
  catalog?: MarketCatalogView;
  en: boolean;
}): MarketRelationEntry[] {
  const { targetId, catalog, en } = args;
  if (!targetId || !catalog?.items?.length) return [];

  const entries: MarketRelationEntry[] = [];
  for (const item of catalog.items) {
    if (item.id === targetId) continue;
    if (item.type !== "group_template" && item.type !== "secretary_template") continue;

    const directLock = item.dependency_lock ?? [];
    const activeRelease =
      directLock.length > 0
        ? undefined
        : findMatchingRelease(catalog.releases, item.id, item.version, item.commit_sha);
    const locks = directLock.length > 0 ? directLock : (activeRelease?.dependency_lock ?? []);
    if (!locks.some((dep) => dep.id === targetId)) continue;

    entries.push({
      id: item.id,
      name: item.name?.trim() || formatFallbackPackageName(item.id, item.type, en),
      type: item.type,
      version: item.version,
      pin: {
        id: item.id,
        version: item.version,
        commit: item.commit_sha,
      },
    });
  }

  return entries.sort((a, b) => compareRelations(a, b, en));
}

export function pushBrowseHistory(
  stack: readonly MarketBrowseHistoryEntry[],
  entry: MarketBrowseHistoryEntry,
): MarketBrowseHistoryEntry[] {
  const last = stack[stack.length - 1];
  if (last && samePin(last.pin, entry.pin)) {
    return [...stack];
  }
  const next = [...stack, entry];
  return next.length > MAX_BROWSE_HISTORY ? next.slice(next.length - MAX_BROWSE_HISTORY) : next;
}

export function popBrowseHistory(
  stack: readonly MarketBrowseHistoryEntry[],
): { entry: MarketBrowseHistoryEntry | null; next: MarketBrowseHistoryEntry[] } {
  if (stack.length === 0) return { entry: null, next: [] };
  return {
    entry: stack[stack.length - 1] ?? null,
    next: stack.slice(0, -1),
  };
}
