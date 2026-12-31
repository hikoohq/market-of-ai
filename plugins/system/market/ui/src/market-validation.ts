/**
 * Pure validation & formatting helpers for market-of-ai UI.
 * Kept DOM-free so unit tests can exercise every branch directly under Node.
 */

export type TrustedPublisherValidationError =
  | "empty_id"
  | "reserved_official"
  | "reserved_community"
  | "invalid_id"
  | "empty_path"
  | "empty_pem"
  | "invalid_pem";

// Align with @hikoo-core/ai-law-contracts plugin ID rules: strictly lowercase dot-separated segments, <= 128 chars (#51).
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}(?:\.[a-z0-9][a-z0-9_-]{0,62})+$/;
const PEM_PUBLIC_KEY_RE =
  /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]{32,})\r?\n-----END PUBLIC KEY-----$/;

/** Validate TrustedPublishersDrawer inputs before IPC (#51). */
export function validateTrustedPublisherInput(
  pluginId: string,
  keyMode: "file" | "pem",
  publicKeyPath: string,
  publicKeyPem: string,
): { ok: true; pluginId: string } | { ok: false; reason: TrustedPublisherValidationError } {
  const cleanId = pluginId.trim();
  if (!cleanId) return { ok: false, reason: "empty_id" };
  if (/^(?:hikoo|vortex)(?:\.|$)/.test(cleanId)) return { ok: false, reason: "reserved_official" };
  if (/^community(?:\.|$)/.test(cleanId)) return { ok: false, reason: "reserved_community" };
  if (cleanId.length > 128 || !PLUGIN_ID_RE.test(cleanId)) return { ok: false, reason: "invalid_id" };
  if (keyMode === "file") {
    if (!publicKeyPath.trim()) return { ok: false, reason: "empty_path" };
    return { ok: true, pluginId: cleanId };
  }
  const cleanPem = publicKeyPem.trim();
  if (!cleanPem) return { ok: false, reason: "empty_pem" };
  if (!PEM_PUBLIC_KEY_RE.test(cleanPem)) return { ok: false, reason: "invalid_pem" };
  return { ok: true, pluginId: cleanId };
}

export function trustedPublisherValidationMessage(
  reason: TrustedPublisherValidationError,
  en: boolean,
): string {
  switch (reason) {
    case "empty_id":
      return en ? "Enter the plugin ID to trust." : "请填写需要信任的插件 ID。";
    case "reserved_official":
      return en
        ? "Official plugin IDs (hikoo.* / vortex.*) are verified by the built-in Hikoo release key and cannot be registered manually."
        : "hikoo.* 与 vortex.* 为官方保留插件前缀，由内置 Hikoo 官方公钥自动校验，不可手动登记。";
    case "reserved_community":
      return en
        ? "Community plugins (community.*) cannot be trusted manually for offline import. Install them from the online Discover market instead."
        : "社区插件（community.*）为平台保留前缀，不支持手动添加离线信任公钥，请直接前往在线「发现」市场安装。";
    case "invalid_id":
      return en
        ? "Enter a valid third-party plugin ID (e.g. thirdparty.acme.connector)."
        : "请输入合法的第三方插件 ID（例如 thirdparty.acme.connector）。";
    case "empty_path":
      return en ? "Choose or enter the Ed25519 .pem file path." : "请选择或填写 Ed25519 公钥文件路径。";
    case "empty_pem":
      return en ? "Paste the Ed25519 PEM public key." : "请粘贴 Ed25519 PEM 公钥内容。";
    case "invalid_pem":
      return en
        ? "Public key must be a valid PEM block starting with -----BEGIN PUBLIC KEY----- and ending with -----END PUBLIC KEY-----."
        : "公钥格式无效，必须为以 -----BEGIN PUBLIC KEY----- 开头、-----END PUBLIC KEY----- 结尾的有效 Ed25519 PEM 公钥。";
  }
}

/** Map backend `throne.plugins.trust` failures (e.g. from .pem file path mode) into clear bilingual messages (#51). */
export function formatTrustPublisherError(
  failure: unknown,
  en: boolean,
  fallback: (err: unknown) => string,
): string {
  const rec = (failure && typeof failure === "object" ? failure : null) as {
    code?: unknown;
    message?: unknown;
  } | null;
  const code = typeof rec?.code === "string" ? rec.code : "";
  const msg = typeof rec?.message === "string" ? rec.message : failure instanceof Error ? failure.message : "";

  if (code === "FORBIDDEN" && /official|hikoo|vortex/i.test(msg)) {
    return trustedPublisherValidationMessage("reserved_official", en);
  }
  if (code === "FORBIDDEN" && /community/i.test(msg)) {
    return trustedPublisherValidationMessage("reserved_community", en);
  }
  if (/PEM|Ed25519|SPKI|public key|asymmetric key|ASN1|OSSL|DECODER/i.test(msg) || /ASN1|OSSL|DECODER/i.test(code)) {
    return trustedPublisherValidationMessage("invalid_pem", en);
  }
  if (code === "CONFLICT" && /pinned|untrust/i.test(msg)) {
    return en
      ? "A different public key is already pinned for this plugin ID. Remove the existing trust entry before pinning a new key."
      : "该插件 ID 已绑定其他公钥。如需更换，请先在上方移除原有信任公钥后再重新添加。";
  }
  return fallback(failure);
}

/** Translate plugin runtime target strings (`any` -> All platforms / 全平台) (#78). */
export function formatPluginTargetLabel(target: string | undefined, en: boolean): string {
  if (!target) return "";
  if (target.trim().toLowerCase() === "any") {
    return en ? "All platforms" : "全平台";
  }
  return target;
}

/**
 * Format group template lead fact without duplicating "负责人 项目组负责" (#56).
 * Preserves named leads like "大肥鱼" -> "负责人 大肥鱼".
 */
export function formatGroupLeadFact(rawLead: string | undefined, en: boolean): string | undefined {
  const clean = rawLead?.replace(/\{identity\}/g, "").trim();
  if (!clean) return undefined;
  if (!en && /^(?:负责人|项目组负责(?:人)?)$/.test(clean)) {
    return clean;
  }
  if (en && /^(?:lead|group lead|project lead)$/i.test(clean)) {
    return clean;
  }
  return `${en ? "Lead " : "负责人 "}${clean}`;
}

export interface PublicationAutoSelectInput {
  mode: string;
  draftLocalId?: string;
  hasValidSkillSelection?: boolean;
  initialLocalId?: string;
  initialSkillDir?: string;
  canClaimPreloginDraft?: boolean;
}

/**
 * Decides whether opening a publication draft should auto-invoke `select`.
 * Skips auto-selection while an unclaimed pre-login draft is waiting so the empty
 * account slot stays claimable; reopening the same skill `localId` with an existing
 * valid snapshot and no explicit new directory also keeps saved edits intact.
 */
export function resolvePublicationAutoSelectParams(
  input: PublicationAutoSelectInput,
): { directory: string } | { localId: string } | null {
  if (input.canClaimPreloginDraft) return null;
  if (input.mode === "skill") {
    if (input.initialSkillDir) return { directory: input.initialSkillDir };
    if (!input.initialLocalId) return null;
    if (input.draftLocalId === input.initialLocalId && input.hasValidSkillSelection) {
      return null;
    }
    return { localId: input.initialLocalId };
  }
  if (input.initialLocalId && input.draftLocalId !== input.initialLocalId) {
    return { localId: input.initialLocalId };
  }
  return null;
}

/** Resolve submission license at preview time without writing synthetic defaults into empty drafts. */
export function resolvePublicationLicense(
  license: string | undefined,
  taxonomy?: { allowedLicenses?: readonly string[] },
): string {
  if (license) return license;
  const allowed = taxonomy?.allowedLicenses ?? [];
  if (allowed.includes("MIT")) return "MIT";
  return allowed[0] ?? "MIT";
}

/**
 * Compute non-license auto-defaults for an active draft.
 * Never persists a default license into an empty post-login draft (which would mark
 * the account slot non-empty and block claiming a pre-login draft).
 */
export function resolvePublicationAutoDefaultsPatch(input: {
  canClaimPreloginDraft?: boolean;
  draftLocalId?: string;
  categories: readonly string[];
  sources: ReadonlyArray<{ id: string; userTags?: readonly string[] }>;
  taxonomy?: { officialCategories?: readonly string[]; allowedLicenses?: readonly string[] };
}): { categories?: string[] } {
  if (input.canClaimPreloginDraft || !input.taxonomy || !input.draftLocalId || input.categories.length > 0) {
    return {};
  }
  const official = input.taxonomy.officialCategories ?? [];
  const matchedSource = input.sources.find((s) => s.id === input.draftLocalId);
  const matchedCats = (matchedSource?.userTags ?? []).filter((t) => official.includes(t));
  return matchedCats.length > 0 ? { categories: matchedCats } : {};
}

const ROLLBACK_BLOCK_REASONS: Readonly<Record<string, readonly [zh: string, en: string]>> = {
  "dirty-view": ["页面存在未保存草稿", "unsaved edits in an open view"],
  "modal-open": ["有打开的弹窗或抽屉", "an open dialog or drawer"],
  "active-turn": ["有进行中的对话回合", "an active conversation turn"],
  "opening-session": ["会话正在启动", "a session is starting"],
  "active-session": ["存在活跃会话", "an active session"],
  "active-terminal": ["有运行中的终端任务", "a running terminal task"],
  "in-flight-rpc": ["有进行中的插件调用", "an in-flight plugin request"],
  "gateway-busy": ["网关有在途请求或活跃租约", "active gateway requests or leases"],
  "page-turn": ["正在切换页面", "a page transition in progress"],
  switching: ["插件正在切换中", "a plugin switch in progress"],
};

/** Format BUSY rollback rejections with `details.blockedReasons` into clear bilingual guidance, or `null` otherwise. */
export function formatPluginRollbackBlockedError(failure: unknown, pluginName: string, en: boolean): string | null {
  const rec = failure && typeof failure === "object"
    ? (failure as { code?: unknown; details?: { blockedReasons?: unknown }; cause?: { code?: unknown; details?: { blockedReasons?: unknown } } })
    : null;
  const code = typeof rec?.code === "string" ? rec.code : typeof rec?.cause?.code === "string" ? rec.cause.code : "";
  const raw = rec?.details?.blockedReasons ?? rec?.cause?.details?.blockedReasons;
  if (code !== "BUSY" || !Array.isArray(raw)) return null;
  const reasons = [...new Set(raw.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim()))];
  if (reasons.length === 0) return null;
  const summary = [...new Set(reasons.map((r) => ROLLBACK_BLOCK_REASONS[r]?.[en ? 1 : 0] ?? (en ? "active plugin work" : "当前处于忙碌状态")))].join(en ? ", " : "、");
  const dirty = reasons.includes("dirty-view");
  return en
    ? `Cannot roll back “${pluginName}” yet: ${summary}. ${dirty ? "Save or discard unsaved changes (including any standalone window) and try again." : "Finish or close the active work and try again."}`
    : `暂无法回滚「${pluginName}」：${summary}。${dirty ? "请先保存或放弃相关页面（含独立窗口）中的未保存草稿后再重试。" : "请待当前活动或弹窗结束后再重试。"}`;
}

/** Format FAILED_PRECONDITION disable rejections (`details.reason === "dirty-view"`) into clear bilingual guidance, or `null` otherwise. */
export function formatPluginDisableBlockedError(failure: unknown, pluginName: string, en: boolean): string | null {
  const rec = failure && typeof failure === "object"
    ? (failure as {
        code?: unknown;
        details?: { reason?: unknown };
        data?: { code?: unknown; details?: { reason?: unknown } };
        cause?: { code?: unknown; details?: { reason?: unknown }; data?: { code?: unknown; details?: { reason?: unknown } } };
      })
    : null;
  const code =
    typeof rec?.code === "string"
      ? rec.code
      : typeof rec?.data?.code === "string"
        ? rec.data.code
        : typeof rec?.cause?.code === "string"
          ? rec.cause.code
          : typeof rec?.cause?.data?.code === "string"
            ? rec.cause.data.code
            : "";
  const rawReason =
    rec?.details?.reason ??
    rec?.data?.details?.reason ??
    rec?.cause?.details?.reason ??
    rec?.cause?.data?.details?.reason;
  const reason = typeof rawReason === "string" ? rawReason.trim() : "";
  if (code !== "FAILED_PRECONDITION" || reason !== "dirty-view") return null;
  return en
    ? `Cannot disable “${pluginName}” yet: there are unsaved edits (including any standalone window). Save or discard your draft and try again.`
    : `暂无法停用「${pluginName}」：该插件有未保存编辑（含独立窗口），请先保存或放弃草稿后重试。`;
}
