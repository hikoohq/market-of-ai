export interface MarketSecretaryConfirmedChannel {
  readonly pluginId: string;
  readonly accountId: string;
  readonly reassignedToSecretaryId: string | null;
}

export interface MarketSecretaryAffectedChannel extends MarketSecretaryConfirmedChannel {
  readonly label?: string;
}

export interface MarketSecretaryDeletePreview {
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

export function isNotFoundMarketError(error: unknown): boolean {
  const err = asRecord(error);
  const details = readErrorDetails(error);
  const code = typeof err?.code === "string" ? err.code : undefined;
  const detailCode = typeof details?.code === "string" ? details.code : undefined;
  return code === "NOT_FOUND" || detailCode === "SECRETARY_NOT_FOUND" || detailCode === "NOT_FOUND";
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
  return { affectedChannels, takeoverSecretary };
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

export function normalizeConfirmedChannels(
  channels: readonly MarketSecretaryConfirmedChannel[],
): MarketSecretaryConfirmedChannel[] {
  return channels.map((ch) => ({
    pluginId: ch.pluginId,
    accountId: ch.accountId,
    reassignedToSecretaryId: ch.reassignedToSecretaryId ?? null,
  }));
}

export function formatSecretaryIdentityMatchLabel(match: MarketSecretaryIdentityMatch, en: boolean): string {
  if (match === "both") return en ? "Primary & fallback" : "主身份与替补";
  if (match === "fallback") return en ? "Fallback" : "替补身份";
  return en ? "Primary" : "主身份";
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
  displayName: string,
  en: boolean,
): MarketSecretaryUninstallPreviewCopy {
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

  const reassigned = channels.filter((ch) => ch.reassignedToSecretaryId !== null);
  const unbound = channels.filter((ch) => ch.reassignedToSecretaryId === null);
  const takeoverLabel = preview.takeoverSecretary?.name?.trim() || preview.takeoverSecretary?.id?.trim() || "";
  const accountLines = channels.map((ch) => {
    const title = channelDisplayName(ch);
    if (ch.reassignedToSecretaryId) {
      const targetName =
        preview.takeoverSecretary?.id === ch.reassignedToSecretaryId && takeoverLabel
          ? takeoverLabel
          : ch.reassignedToSecretaryId;
      return en
        ? `${title} → Transfer to secretary “${targetName}”`
        : `${title} → 转交给秘书「${targetName}」接管`;
    }
    if (preview.takeoverSecretary) {
      return en
        ? `${title} → Clear chat bindings only (account stays with its owner)`
        : `${title} → 仅清理会话级绑定（账号归属不变）`;
    }
    return en
      ? `${title} → Unbind (becomes unbound; credentials preserved)`
      : `${title} → 解除绑定并转为未绑定状态（保留凭据）`;
  });

  let summaryText: string;
  if (reassigned.length > 0 && unbound.length > 0) {
    const targetName = takeoverLabel || reassigned[0].reassignedToSecretaryId!;
    summaryText = en
      ? `Secretary “${displayName}” is linked to ${channels.length} external channel account(s): ${reassigned.length} will transfer to “${targetName}” and ${unbound.length} will have chat bindings cleared. Account credentials remain preserved. Confirm the destination below or adjust bindings first.`
      : `秘书「${displayName}」当前关联 ${channels.length} 个外部渠道账号：其中 ${reassigned.length} 个将转交由「${targetName}」接管，${unbound.length} 个仅清理会话绑定（渠道账号与凭据均保留）。请核对下方去向后确认，或先前往处理绑定。`;
  } else if (reassigned.length > 0) {
    const targetName = takeoverLabel || reassigned[0].reassignedToSecretaryId!;
    summaryText = en
      ? `Secretary “${displayName}” is linked to ${reassigned.length} external channel account(s). Uninstalling will transfer them to secretary “${targetName}” (credentials preserved). Confirm this transfer or unbind them first.`
      : `秘书「${displayName}」当前关联 ${reassigned.length} 个外部渠道账号。卸载后将自动转交由秘书「${targetName}」接管（渠道账号与凭据均保留）。请确认转交对象，或先前往解绑。`;
  } else if (preview.takeoverSecretary) {
    summaryText = en
      ? `Secretary “${displayName}” has ${unbound.length} external channel chat binding(s). Uninstalling will clear those bindings without changing account ownership or credentials.`
      : `秘书「${displayName}」在 ${unbound.length} 个外部渠道账号上存在会话级绑定。卸载后将自动清理这些绑定，不影响原账号归属与凭据。`;
  } else {
    summaryText = en
      ? `Secretary “${displayName}” is linked to ${unbound.length} external channel account(s). Because no other secretary remains, they will become unbound (credentials preserved).`
      : `秘书「${displayName}」当前关联 ${unbound.length} 个外部渠道账号。由于卸载后已无剩余秘书，这些账号将解除绑定并转为未绑定状态（渠道账号与凭据均保留）。`;
  }

  return {
    hasAffected: true,
    hasReassigned: reassigned.length > 0,
    confirmLabel:
      reassigned.length > 0
        ? (en ? "Confirm transfer & uninstall" : "确认转交并卸载")
        : (en ? "Confirm unbind & uninstall" : "确认解绑并卸载"),
    summaryText,
    accountLines,
  };
}
