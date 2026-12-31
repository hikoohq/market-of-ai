import { MARKET_PLUGIN_ID, type UiBridge } from "@hikoo-core/ai-law-contracts";
import type { MarketSecretaryConfirmedChannel } from "./secretary-uninstall-preview.js";
import {
  compareVersion,
  type MarketAdoptedCopy,
  type MarketAdoptedType,
  type MarketCatalogItem,
  type MarketCatalogView,
  type MarketPackageType,
  type MarketPin,
  type MarketUninstallResult,
} from "@hikoo-plugins/system-shared/browser";

export { compareVersion, type MarketUninstallResult };

export type MarketMajorGroupId = "extensions" | "tools" | "templates";

export type MarketUnifiedType = "system_plugin" | MarketPackageType;

export type PluginSignatureStatus = "bundled" | "unrecorded" | "untrusted-key" | "invalid" | "verified";

export interface PluginReleaseSignature {
  pluginId: string;
  version: string;
  target: string;
  sha256: string;
  signature: string;
}

export interface PluginInstalledRelease {
  version: string;
  target: string;
  sha256: string;
  compatible: boolean;
  active: boolean;
  signerSpkiSha256?: string;
  community?: unknown;
}

export interface PluginInventoryItem {
  id: string;
  name: string;
  kind?: string;
  description?: string;
  capabilities?: string[];
  source: "installed" | "bundled" | "available";
  publisher: "official" | "trusted" | "untrusted";
  activeVersion?: string;
  activeTarget?: string;
  activeSha256?: string;
  signatureStatus: PluginSignatureStatus;
  state: string;
  enabled: boolean;
  error?: string;
  versions: PluginInstalledRelease[];
}

export interface PluginInventory {
  officialKeyConfigured: boolean;
  officialKeyTrusted?: boolean;
  officialKeyFingerprint?: string;
  platformTarget: string;
  plugins: PluginInventoryItem[];
  trustedPublishers: Array<{ pluginId: string; fingerprint: string }>;
}

export interface OfficialKeyStatusView {
  state: "official" | "unofficial" | "unverified" | "missing";
  tone: "ok" | "waiting";
  label: string;
}

export function resolveOfficialKeyStatus(
  inventory: Pick<PluginInventory, "officialKeyConfigured" | "officialKeyTrusted"> | undefined,
  en: boolean,
): OfficialKeyStatusView {
  if (!inventory?.officialKeyConfigured) {
    return { state: "missing", tone: "waiting", label: en ? "Not configured" : "未配置" };
  }
  if (inventory.officialKeyTrusted === true) {
    return { state: "official", tone: "ok", label: en ? "Official key configured" : "已配置官方公钥" };
  }
  if (inventory.officialKeyTrusted === false) {
    return { state: "unofficial", tone: "waiting", label: en ? "Unofficial build key" : "非官方构建公钥" };
  }
  return { state: "unverified", tone: "waiting", label: en ? "Unverified" : "未验证" };
}

export interface PluginVerifyResult {
  ok: boolean;
  sourceKind: "local" | "https" | "invalid";
  sourceValid: boolean;
  sourceError?: string;
  signature?: PluginReleaseSignature;
  signatureSource?: "inline" | "file" | "sibling";
  signaturePath?: string;
  signatureMissing?: boolean;
  signatureError?: string;
  isOfficial?: boolean;
  targetCompatible?: boolean;
  activeVersion?: string;
  activeTarget?: string;
  activeSha256?: string;
  recoveryPending?: boolean;
  action?: "install" | "upgrade" | "reinstall" | "downgrade-blocked";
  trustStatus?: "official" | "official-key-missing" | "trusted" | "untrusted";
  publisherFingerprint?: string;
  signatureValid?: boolean;
  digestStatus: "skipped" | "pending-download" | "matched" | "mismatch" | "unreadable";
  actualSha256?: string;
  digestError?: string;
  requiresMarket?: boolean;
  reason?: string;
  reasons: string[];
}

const REQUIRES_MARKET_FALLBACK_REASON =
  "Install this plugin through Market of AI for its approved isolation policy.";

export function isOfflineVerifyInstallable(result: PluginVerifyResult | null | undefined): boolean {
  return Boolean(result?.ok && !result.requiresMarket && result.signature);
}

export function isRequiresMarketError(failure: unknown): boolean {
  if (!failure || typeof failure !== "object") return false;
  const rec = failure as {
    details?: { requiresMarket?: unknown };
    cause?: { details?: { requiresMarket?: unknown } };
  };
  const details = rec.details ?? rec.cause?.details;
  return details?.requiresMarket === true;
}

export function applyInstallRequiresMarket(
  result: PluginVerifyResult,
  reason = REQUIRES_MARKET_FALLBACK_REASON,
): PluginVerifyResult {
  const cleanReason = reason.trim() || REQUIRES_MARKET_FALLBACK_REASON;
  const reasons = result.reasons.includes(cleanReason)
    ? result.reasons
    : [...result.reasons, cleanReason];
  return { ...result, ok: false, requiresMarket: true, reason: cleanReason, reasons };
}

export interface ShellToolEntry {
  id: string;
  title: string;
  version: string;
  description: string;
  capabilities: string[];
  modes: Array<"embedded" | "standalone">;
  embeddedUrl?: string;
}

export const MARKET_MAJOR_GROUP_ORDER: readonly MarketMajorGroupId[] = [
  "extensions",
  "tools",
  "templates",
];

export const MARKET_FINE_TYPE_ORDER: readonly MarketUnifiedType[] = [
  "system_plugin",
  "channel",
  "harness_adapter",
  "skill",
  "mcp",
  "identity_template",
  "secretary_template",
  "group_template",
  "provider_preset",
];

export const GROUP_FINE_TYPES: Readonly<Record<MarketMajorGroupId, readonly MarketUnifiedType[]>> = {
  extensions: ["system_plugin", "channel", "harness_adapter"],
  tools: ["skill", "mcp"],
  templates: ["identity_template", "secretary_template", "group_template", "provider_preset"],
};

const GROUP_LABELS_ZH: Readonly<Record<MarketMajorGroupId, string>> = {
  extensions: "扩展插件",
  tools: "工具能力",
  templates: "角色与配置模板",
};

const GROUP_LABELS_EN: Readonly<Record<MarketMajorGroupId, string>> = {
  extensions: "Extensions",
  tools: "Tools",
  templates: "Templates",
};

const FINE_TYPE_LABELS_ZH: Readonly<Record<string, string>> = {
  system_plugin: "系统功能插件",
  channel: "外部渠道",
  harness_adapter: "AI 引擎适配器",
  skill: "Skill",
  mcp: "MCP",
  identity_template: "身份模板",
  secretary_template: "秘书模板",
  group_template: "项目组模板",
  provider_preset: "模型供应商预设",
};

const FINE_TYPE_LABELS_EN: Readonly<Record<string, string>> = {
  system_plugin: "System Plugins",
  channel: "External Channels",
  harness_adapter: "AI Engine Adapters",
  skill: "Skill",
  mcp: "MCP",
  identity_template: "Identity Templates",
  secretary_template: "Secretary Templates",
  group_template: "Group Templates",
  provider_preset: "Provider Presets",
};

export function majorGroupLabel(group: MarketMajorGroupId, en = false): string {
  return (en ? GROUP_LABELS_EN : GROUP_LABELS_ZH)[group];
}

export function fineTypeLabel(type: string, en = false): string {
  return (en ? FINE_TYPE_LABELS_EN : FINE_TYPE_LABELS_ZH)[type] ?? type;
}

export function fineTypeToGroup(type: string): MarketMajorGroupId {
  if (type === "system_plugin" || type === "channel" || type === "harness_adapter") return "extensions";
  if (type === "skill" || type === "mcp") return "tools";
  return "templates";
}

export function isProtectedMarketPlugin(pluginId: string | undefined): boolean {
  return pluginId === MARKET_PLUGIN_ID;
}

/** Only plugins with a mutable installed registry entry (`source === "installed"`) support runtime toggle/rollback/uninstall. */
export function isPluginMutable(plugin: Pick<PluginInventoryItem, "source"> | undefined): boolean {
  return plugin?.source === "installed";
}

export function isShippedBundledPlugin(plugin: Pick<PluginInventoryItem, "source"> | undefined): boolean {
  return plugin?.source === "bundled" || plugin?.source === "available";
}

export function isPluginErrorState(plugin: Pick<PluginInventoryItem, "state" | "error">): boolean {
  return Boolean(
    plugin.error ||
      plugin.state === "error" ||
      plugin.state === "load-error" ||
      plugin.state === "disabled-revoked",
  );
}

export function signatureStatusLabel(status: PluginInventoryItem["signatureStatus"], en: boolean): string {
  switch (status) {
    case "verified":
      return en ? "Signature verified" : "签名已校验";
    case "bundled":
      return en ? "App-bundled" : "随应用提供签名";
    case "untrusted-key":
      return en ? "Untrusted publisher key" : "发布者公钥未信任";
    case "invalid":
      return en ? "Invalid signature" : "签名校验失败";
    default:
      return en ? "Unrecorded" : "未记录签名";
  }
}

export function pluginSourceLabel(source: PluginInventoryItem["source"], en: boolean): string {
  switch (source) {
    case "available":
      return en ? "Shipped with app (install on demand)" : "内置（按需安装）";
    case "bundled":
      return en ? "Bundled with app (read-only)" : "随应用提供（随应用加载）";
    default:
      return en ? "Installed locally" : "本机已装发行版";
  }
}

export function pluginPublisherLabel(publisher: PluginInventoryItem["publisher"], en: boolean): string {
  switch (publisher) {
    case "official":
      return en ? "Official" : "官方发布";
    case "trusted":
      return en ? "Trusted publisher" : "已信任第三方";
    default:
      return en ? "Untrusted publisher" : "未信任发布者";
  }
}

export function pluginStatusBadge(
  plugin: Pick<PluginInventoryItem, "source" | "state" | "enabled" | "error">,
  en: boolean,
  hasUpdate = false,
): { tone: "ok" | "waiting" | "error" | "info" | "idle"; label: string } {
  if (plugin.source === "available") {
    return { tone: "info", label: en ? "Bundled · Ready" : "内置 · 待安装" };
  }
  if (plugin.state === "disabled-revoked") {
    return { tone: "error", label: en ? "Revoked" : "已吊销" };
  }
  if (isPluginErrorState(plugin)) {
    return { tone: "error", label: en ? "Load error" : "加载异常" };
  }
  if (!plugin.enabled || plugin.state === "disabled") {
    return { tone: "idle", label: en ? "Disabled" : "已停用" };
  }
  if (hasUpdate) {
    return { tone: "waiting", label: en ? "Update available" : "可更新" };
  }
  return { tone: "ok", label: en ? "Enabled" : "已启用" };
}

export function classifyInventoryPlugin(
  plugin: Pick<PluginInventoryItem, "id" | "kind" | "capabilities">,
): "system_plugin" | "channel" | "harness_adapter" {
  if (
    plugin.kind === "harness-adapter" ||
    plugin.capabilities?.includes("harness.adapter") ||
    plugin.id.startsWith("vortex.adapter.")
  ) {
    return "harness_adapter";
  }
  if (
    plugin.id.startsWith("hikoo.channel-") ||
    plugin.capabilities?.includes("channel.provider")
  ) {
    return "channel";
  }
  return "system_plugin";
}

type CatalogItemCommunityMeta = {
  community?: {
    native_plugin_id?: string;
  };
};

export function resolveOnlineNativePluginId(
  item: Pick<MarketCatalogItem, "id" | "type"> & CatalogItemCommunityMeta,
): string | undefined {
  if (item.type !== "channel" && item.type !== "harness_adapter") return undefined;
  const declared = item.community?.native_plugin_id;
  if (typeof declared === "string" && declared.trim()) return declared.trim();
  const slash = item.id.indexOf("/");
  const slug = slash >= 0 ? item.id.slice(slash + 1) : item.id;
  if (!slug) return undefined;
  return item.type === "channel" ? `hikoo.channel-${slug}` : `vortex.adapter.${slug}`;
}

export interface DiscoverCatalogRow extends Omit<MarketCatalogItem, "type"> {
  type: MarketUnifiedType;
  unified_group: MarketMajorGroupId;
  originKind: "online" | "runtime";
  isShippedBundled: boolean;
  nativePluginId?: string;
  runtimePlugin?: PluginInventoryItem;
  local_copy_ids?: string[];
}

export interface MergedDiscoverCatalog {
  items: DiscoverCatalogRow[];
  releases: MarketCatalogView["releases"];
  rollbacks: MarketCatalogView["rollbacks"];
  taxonomy: MarketCatalogView["taxonomy"];
  catalog_revision: number;
}

export function runtimeRowId(pluginId: string): string {
  return `runtime:${pluginId}`;
}

export function discoverCardBadge(
  item: Pick<DiscoverCatalogRow, "originKind" | "isShippedBundled" | "source" | "runtimePlugin">,
  en: boolean,
): string | undefined {
  const isAvailableBundled = item.runtimePlugin?.source === "available";
  if (item.originKind === "runtime") {
    // Status pill already displays "内置 · 待安装" / "Bundled · Ready" — avoid repeating a second "随应用提供" pill.
    if (isAvailableBundled) return undefined;
    if (item.isShippedBundled) return en ? "Bundled" : "随应用提供";
    if (item.runtimePlugin?.publisher === "official") return en ? "Official" : "官方";
    return en ? "Installed locally" : "本机已装";
  }
  if (isAvailableBundled) {
    return item.source === "official" ? (en ? "Official" : "官方") : (en ? "Community" : "社区");
  }
  if (item.isShippedBundled && item.source === "official") {
    return en ? "Official · Bundled" : "官方 · 内置";
  }
  return item.source === "official" ? (en ? "Official" : "官方") : (en ? "Community" : "社区");
}

export function mergeDiscoverCatalog(
  catalog?: MarketCatalogView,
  inventory?: PluginInventory,
  adoptedCopies?: readonly MarketAdoptedCopy[],
): MergedDiscoverCatalog | undefined {
  if (!catalog && !inventory) return undefined;
  const inventoryById = new Map<string, PluginInventoryItem>();
  for (const plugin of inventory?.plugins ?? []) {
    inventoryById.set(plugin.id, plugin);
  }
  const copiesByMarketId = new Map<string, string[]>();
  for (const copy of adoptedCopies ?? []) {
    const list = copiesByMarketId.get(copy.base.id) ?? [];
    if (!list.includes(copy.localId)) list.push(copy.localId);
    copiesByMarketId.set(copy.base.id, list);
  }
  const claimedPluginIds = new Set<string>();
  const rows: DiscoverCatalogRow[] = [];

  for (const item of catalog?.items ?? []) {
    const nativeId = resolveOnlineNativePluginId(item as MarketCatalogItem & CatalogItemCommunityMeta);
    const matchedPlugin = nativeId ? inventoryById.get(nativeId) : undefined;
    if (matchedPlugin && nativeId) {
      claimedPluginIds.add(nativeId);
    }

    let localStatus = item.local_status;
    if (matchedPlugin) {
      if (matchedPlugin.source === "available") {
        localStatus = undefined;
      } else {
        const hasNewerOnline =
          matchedPlugin.activeVersion && compareVersion(item.version, matchedPlugin.activeVersion) > 0;
        localStatus = hasNewerOnline ? "updatable" : "installed";
      }
    }
    const localCopyIds = copiesByMarketId.get(item.id);

    rows.push({
      ...item,
      type: item.type,
      unified_group: fineTypeToGroup(item.type),
      local_status: localStatus,
      originKind: "online",
      isShippedBundled: isShippedBundledPlugin(matchedPlugin),
      ...(nativeId ? { nativePluginId: nativeId } : {}),
      ...(matchedPlugin ? { runtimePlugin: matchedPlugin } : {}),
      ...(localCopyIds?.length ? { local_copy_ids: localCopyIds } : {}),
    });
  }

  const standaloneRuntime = (inventory?.plugins ?? [])
    .filter((plugin) => !claimedPluginIds.has(plugin.id))
    .map((plugin): DiscoverCatalogRow => {
      const fineType = classifyInventoryPlugin(plugin);
      const version = plugin.activeVersion ?? plugin.versions[0]?.version ?? "0.0.0";
      return {
        id: runtimeRowId(plugin.id),
        version,
        commit_sha: "",
        content_sha256: plugin.activeSha256 ?? "",
        dependency_lock: [],
        type: fineType,
        market_group: "extensions",
        unified_group: "extensions",
        name: plugin.name,
        summary: plugin.description ?? "",
        source: plugin.publisher === "official" ? "official" : "community",
        owner_github: plugin.publisher === "official" ? "official" : undefined,
        local_status: plugin.source === "available" ? undefined : "installed",
        originKind: "runtime",
        isShippedBundled: isShippedBundledPlugin(plugin),
        nativePluginId: plugin.id,
        runtimePlugin: plugin,
      };
    })
    .sort((a, b) => {
      const typeDelta = MARKET_FINE_TYPE_ORDER.indexOf(a.type) - MARKET_FINE_TYPE_ORDER.indexOf(b.type);
      if (typeDelta !== 0) return typeDelta;
      const availA = a.runtimePlugin?.source === "available" ? 0 : 1;
      const availB = b.runtimePlugin?.source === "available" ? 0 : 1;
      if (availA !== availB) return availA - availB;
      return a.name.localeCompare(b.name);
    });

  rows.push(...standaloneRuntime);

  return {
    items: rows,
    releases: catalog?.releases ?? [],
    rollbacks: catalog?.rollbacks ?? [],
    taxonomy: catalog?.taxonomy ?? {},
    catalog_revision: catalog?.catalog_revision ?? 0,
  };
}

export type InstalledStatusFilter = "all" | "running" | "disabled" | "updatable" | "error";

export interface InstalledEntry {
  key: string;
  entryKind: "plugin" | "adopted";
  type: MarketUnifiedType;
  group: MarketMajorGroupId;
  id: string;
  name: string;
  version: string;
  updateVersion?: string;
  plugin?: PluginInventoryItem;
  tool?: ShellToolEntry;
  copy?: MarketAdoptedCopy;
  marketItem?: MarketCatalogItem;
  marketPin?: MarketPin;
  hasUpdate: boolean;
  hasError: boolean;
  isDisabled: boolean;
  protectedCore: boolean;
}

export function matchesInstalledStatusFilter(
  entry: Pick<InstalledEntry, "hasUpdate" | "hasError" | "isDisabled">,
  filter: InstalledStatusFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "updatable":
      return entry.hasUpdate;
    case "error":
      return entry.hasError;
    case "disabled":
      return !entry.hasError && entry.isDisabled;
    case "running":
      return !entry.hasError && !entry.isDisabled;
  }
}

export function buildInstalledEntries(
  inventory: PluginInventory | undefined,
  copies: readonly MarketAdoptedCopy[],
  catalogItems: readonly MarketCatalogItem[] | undefined,
  tools: readonly ShellToolEntry[] | undefined,
): InstalledEntry[] {
  const onlineByNativeId = new Map<string, MarketCatalogItem>();
  for (const item of catalogItems ?? []) {
    const nativeId = resolveOnlineNativePluginId(item as MarketCatalogItem & CatalogItemCommunityMeta);
    if (nativeId) onlineByNativeId.set(nativeId, item);
  }
  const toolById = new Map((tools ?? []).map((tool) => [tool.id, tool]));

  const pluginEntries: InstalledEntry[] = (inventory?.plugins ?? [])
    .filter((plugin) => plugin.source !== "available")
    .map((plugin) => {
      const fineType = classifyInventoryPlugin(plugin);
      const online = onlineByNativeId.get(plugin.id);
      const activeVersion =
        plugin.activeVersion ?? plugin.versions.find((v) => v.active)?.version ?? plugin.versions[0]?.version ?? "0.0.0";
      const hasUpdate = Boolean(
        online && plugin.activeVersion && compareVersion(online.version, plugin.activeVersion) > 0,
      );
      const hasError = isPluginErrorState(plugin);
      const isDisabled = !plugin.enabled || plugin.state === "disabled";

      return {
        key: `plugin:${plugin.id}`,
        entryKind: "plugin",
        type: fineType,
        group: "extensions",
        id: plugin.id,
        name: plugin.name,
        version: activeVersion,
        ...(hasUpdate && online ? { updateVersion: online.version } : {}),
        plugin,
        tool: toolById.get(plugin.id),
        marketItem: online,
        ...(online ? { marketPin: { id: online.id, version: online.version, commit: online.commit_sha } } : {}),
        hasUpdate,
        hasError,
        isDisabled,
        protectedCore: isProtectedMarketPlugin(plugin.id),
      };
    });

  const adoptedEntries: InstalledEntry[] = copies.map((copy) => {
    const isPreset = copy.type === "provider_preset";
    const hasUpdate = Boolean(!isPreset && copy.update);
    return {
      key: `adopted:${copy.type}/${copy.localId}`,
      entryKind: "adopted",
      type: copy.type,
      group: fineTypeToGroup(copy.type),
      id: copy.localId,
      name: copy.name ?? copy.base.id,
      version: copy.base.version,
      ...(hasUpdate && copy.update ? { updateVersion: copy.update.version } : {}),
      copy,
      marketPin: (!isPreset && copy.update) || copy.base,
      hasUpdate,
      hasError: false,
      isDisabled: false,
      protectedCore: false,
    };
  });

  return [...pluginEntries, ...adoptedEntries].sort((a, b) => {
    const typeDelta = MARKET_FINE_TYPE_ORDER.indexOf(a.type) - MARKET_FINE_TYPE_ORDER.indexOf(b.type);
    if (typeDelta !== 0) return typeDelta;
    if (a.hasError !== b.hasError) return a.hasError ? -1 : 1;
    if (a.hasUpdate !== b.hasUpdate) return a.hasUpdate ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export type InstalledFocusMatch =
  | { kind: "exact"; entry: InstalledEntry }
  | { kind: "ambiguous"; matches: InstalledEntry[] }
  | { kind: "none" };

export function resolveInstalledFocusMatch(
  entries: readonly InstalledEntry[],
  itemId: string | undefined,
): InstalledFocusMatch {
  const needle = itemId?.trim();
  if (!needle) return { kind: "none" };

  const byKey = entries.find((entry) => entry.key === needle);
  if (byKey) return { kind: "exact", entry: byKey };

  const byPlugin = entries.find((entry) => entry.entryKind === "plugin" && entry.id === needle);
  if (byPlugin) return { kind: "exact", entry: byPlugin };

  const bySource = entries.filter(
    (entry) => entry.copy?.base.id === needle || entry.marketItem?.id === needle,
  );
  if (bySource.length === 1) return { kind: "exact", entry: bySource[0] };
  if (bySource.length > 1) return { kind: "ambiguous", matches: bySource };

  const byLocalId = entries.filter(
    (entry) => entry.entryKind === "adopted" && entry.copy?.localId === needle,
  );
  if (byLocalId.length === 1) return { kind: "exact", entry: byLocalId[0] };
  if (byLocalId.length > 1) return { kind: "ambiguous", matches: byLocalId };

  return { kind: "none" };
}

export function findInstalledEntryByFocusId(
  entries: readonly InstalledEntry[],
  itemId: string | undefined,
): InstalledEntry | undefined {
  const result = resolveInstalledFocusMatch(entries, itemId);
  return result.kind === "exact" ? result.entry : undefined;
}

export function installedFocusKeyForTarget(kind: string, id: string): string {
  switch (kind) {
    case "plugin":
      return `plugin:${id}`;
    case "identity":
      return `adopted:identity_template/${id}`;
    case "skill":
      return `adopted:skill/${id}`;
    case "mcp":
      return `adopted:mcp/${id}`;
    case "group-template":
      return `adopted:group_template/${id}`;
    case "secretary":
      return `adopted:secretary_template/${id}`;
    case "gateway":
      return `adopted:provider_preset/${id}`;
    default:
      return id;
  }
}

export async function uninstallRuntimePlugin(
  bridge: Pick<UiBridge, "invoke">,
  pluginId: string,
  en: boolean,
): Promise<void> {
  if (isProtectedMarketPlugin(pluginId)) {
    throw new Error(
      en
        ? "Plugins & Market is a core center component and cannot be uninstalled."
        : "「插件与市场」中心为核心组件，不可停用或卸载。",
    );
  }
  await bridge.invoke("throne.plugins.uninstall", { id: pluginId });
  await bridge.invoke("market.adopted.forgetPlugin", { pluginId }).catch(() => undefined);
}

export async function uninstallAdoptedResource(
  bridge: Pick<UiBridge, "invoke">,
  type: MarketAdoptedType,
  localId: string,
  options?: { removeBrowsers?: boolean; confirmedChannels?: readonly MarketSecretaryConfirmedChannel[] },
): Promise<MarketUninstallResult> {
  const removeBrowsers = Boolean(options?.removeBrowsers);
  const confirmedChannels = options?.confirmedChannels;
  const raw = await bridge.invoke<Partial<MarketUninstallResult> | undefined>("market.uninstall", {
    type,
    localId,
    ...(type === "identity_template" ? { removeBrowsers } : {}),
    ...(type === "secretary_template" && confirmedChannels ? { confirmedChannels } : {}),
  });
  return {
    removed: true,
    type: raw?.type ?? type,
    localId: raw?.localId ?? localId,
    dataPreserved:
      typeof raw?.dataPreserved === "boolean"
        ? raw.dataPreserved
        : !(type === "identity_template" && removeBrowsers),
    ...(raw?.alreadyMissing ? { alreadyMissing: true as const } : {}),
    ...(raw?.receiptPending ? { receiptPending: true as const } : {}),
    ...(Array.isArray(raw?.unboundChannels) && raw.unboundChannels.length
      ? { unboundChannels: raw.unboundChannels }
      : {}),
  };
}
