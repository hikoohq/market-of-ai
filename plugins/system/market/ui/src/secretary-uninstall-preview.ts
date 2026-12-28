export interface MarketSecretaryConfirmedChannel {
  readonly pluginId: string;
  readonly accountId: string;
  readonly reassignedToSecretaryId: string | null;
  readonly chatBindingsOnly?: true;
}

export interface MarketSecretaryAffectedChannel extends MarketSecretaryConfirmedChannel {
  readonly label?: string;
}

export interface MarketSecretaryDeletePreview {
  readonly secretaryName?: string;
  readonly affectedChannels: readonly MarketSecretaryAffectedChannel[];
  readonly takeoverSecretary: { readonly id: string; readonly name: string } | null;
}

export type MarketSecretaryIdentityMatch = "primary" | "fallback" | "both";

export interface MarketSecretaryIdentityRef {
  readonly id: string;
  readonly name: string;
  readonly match: MarketSecretaryIdentityMatch;
}

export interface MarketSecretaryIdentityInUseDetails {
  readonly identityId: string;
  readonly secretaries: readonly MarketSecretaryIdentityRef[];
}

export interface MarketGroupIdentitySeatRef {
  readonly workspaceId: string;
  readonly groupName: string;
  readonly memberId: string;
  readonly memberName: string;
  readonly match: MarketSecretaryIdentityMatch;
}

export interface MarketGroupIdentityInUseDetails {
  readonly identityId: string;
  readonly seats: readonly MarketGroupIdentitySeatRef[];
}

export interface MarketToolInUseUser {
  readonly ref: string;
  readonly label: string;
  readonly name: string;
}

export interface MarketToolInUseCombination {
  readonly id: string;
  readonly name: string;
}

export interface MarketToolInUseDetails {
  readonly kind: "skill" | "mcp";
  readonly id: string;
  readonly users: readonly MarketToolInUseUser[];
  readonly combinations: readonly MarketToolInUseCombination[];
  readonly complete?: boolean;
}

export interface MarketSecretaryUninstallPreviewCopy {
  readonly hasAffected: boolean;
  readonly hasReassigned: boolean;
  readonly confirmLabel: string;
  readonly summaryText: string;
  readonly accountLines: readonly string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readErrorDetails(error: unknown): Record<string, unknown> | null {
  const err = asRecord(error);
  if (!err) return null;
  const direct = asRecord(err.details);
  if (direct) return direct;
  const cause = asRecord(err.cause);
  return cause ? asRecord(cause.details) : null;
}

function parseAffectedChannel(raw: unknown): MarketSecretaryAffectedChannel | null {
  const item = asRecord(raw);
  if (!item) return null;
  const pluginId = typeof item.pluginId === "string" ? item.pluginId.trim() : "";
  const accountId = typeof item.accountId === "string" ? item.accountId.trim() : "";
  if (!pluginId || !accountId) return null;
  const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : undefined;
  const reassignedRaw = item.reassignedToSecretaryId;
  const reassignedToSecretaryId =
    typeof reassignedRaw === "string" && reassignedRaw.trim() ? reassignedRaw.trim() : null;
  return {
    pluginId,
    accountId,
    ...(label ? { label } : {}),
    reassignedToSecretaryId,
    ...(item.chatBindingsOnly === true ? { chatBindingsOnly: true as const } : {}),
  };
}

export function parseSecretaryDeletePreview(raw: unknown): MarketSecretaryDeletePreview | null {
  const rec = asRecord(raw);
  if (!rec || !Array.isArray(rec.affectedChannels)) return null;
  const affectedChannels = rec.affectedChannels
    .map(parseAffectedChannel)
    .filter((entry): entry is MarketSecretaryAffectedChannel => entry !== null);
  const takeoverRaw = asRecord(rec.takeoverSecretary);
  const takeoverId = typeof takeoverRaw?.id === "string" ? takeoverRaw.id.trim() : "";
  const takeoverName = typeof takeoverRaw?.name === "string" ? takeoverRaw.name.trim() : "";
  const takeoverSecretary = takeoverId ? { id: takeoverId, name: takeoverName || takeoverId } : null;
  const secretaryName = typeof rec.secretaryName === "string" && rec.secretaryName.trim() ? rec.secretaryName.trim() : undefined;
  return { ...(secretaryName ? { secretaryName } : {}), affectedChannels, takeoverSecretary };
}

export function parseSecretaryChannelConfirmationDetails(error: unknown): MarketSecretaryDeletePreview | null {
  const details = readErrorDetails(error);
  if (details?.code !== "SECRETARY_CHANNEL_CONFIRMATION_REQUIRED") return null;
  return parseSecretaryDeletePreview(details);
}

export function parseSecretaryIdentityInUseDetails(error: unknown): MarketSecretaryIdentityInUseDetails | null {
  const details = readErrorDetails(error);
  if (details?.code !== "SECRETARY_IDENTITY_IN_USE" || !Array.isArray(details.secretaries)) return null;
  const identityId = typeof details.identityId === "string" ? details.identityId.trim() : "";
  const secretaries: MarketSecretaryIdentityRef[] = [];
  for (const raw of details.secretaries) {
    const item = asRecord(raw);
    if (!item) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
    const match: MarketSecretaryIdentityMatch =
      item.match === "primary" || item.match === "fallback" || item.match === "both"
        ? item.match
        : "primary";
    secretaries.push({ id, name, match });
  }
  if (secretaries.length === 0) return null;
  return { identityId, secretaries };
}

export function formatSecretaryIdentityMatchLabel(match: MarketSecretaryIdentityMatch, en: boolean): string {
  if (match === "both") return en ? "Primary & fallback" : "主身份与替补";
  if (match === "fallback") return en ? "Fallback" : "替补身份";
  return en ? "Primary" : "主身份";
}

export function parseGroupIdentityInUseDetails(error: unknown): MarketGroupIdentityInUseDetails | null {
  const details = readErrorDetails(error);
  if (details?.code !== "GROUP_IDENTITY_IN_USE" || !Array.isArray(details.seats)) return null;
  const identityId = typeof details.identityId === "string" ? details.identityId.trim() : "";
  const seats: MarketGroupIdentitySeatRef[] = [];
  for (const raw of details.seats) {
    const item = asRecord(raw);
    if (!item) continue;
    const workspaceId = typeof item.workspaceId === "string" ? item.workspaceId.trim() : "";
    const memberId = typeof item.memberId === "string" ? item.memberId.trim() : "";
    const groupName = typeof item.groupName === "string" && item.groupName.trim() ? item.groupName.trim() : workspaceId;
    const memberName = typeof item.memberName === "string" && item.memberName.trim() ? item.memberName.trim() : memberId;
    if (!groupName && !memberName) continue;
    const match: MarketSecretaryIdentityMatch =
      item.match === "primary" || item.match === "fallback" || item.match === "both"
        ? item.match
        : "primary";
    seats.push({ workspaceId, groupName, memberId, memberName, match });
  }
  if (seats.length === 0) return null;
  return { identityId, seats };
}

export function parseToolInUseDetails(error: unknown): MarketToolInUseDetails | null {
  const details = readErrorDetails(error);
  if (details?.code !== "TOOL_IN_USE") return null;
  const kind = details.kind === "mcp" ? "mcp" : details.kind === "skill" ? "skill" : null;
  if (!kind) return null;
  const id = typeof details.id === "string" ? details.id.trim() : "";
  const users: MarketToolInUseUser[] = [];
  if (Array.isArray(details.users)) {
    for (const raw of details.users) {
      const item = asRecord(raw);
      if (!item) continue;
      const ref = typeof item.ref === "string" ? item.ref.trim() : "";
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : ref;
      const label = typeof item.label === "string" ? item.label.trim() : "";
      if (!name) continue;
      users.push({ ref, label, name });
    }
  }
  const combinations: MarketToolInUseCombination[] = [];
  if (Array.isArray(details.combinations)) {
    for (const raw of details.combinations) {
      const item = asRecord(raw);
      if (!item) continue;
      const cid = typeof item.id === "string" ? item.id.trim() : "";
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : cid;
      if (!cid && !name) continue;
      combinations.push({ id: cid || name, name: name || cid });
    }
  }
  if (users.length === 0 && combinations.length === 0) return null;
  return {
    kind,
    id,
    users,
    combinations,
    ...(typeof details.complete === "boolean" ? { complete: details.complete } : {}),
  };
}

export function formatToolConsumerKindLabel(ref: string, fallback: string, en: boolean): string {
  if (ref.startsWith("identity:")) return en ? "Identity" : "身份";
  if (ref.startsWith("secretary:")) return en ? "Secretary" : "秘书";
  if (ref.startsWith("member:")) return en ? "Group seat" : "项目组席位";
  if (ref.startsWith("template:")) return en ? "Group template" : "项目组模板";
  if (!en && fallback) return fallback;
  return en ? "Consumer" : "使用方";
}

export function buildToolConsumerNavigatePayload(ref: string): Record<string, unknown> | null {
  if (ref.startsWith("identity:")) {
    const id = ref.slice("identity:".length).trim();
    return id ? { pageId: "plugin-hikoo-path-of-ai", tab: "identities", itemId: id } : null;
  }
  if (ref.startsWith("secretary:")) {
    const id = ref.slice("secretary:".length).trim();
    return id ? { pageId: "written-secretary", section: "secretary", secretaryId: id, tab: "mine" } : null;
  }
  if (ref.startsWith("member:")) {
    const rest = ref.slice("member:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0) return null;
    const workspaceId = rest.slice(0, sep).trim();
    const memberId = rest.slice(sep + 1).trim();
    if (!workspaceId || !memberId) return null;
    return { pageId: "written-groups", section: "groups", workspaceId, tab: "members", memberId };
  }
  if (ref.startsWith("template:")) {
    const id = ref.slice("template:".length).trim();
    return id ? { pageId: "written-templates", section: "templates", tab: "mine", itemId: id } : null;
  }
  return null;
}

function channelDisplayName(channel: MarketSecretaryAffectedChannel): string {
  const shortPlugin = channel.pluginId.replace(/^hikoo\.channel-/, "");
  if (channel.label && channel.label !== channel.accountId) {
    return `${channel.label} (${shortPlugin})`;
  }
  return `${channel.accountId} (${shortPlugin})`;
}

export function describeSecretaryUninstallPreview(
  preview: MarketSecretaryDeletePreview,
  fallbackName: string,
  en: boolean,
): MarketSecretaryUninstallPreviewCopy {
  const displayName = preview.secretaryName?.trim() || fallbackName;
  const channels = preview.affectedChannels;
  if (channels.length === 0) {
    return {
      hasAffected: false,
      hasReassigned: false,
      confirmLabel: en ? "Confirm uninstall" : "确认卸载",
      summaryText: en
        ? `Uninstall secretary “${displayName}”? It has no linked external channel bindings and will be archived; your other data in ~/.hikoo stays untouched.`
        : `确定卸载秘书「${displayName}」？该秘书当前未关联外部渠道，卸载后将被归档并移出活跃列表，~/.hikoo 中其余用户数据不受影响。`,
      accountLines: [],
    };
  }

  const hasReassigned = channels.some((ch) => !ch.chatBindingsOnly && Boolean(ch.reassignedToSecretaryId));
  const hasUnbind = channels.some((ch) => !ch.chatBindingsOnly && !ch.reassignedToSecretaryId);
  const takeoverLabel = preview.takeoverSecretary?.name?.trim() || preview.takeoverSecretary?.id?.trim() || "";
  const accountLines = channels.map((ch) => {
    const title = channelDisplayName(ch);
    if (ch.chatBindingsOnly) {
      return en
        ? `${title} → Clear chat bindings only (account ownership unchanged)`
        : `${title} → 仅清理会话级绑定（账号归属不变）`;
    }
    if (ch.reassignedToSecretaryId) {
      const targetName =
        preview.takeoverSecretary?.id === ch.reassignedToSecretaryId && takeoverLabel
          ? takeoverLabel
          : ch.reassignedToSecretaryId;
      return en
        ? `${title} → Transfer to secretary “${targetName}”`
        : `${title} → 转交给秘书「${targetName}」接管`;
    }
    return en
      ? `${title} → Unbind (becomes unbound; credentials preserved)`
      : `${title} → 解除绑定并转为未绑定状态（保留凭据）`;
  });

  const summaryText = en
    ? `Secretary “${displayName}” affects ${channels.length} external channel account(s) (accounts and credentials remain preserved). Review each account’s destination below before confirming, or adjust bindings first.`
    : `秘书「${displayName}」涉及 ${channels.length} 个外部渠道账号（账号与凭据均保留）。请核对下方逐账号去向后确认，或先前往处理绑定。`;

  const confirmLabel = hasReassigned
    ? (en ? "Confirm transfer & uninstall" : "确认转交并卸载")
    : hasUnbind
      ? (en ? "Confirm unbind & uninstall" : "确认解绑并卸载")
      : (en ? "Confirm clear & uninstall" : "确认清理并卸载");

  return {
    hasAffected: true,
    hasReassigned,
    confirmLabel,
    summaryText,
    accountLines,
  };
}
