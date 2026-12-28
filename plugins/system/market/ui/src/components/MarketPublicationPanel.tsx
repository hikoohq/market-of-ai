import { useCallback, useEffect, useRef, useState } from "react";
import {
  normalizeScenarioRef,
  PLATFORM_ACCOUNT_CHANGED_EVENT,
  PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT,
  type ScenarioRef,
  type UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { Button, Notice, PaperSegmented, usePaperToast, useUiBridge, useUiEvent, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { IdentityPublicationDraft, IdentityPublicationForm as IdentityForm, IdentityPublicationSource, IdentityRevisionDraft } from "../../../src/market-identity-publication.js";
import type { PublicationAccount, PublicationDraft, PublicationDraftView, PublicationReview, PublicationTaxonomy } from "../../../src/market-publication.js";
import { publicationResultLink } from "../../../src/market-publication-links.js";
import type { PublicationDownloadBinding, PublicationDownloadReceipt } from "../../../src/market-publication-download.js";
import type { PublicationDiskOutcome } from "../../../src/market-publication-worker.js";
import type { AuthorRevisionDraft } from "../../../src/market-author-revision.js";
import type { FieldContributionDraft } from "../../../src/market-field-contribution.js";
import type { McpPublicationDraft, McpPublicationForm as McpForm, McpPublicationInspection } from "../../../src/market-mcp-publication.js";
import type { SkillPublicationDraft, SkillPublicationForm as SkillForm } from "../../../src/market-skill-publication.js";
import type { SkillContributionDraft } from "../../../src/market-skill-contribution.js";
import type { TelegramPublicationDraft } from "../../../src/market-telegram-publication.js";
import type { TemplatePublicationDraft, TemplatePublicationForm as TemplateForm } from "../../../src/market-template-publication.js";
import { templateLabels } from "@hikoo-plugins/system-shared/browser";
import type { MarketAdoptedCopy, MarketCatalogItem, MarketPin } from "@hikoo-plugins/system-shared/browser";
import { PURPOSE_LABEL, templatePurpose, type PurposeTemplateType } from "@hikoo-plugins/system-shared/browser";
import { errorText } from "../identity-model.js";
import { resolvePublicationAutoSelectParams } from "../market-validation.js";
import { MarketFieldLifecycle, type FieldAction } from "./MarketFieldLifecycle.js";
import { MarketSkillLifecycle } from "./MarketSkillLifecycle.js";
import { McpPublicationForm } from "./MarketMcpPublicationForm.js";
import { IdentityPublicationForm, SelectField, SkillContributionForm, SkillPublicationForm, TextField } from "./MarketPublicationForms.js";
import { TemplatePublicationForm } from "./MarketTemplatePublicationForm.js";

type Draft = PublicationDraftView<PublicationDraft | SkillPublicationDraft | IdentityPublicationDraft | McpPublicationDraft | TemplatePublicationDraft |
  IdentityRevisionDraft | AuthorRevisionDraft | FieldContributionDraft | SkillContributionDraft | TelegramPublicationDraft>;
type Problem = { path: string; message: string };
type HostRollback = Pick<PublicationDiskOutcome, "reason" | "verifiedZero"> & { retained: string[]; directory?: undefined };

export function publicationDiskIssues(outcome: PublicationDiskOutcome | HostRollback | undefined, en = false): Problem[] {
  if (!outcome || !Array.isArray(outcome.retained)) return [];
  return [
    { path: outcome.directory ?? (en ? "Host cache" : "宿主缓存"), message: outcome.reason },
    ...outcome.retained.map(item => {
      if (typeof item === "string") {
        return {
          path: item,
          message: outcome.verifiedZero
            ? (en ? "Host verified empty; file retained." : "宿主已验零，文件保留。")
            : (en ? "Host could not verify file data state." : "宿主未确认文件数据状态。"),
        };
      }
      const location = item.state === "retained"
        ? (en ? "Retained." : "保留。")
        : (en ? "Original path recorded; current path unconfirmed." : "原记录位置，当前路径未确认。");
      const data = item.kind === "directory"
        ? (en ? "Directory. " : "目录")
        : item.verifiedZero
          ? (en ? "Original file verified empty. " : "原文件已验零。")
          : item.truncated
            ? (en ? "Truncated; length unconfirmed. " : "已截断，长度未确认。")
            : (en ? "Data state unconfirmed. " : "数据状态未确认。");
      return { path: item.path, message: data + location };
    }),
  ];
}
const prefix = "market.publish.";
const modesZh = { skill: "Skill", mcp: "MCP", identity: "身份模板", ...templateLabels, telegram: "Telegram 渠道包" };
const modesEn: Record<keyof typeof modesZh, string> = {
  skill: "Skill",
  mcp: "MCP",
  identity: "Identity Template",
  group_template: "Group Template",
  secretary_template: "Secretary Template",
  provider_preset: "Provider Preset",
  telegram: "Telegram Channel Package",
};
type PublicationType = keyof typeof modesZh;
export type MarketPublicationMode =
  | PublicationType
  | `${Exclude<PublicationType, "skill" | "telegram">}Revision`
  | `${Exclude<PublicationType, "telegram">}Contribution`
  | "skillById";
const isRevision = (mode: MarketPublicationMode) => mode.endsWith("Revision");
const isContribution = (mode: MarketPublicationMode) => mode.endsWith("Contribution");
const publicationType = (mode: MarketPublicationMode) => mode === "skillById"
  ? "skill" : mode.replace(/(?:Revision|Contribution)$/, "") as PublicationType;
const loginActions = (en: boolean) => ({
  "logged-in": { method: "signOut", label: en ? "Sign out" : "退出市场账号" },
  "logging-in": { method: "cancelSignIn", label: en ? "Cancel sign-in" : "取消登录" },
  "logged-out": { method: "signIn", label: en ? "Sign in with GitHub" : "使用 GitHub 登录" },
  expired: { method: "signIn", label: en ? "Sign in again" : "重新登录" },
});

const fileChanges = (en: boolean) => en
  ? { added: "Added", modified: "Modified", removed: "Removed", unchanged: "Unchanged" }
  : { added: "新增", modified: "修改", removed: "删除", unchanged: "无改动" };
const writeAuthorizationText = (en: boolean) => en
  ? {
      required: "Grant GitHub repository write access for this contribution.",
      pending: "Finish GitHub write authorization in your browser, then return to this draft.",
      ready: "GitHub write authorization is ready. Review and confirm below.",
      denied: "GitHub write authorization was not completed. You can retry.",
      failed: "GitHub write authorization failed. Verify the signed-in account and try again.",
      expired: "GitHub write authorization expired. Please authorize again.",
    }
  : {
      required: "请为本次回传单独授权 GitHub 仓库写入。",
      pending: "请在系统浏览器完成 GitHub 写授权，再返回此草稿。",
      ready: "GitHub 写授权已就绪。请核对后确认。",
      denied: "GitHub 写授权未完成，可以重新授权。",
      failed: "GitHub 写授权失败，请核对授权账号后重试。",
      expired: "GitHub 写授权已过期，请重新授权。",
    };
type ReviewFile = PublicationReview["files"][number];

function ReviewContent({ title, content, en }: { title: string; content: Pick<ReviewFile, "bytes" | "text" | "truncated" | "sha256">; en: boolean }) {
  return <section><h4>{title}</h4>
    {content.bytes === 0 ? <pre>{en ? "(Empty file)" : "（空文件）"}</pre> : content.text === undefined
      ? <span title={content.sha256}>{en ? "Binary file" : "二进制文件"} · {content.bytes.toLocaleString()} B</span>
      : <pre>{content.text}{content.truncated ? "\n…" : ""}</pre>}
  </section>;
}

function ReviewFiles({ review, en }: { review: PublicationReview; en: boolean }) {
  const changes = fileChanges(en);
  const files = review.base
    ? review.files.filter(({ change, unchanged }) => change ? change !== "unchanged" : !unchanged)
    : review.files;
  return <ul className="market-packages">{files.map(file => {
    const change = file.change ?? (file.unchanged ? "unchanged" : file.before ? "modified" : undefined);
    const removed = change === "removed";
    const before = change === "modified" || removed ? file.before : undefined;
    const bytes = removed ? file.before?.bytes ?? 0 : file.bytes;
    return <li key={file.path}>
      <details><summary>
        <code>{file.path}</code> <small>{change && changes[change] + " · "}{bytes.toLocaleString()} B</small>
      </summary>
        {file.oldMode && file.mode && file.oldMode !== file.mode && (
          <p>{en ? "File mode " : "文件权限 "}<code>{file.oldMode} → {file.mode}</code></p>
        )}
        <div className="market-skill-diff">
          {before && <ReviewContent title={en ? "Sealed Baseline" : "封存基线"} content={before} en={en}/>}
          {!removed && <ReviewContent title={en ? "Submitted Content" : "送审内容"} content={file} en={en}/>}
        </div>
      </details>
    </li>;
  })}</ul>;
}

const sanitizeNoticeByTypeZh: Record<PublicationType, readonly string[]> = {
  identity: [
    "本机「我的标签」与本地安装追踪记录",
    "本机模型网关绑定、账号凭据与独立浏览器资料目录",
    "本机头像可按需勾选公开（不勾选自动移除）",
  ],
  secretary_template: [
    "本机「我的标签」与本地安装追踪记录",
    "本机运行时记忆、实际聊天历史、外部渠道会话、本机执行权限与自主审批设置",
    "本机账号凭据与绝对文件路径；头像可按需勾选公开",
  ],
  group_template: [
    "本机「我的标签」与本地安装追踪记录",
    "实际项目组聊天记录、工作区目录路径与凭据",
    "模板封面与成员角色头像可按需勾选公开（不勾选自动移除）",
  ],
  provider_preset: [
    "本机 API 密钥 / 令牌等凭据明文（绝不上传）",
    "本机「我的标签」、私有请求头与代理配置",
  ],
  mcp: [
    "本机密钥明文（仅保留变量名占位引用）",
    "本机「我的标签」与绝对工作目录路径",
  ],
  skill: [
    ".env 等本机配置文件、疑似密钥明文与本机绝对路径（自动扫描拦截）",
    "本机「我的标签」与本地追踪记录",
  ],
  telegram: [
    "仅上传选中的试签归档与校验信息，不读取本机个人聊天与密钥",
  ],
};

const sanitizeNoticeByTypeEn: Record<PublicationType, readonly string[]> = {
  identity: [
    "Private local tags and local installation tracking metadata",
    "Local model gateway bindings, account credentials, and isolated browser profiles",
    "Local avatar is optional (automatically stripped unless opted in)",
  ],
  secretary_template: [
    "Private local tags and local installation tracking metadata",
    "Runtime memory, real chat history, external channel threads, and local approval/permission overrides",
    "Local account credentials and absolute file paths; avatar is optional",
  ],
  group_template: [
    "Private local tags and local installation tracking metadata",
    "Real project group chat logs, workspace folder paths, and credentials",
    "Template cover and role avatars are optional (stripped unless opted in)",
  ],
  provider_preset: [
    "Local API keys, tokens, and secrets (never uploaded)",
    "Private local tags, custom private headers, and proxy settings",
  ],
  mcp: [
    "Local secret values (only variable/header key placeholders are preserved)",
    "Private local tags and absolute working directory paths",
  ],
  skill: [
    ".env config files, suspected plaintext secrets, and local absolute paths (auto-blocked)",
    "Private local tags and local tracking metadata",
  ],
  telegram: [
    "Uploads only the selected test-signed archive and verification metadata; never reads personal chats or keys",
  ],
};

const adoptedTypeForPublication: Record<Exclude<PublicationType, "telegram">, MarketAdoptedCopy["type"]> = {
  skill: "skill",
  mcp: "mcp",
  identity: "identity_template",
  group_template: "group_template",
  secretary_template: "secretary_template",
  provider_preset: "provider_preset",
};

const dirForPublication: Record<Exclude<PublicationType, "telegram">, string> = {
  skill: "skills",
  mcp: "mcps",
  identity: "identity-templates",
  group_template: "group-templates",
  secretary_template: "secretary-templates",
  provider_preset: "provider-presets",
};

function sanitizeSlugSegment(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
}

function suggestUniqueSlug(baseSlug: string, dirPrefix: string, takenIds: ReadonlySet<string>, login?: string): string {
  const cleanBase = sanitizeSlugSegment(baseSlug) || "template";
  const isValid = (s: string) => /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(s);
  const fit = (base: string, suffix: string) => {
    const cleanSuffix = sanitizeSlugSegment(suffix);
    if (!cleanSuffix) return base.slice(0, 64).replace(/-+$/, "");
    const maxBase = Math.max(2, 63 - cleanSuffix.length);
    return `${base.slice(0, maxBase).replace(/-+$/, "")}-${cleanSuffix}`;
  };
  const candidates: string[] = [];
  if (login) candidates.push(fit(cleanBase, login));
  candidates.push(fit(cleanBase, "custom"));
  for (let n = 2; n <= 99; n += 1) candidates.push(fit(cleanBase, String(n)));
  for (const candidate of candidates) {
    if (isValid(candidate) && !takenIds.has(`${dirPrefix}/${candidate}`)) return candidate;
  }
  return fit(cleanBase, "custom");
}

type PublishedPin = (type: PurposeTemplateType, slug: string) => MarketPin | undefined;

export function MarketPublicationPanel({
  onClose,
  initialMode = "skill",
  initialLocalId,
  initialSkillDir,
  allowedTypes,
  returnLabel,
  companionScenarioRef,
  onOfflineExport,
  publishedPin,
}: {
  onClose: () => void;
  initialMode?: MarketPublicationMode;
  initialLocalId?: string;
  initialSkillDir?: string;
  allowedTypes?: readonly PublicationType[];
  returnLabel?: string;
  companionScenarioRef?: ScenarioRef;
  onOfflineExport?: () => void;
  publishedPin?: PublishedPin;
}) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  const modes = en ? modesEn : modesZh;
  const [requestedMode, setMode] = useState(initialMode);
  const [preferredLocalId, setPreferredLocalId] = useState(initialLocalId);
  const [adoptedCopies, setAdoptedCopies] = useState<MarketAdoptedCopy[]>([]);
  const [catalogItems, setCatalogItems] = useState<MarketCatalogItem[]>([]);
  const [telegramAllowed, setTelegramAllowed] = useState(false);
  const eligibilityRequest = useRef(0);
  const contextRequest = useRef(0);
  const autoRoutedRef = useRef(false);
  const refreshContext = useCallback(() => {
    if (!bridge) return;
    const seq = ++contextRequest.current;
    void bridge.invoke<{ copies?: MarketAdoptedCopy[] }>("market.adopted.list", { refresh: false }).then(
      (res) => { if (seq === contextRequest.current) setAdoptedCopies(res?.copies ?? []); },
      () => { if (seq === contextRequest.current) setAdoptedCopies([]); },
    );
    void bridge.invoke<{ items?: MarketCatalogItem[] }>("market.list", { refresh: false }).then(
      (res) => { if (seq === contextRequest.current) setCatalogItems(res?.items ?? []); },
      () => { if (seq === contextRequest.current) setCatalogItems([]); },
    );
  }, [bridge]);
  useEffect(() => {
    setMode(initialMode);
    setPreferredLocalId(initialLocalId);
    autoRoutedRef.current = false;
    refreshContext();
  }, [initialMode, initialLocalId, refreshContext]);
  useEffect(() => {
    return () => { contextRequest.current++; };
  }, []);
  const [account, setAccount] = useState<PublicationAccount>();
  const [accountBusy, setAccountBusy] = useState(false);
  const accountSeq = useRef(0);
  const refreshTopAccount = useCallback(async () => {
    if (!bridge) return;
    const seq = ++accountSeq.current;
    try {
      const next = await bridge.invoke<PublicationAccount>(prefix + "account");
      if (seq === accountSeq.current) setAccount(next);
    } catch {
      // Handled inside body too.
    }
  }, [bridge]);
  useEffect(() => {
    void refreshTopAccount();
  }, [refreshTopAccount]);
  useUiEvent(PLATFORM_ACCOUNT_CHANGED_EVENT, () => {
    void refreshTopAccount();
    refreshContext();
  });
  const refreshTelegramAccess = useCallback(() => {
    setTelegramAllowed(false);
    const id = ++eligibilityRequest.current;
    void bridge?.invoke<{ can_submit: boolean }>(prefix + "telegram.access").then(result => {
      if (id === eligibilityRequest.current) setTelegramAllowed(result?.can_submit === true);
    }, () => undefined);
  }, [bridge]);
  useEffect(() => {
    refreshTelegramAccess();
    return () => { eligibilityRequest.current++; };
  }, [refreshTelegramAccess]);
  useUiEvent(PLATFORM_ACCOUNT_CHANGED_EVENT, refreshTelegramAccess);
  const mode = requestedMode === "telegram" && !telegramAllowed ? "skill" : requestedMode;
  const type = publicationType(mode);
  const revision = isRevision(mode);
  const contributionMode = isContribution(mode);
  const stripItems = (en ? sanitizeNoticeByTypeEn : sanitizeNoticeByTypeZh)[type];
  const visibleModes = (Object.keys(modes) as PublicationType[])
    .filter(tab => tab !== "telegram" || telegramAllowed)
    .filter(tab => !allowedTypes?.length || allowedTypes.includes(tab));
  const singleTypeScoped = visibleModes.length === 1;
  const pageTitle = singleTypeScoped
    ? (en ? `Publish ${modes[type]} to Market` : `发布${modes[type]}到市场`)
    : (en ? "Publish to Market" : "发布到市场");
  const typeAdoptedCopies = type === "telegram"
    ? []
    : adoptedCopies.filter(copy => copy.type === adoptedTypeForPublication[type]);
  const myLogin = account?.state === "logged-in" ? account.user?.github_login?.toLowerCase() : undefined;
  const catalogById = new Map(catalogItems.map(item => [item.id, item]));
  const myOwnedAdoptedCopies = typeAdoptedCopies.filter(copy => {
    const item = catalogById.get(copy.base.id);
    return Boolean(item && myLogin && item.owner_github && item.owner_github.toLowerCase() === myLogin);
  });
  const thirdPartyAdoptedCopies = typeAdoptedCopies.filter(copy => {
    const item = catalogById.get(copy.base.id);
    return !item || !myLogin || !item.owner_github || item.owner_github.toLowerCase() !== myLogin;
  });
  const activeAdoptedCopy = preferredLocalId
    ? typeAdoptedCopies.find(copy => copy.localId === preferredLocalId)
    : undefined;
  const activeCatalogItem = activeAdoptedCopy ? catalogById.get(activeAdoptedCopy.base.id) : undefined;
  const activeOwnedByMe = Boolean(
    activeCatalogItem && myLogin && activeCatalogItem.owner_github && activeCatalogItem.owner_github.toLowerCase() === myLogin,
  );
  const activeIsThirdParty = Boolean(activeAdoptedCopy && !activeOwnedByMe);
  const activeAuthorLabel = activeCatalogItem?.source === "official"
    ? (en ? "Official" : "官方")
    : activeCatalogItem?.owner_github
      ? `@${activeCatalogItem.owner_github}`
      : (en ? "original author" : "原作者");
  useEffect(() => {
    if (autoRoutedRef.current || !catalogItems.length || type === "telegram" || mode === "skillById") return;
    if (revision && preferredLocalId && myLogin) {
      const targetCopy = typeAdoptedCopies.find(copy => copy.localId === preferredLocalId);
      const targetItem = targetCopy ? catalogById.get(targetCopy.base.id) : undefined;
      const owned = Boolean(targetItem && targetItem.owner_github && targetItem.owner_github.toLowerCase() === myLogin);
      if (targetCopy && !owned) {
        autoRoutedRef.current = true;
        setMode(`${type}Contribution` as MarketPublicationMode);
        return;
      }
    }
    if (!initialLocalId || !myLogin || revision || contributionMode) return;
    const ownedCopy = myOwnedAdoptedCopies.find(copy => copy.localId === initialLocalId);
    autoRoutedRef.current = true;
    if (ownedCopy) {
      setMode(type === "skill" ? "skillContribution" : `${type}Revision`);
    }
  }, [catalogItems.length, contributionMode, initialLocalId, mode, myLogin, myOwnedAdoptedCopies, preferredLocalId, revision, type, typeAdoptedCopies]);
  const switchToUpdate = useCallback((localId?: string) => {
    if (localId) setPreferredLocalId(localId);
    if (type === "skill") setMode("skillContribution");
    else if (type !== "telegram") setMode(`${type}Revision`);
  }, [type]);
  const switchToContribution = useCallback((localId?: string) => {
    if (localId) setPreferredLocalId(localId);
    if (type !== "telegram") setMode(`${type}Contribution` as MarketPublicationMode);
  }, [type]);
  const switchToNew = useCallback(() => {
    if (type !== "telegram") setMode(type);
  }, [type]);
  const topLoginAction = account && loginActions(en)[account.state];
  const inUpdateMode = revision || contributionMode;
  const scopedToLocalObject = Boolean(preferredLocalId);
  const showIntentCards = type !== "telegram" && mode !== "skillById" && (activeIsThirdParty || contributionMode);
  const showGenericCopySwitches = !scopedToLocalObject && (myOwnedAdoptedCopies.length > 0 || thirdPartyAdoptedCopies.length > 0);
  const showToolbar = !singleTypeScoped || (!showIntentCards && (inUpdateMode || showGenericCopySwitches));
  return <div className="paper-scroll-body sp-market-market"><div className="sp-instrument">
    <section className="market-inspector" aria-label={en ? "Market Submission" : "市场投稿"}>
      <div className="market-pub-shell">
        <header className="market-pub-header">
          <div className="market-pub-header-left">
            <Button size="small" variant="quiet" onClick={onClose}>
              {returnLabel || (en ? "Back to Market" : "返回市场")}
            </Button>
            <h2>{pageTitle}</h2>
          </div>
          <div className="market-pub-header-right">
            {onOfflineExport && (
              <Button size="small" variant="quiet" onClick={onOfflineExport}>
                {en ? "Export private bundle (offline)" : "导出私有分享包（不上 GitHub）"}
              </Button>
            )}
          </div>
        </header>
        {account && topLoginAction && <div className="market-pub-account-bar">
          <span className="market-pub-account-meta">
            {account.state === "logging-in"
              ? <span role="status">{en ? "Complete GitHub sign-in in your system browser…" : "请在系统浏览器完成 GitHub 登录…"}</span>
              : account.state === "logged-in" && account.user
                ? <>{en ? "GitHub publisher " : "GitHub 发布账号 "}<strong>{account.user.github_login ? "@" + account.user.github_login : account.user.display_name ?? (en ? "Signed in" : "已登录")}</strong></>
                : (en ? "Sign in with GitHub first to preview redacted files and submit for review" : "请先登录 GitHub，再预览脱敏送审文件并一键提交审核")}
          </span>
          <Button size="small" disabled={accountBusy} busy={accountBusy} variant={topLoginAction.method === "signIn" ? "primary" : "quiet"}
            onClick={() => {
              setAccountBusy(true);
              void bridge?.invoke(prefix + topLoginAction.method)
                .then(() => refreshTopAccount())
                .catch((err) => toast.push({ tone: "error", text: formatPublicationError(err, en) }))
                .finally(() => setAccountBusy(false));
            }}>{topLoginAction.label}</Button>
        </div>}
        <Notice tone="info" title={en ? "Automatic redaction before publishing — private local data is never uploaded" : "公开发布前将自动脱敏，以下本机私密信息绝不会上传"}>
          <ul className="sp-publish-strip-list">
            {stripItems.map((item) => <li key={item}>{item}</li>)}
          </ul>
        </Notice>
        {showToolbar && (
          <div className="market-pub-toolbar">
            {!singleTypeScoped && (
              <PaperSegmented
                ariaLabel={en ? "Submission type" : "投稿类型"}
                overflow="wrap"
                value={type}
                options={visibleModes.map(tab => ({ value: tab, label: modes[tab] }))}
                onChange={next => setMode(next as PublicationType)}
              />
            )}
            {type !== "telegram" && !showIntentCards && (
              inUpdateMode ? (
                <Button size="small" variant="quiet" onClick={switchToNew}>
                  {en ? `Publish as new ${modes[type]}` : `改为发布全新${modes[type]}`}
                </Button>
              ) : showGenericCopySwitches ? (
                <div className="market-actions" style={{ marginTop: 0 }}>
                  {myOwnedAdoptedCopies.length > 0 && (
                    <Button size="small" variant="quiet" onClick={() => switchToUpdate(myOwnedAdoptedCopies[0]?.localId)}>
                      {en
                        ? `Update my published ${modes[type]} (${myOwnedAdoptedCopies.length})`
                        : `更新我已发布的${modes[type]}（${myOwnedAdoptedCopies.length}）`}
                    </Button>
                  )}
                  {thirdPartyAdoptedCopies.length > 0 && (
                    <Button size="small" variant="quiet" onClick={() => switchToContribution(thirdPartyAdoptedCopies[0]?.localId)}>
                      {en
                        ? `Propose improvement to author (${thirdPartyAdoptedCopies.length})`
                        : `向原作者提改进建议（${thirdPartyAdoptedCopies.length}）`}
                    </Button>
                  )}
                </div>
              ) : null
            )}
          </div>
        )}
        {showIntentCards && (
          <div className="market-intent-cards" role="group" aria-label={en ? "Choose submission mode" : "选择提交方式"}>
            <button
              type="button"
              className={`market-intent-card${contributionMode ? " is-active" : ""}`}
              aria-pressed={contributionMode}
              onClick={() => switchToContribution(activeAdoptedCopy?.localId ?? thirdPartyAdoptedCopies[0]?.localId)}
            >
              <strong>
                {en
                  ? `Propose improvements to ${activeAdoptedCopy ? activeAuthorLabel : "original author"} (no duplicate entry)`
                  : `向${activeAdoptedCopy ? `${activeAuthorLabel}` : "原作者"}提改进建议（不新增市场条目）`}
              </strong>
              <span>
                {en
                  ? activeAdoptedCopy
                    ? `Send your edits on "${activeCatalogItem?.name || activeAdoptedCopy.name || activeAdoptedCopy.base.id}" as a PR to ${activeAuthorLabel}. Once merged, the original listing bumps its version without creating a duplicate.`
                    : "Send your edits on an existing Market listing as a PR to its author so it upgrades cleanly without creating a duplicate."
                  : activeAdoptedCopy
                    ? `把你对「${activeCatalogItem?.name || activeAdoptedCopy.name || activeAdoptedCopy.base.id}」的改动以 PR 发给${activeAuthorLabel}，合并后原条目升级版本，不会在市场多出一条记录。`
                    : "把你对已有市场条目的改动以 PR 发给原作者，合并后原条目升级版本，不会在市场多出一条重复记录。"}
              </span>
            </button>
            <button
              type="button"
              className={`market-intent-card${!contributionMode && !revision ? " is-active" : ""}`}
              aria-pressed={!contributionMode && !revision}
              onClick={switchToNew}
            >
              <strong>{en ? "Publish as my own standalone template (new ID)" : "发布为我的独立新模板（使用新 ID）"}</strong>
              <span>
                {en
                  ? "Publish your adapted setup as an independent listing maintained by you with an automatically assigned unique resource ID."
                  : "基于当前配置发布为你自己维护的全新条目，系统会自动分配不冲突的资源 ID，不会覆盖原作者。"}
              </span>
            </button>
          </div>
        )}
        <PublicationBody
          key={mode + ":" + (type === publicationType(initialMode) ? (initialLocalId ?? initialSkillDir ?? "") : "")}
          mode={mode}
          initialLocalId={type === publicationType(initialMode) ? preferredLocalId : undefined}
          initialSkillDir={mode === initialMode ? initialSkillDir : undefined}
          adoptedCopies={typeAdoptedCopies}
          catalogItems={catalogItems}
          onSwitchToUpdate={switchToUpdate}
          onLocalIdChange={setPreferredLocalId}
          onFinishAndClose={onClose}
          returnLabel={returnLabel}
          companionScenarioRef={companionScenarioRef}
          publishedPin={publishedPin}
        />
      </div>
    </section>
  </div></div>;
}

export function PublicationDownloadButton({ bridge, method, binding, busy, run, onSaved, en = false }: {
  bridge: UiBridge | null; method: string; binding: PublicationDownloadBinding; busy: boolean;
  run: (action: () => Promise<void>) => Promise<void>;
  onSaved: (receipt: PublicationDownloadReceipt) => void;
  en?: boolean;
}) {
  if (!bridge?.chooseDirectoryTarget) return null;
  return <Button variant="quiet" disabled={busy} onClick={() => {
    const clickedDraft = { ...binding };
    return run(async () => {
      const target = await bridge.chooseDirectoryTarget?.({
        title: en ? "Choose an empty folder to save draft files" : "选择保存草稿原件的空目录",
        createDirectory: true,
      });
      if (target) {
        const { path: directory, dev, ino, parentDev, parentIno } = target;
        onSaved(await bridge.invoke<PublicationDownloadReceipt>(method, { directory, dev, ino, parentDev, parentIno, ...clickedDraft }));
      }
    });
  }}>{en ? "Download Draft Files" : "下载草稿原件"}</Button>;
}

export function downloadForReview(download: PublicationDownloadReceipt | undefined, remote: Draft["remote"]) {
  if (download && remote && download.origin === remote.origin && download.accountId === remote.accountId &&
      download.draftId === remote.review.id && download.itemId === remote.review.item_id && download.version === remote.review.version) {
    return download;
  }
}

function formatPublicationError(error: unknown, en = false): string {
  const rawMessage = error instanceof Error
    ? error.message
    : typeof (error as { message?: unknown } | null)?.message === "string"
      ? String((error as { message: string }).message)
      : "";
  const clean = rawMessage.trim();
  if (!en && clean && /[\u4e00-\u9fff]/.test(clean) && !/^(Error|VortexError):/i.test(clean)) {
    return clean;
  }
  return errorText(error);
}

function PublicationBody({ mode, initialLocalId, initialSkillDir, adoptedCopies, catalogItems, onSwitchToUpdate, onLocalIdChange, onFinishAndClose, returnLabel, companionScenarioRef, publishedPin }: {
  mode: MarketPublicationMode;
  initialLocalId?: string;
  initialSkillDir?: string;
  adoptedCopies: MarketAdoptedCopy[];
  catalogItems: MarketCatalogItem[];
  onSwitchToUpdate: (localId?: string) => void;
  onLocalIdChange?: (localId: string | undefined) => void;
  onFinishAndClose: () => void;
  returnLabel?: string;
  companionScenarioRef?: ScenarioRef;
  publishedPin?: PublishedPin;
}) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  const modes = en ? modesEn : modesZh;
  const authText = writeAuthorizationText(en);
  const base = prefix + mode + ".";
  const contribution = isContribution(mode);
  const skillContributionMode = mode === "skillContribution";
  const byId = mode === "skillById";
  const [draftNumber, setDraftNumber] = useState("");
  const telegram = mode === "telegram";
  const reviewOnly = byId || telegram;
  const [draft, setDraft] = useState<Draft>();
  const [account, setAccount] = useState<PublicationAccount>();
  const [taxonomy, setTaxonomy] = useState<PublicationTaxonomy>();
  const [sources, setSources] = useState<IdentityPublicationSource[]>([]);
  const [identities, setIdentities] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [copiedLink, setCopiedLink] = useState<string>();
  const [download, setDownload] = useState<PublicationDownloadReceipt>();
  const [failureMessage, setFailureMessage] = useState("");
  const [slugConflictState, setSlugConflictState] = useState<{ scopeKey: string; slug: string } | null>(null);
  const [pickedRevisionCopy, setPickedRevisionCopy] = useState<string>(() => initialLocalId ?? "");
  const [repickingDiff, setRepickingDiff] = useState(false);
  const [changeNote, setChangeNote] = useState("");
  const [autoRenamedFrom, setAutoRenamedFrom] = useState<{ origName: string; origOwner: string; nextSlug: string } | null>(null);
  const opaqueScenarioRef = normalizeScenarioRef(companionScenarioRef);
  const refreshed = useRef<string | undefined>(undefined);
  const autoSelectedKeyRef = useRef("");
  const autoDefaultsAppliedRef = useRef("");
  const autoSlugFixedRef = useRef("");
  const justSubmittedRef = useRef(false);
  const autoClearedReceiptRef = useRef(false);
  const accountRequest = useRef(0);
  const actionSeqRef = useRef(0);
  const editQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const enqueueEdit = useCallback((method: "edit" | "editVersion", payload: object, onErr?: (error: unknown) => void) => {
    if (!bridge) return;
    const task = editQueueRef.current
      .catch(() => undefined)
      .then(() => bridge.invoke(base + method, payload as Record<string, unknown>))
      .catch((error) => { onErr?.(error); });
    editQueueRef.current = task;
  }, [base, bridge]);

  useEffect(() => {
    if (pickedRevisionCopy && adoptedCopies.some(c => c.localId === pickedRevisionCopy)) return;
    if (initialLocalId && adoptedCopies.some(c => c.localId === initialLocalId)) {
      setPickedRevisionCopy(initialLocalId);
    } else if (adoptedCopies.length === 1) {
      setPickedRevisionCopy(adoptedCopies[0].localId);
    }
  }, [adoptedCopies, initialLocalId, pickedRevisionCopy]);
  const showError = useCallback((error: unknown, ctx?: { scopeKey?: string; slug?: string }) => {
    const details = (error as { details?: {
      code?: string; issues?: Problem[]; rollback?: PublicationDiskOutcome | HostRollback; cache?: PublicationDiskOutcome;
    } } | null)?.details;
    const message = formatPublicationError(error, en);
    const issues = [
      ...(details?.issues ?? []), ...publicationDiskIssues(details?.rollback, en), ...publicationDiskIssues(details?.cache, en),
    ];
    setFailureMessage(message);
    const isSlugConflict =
      details?.code === "PUBLICATION_SLUG_CONFLICT" ||
      Boolean(ctx?.slug && /市场 ID|同名|资源 ID|slug|already exists/i.test(message) && /占用|冲突|同名|已存在|更换|taken|conflict|exists/i.test(message));
    if (isSlugConflict && ctx?.slug && ctx.scopeKey) {
      setSlugConflictState({ scopeKey: ctx.scopeKey, slug: ctx.slug });
    }
    const issueSummary = issues.length > 0
      ? issues.slice(0, 3).map((item) => (item.path ? `${item.path}: ${item.message}` : item.message)).join(en ? "; " : "；")
      : "";
    const toastText = isSlugConflict && !issueSummary
      ? (en ? `${message} Expand "Advanced: Resource ID" to pick a different ID.` : `${message} 如已折叠，请展开「高级：资源 ID」更换。`)
      : issueSummary || message;
    toast.push(issueSummary ? { tone: "error", title: message, text: issueSummary } : { tone: "error", text: toastText });
    if (details?.code === "WRITE_AUTH_REQUIRED") setDraft(current => current?.remote ? {
      ...current, remote: { ...current.remote, review: { ...current.remote.review, write_authorization: undefined } },
    } : current);
  }, [en, toast]);
  const refreshAccount = useCallback(async () => {
    if (!bridge) return;
    const request = ++accountRequest.current;
    const [connection, draft] = await Promise.all([
      bridge.invoke<PublicationAccount>(prefix + "account").then(connection => {
        if (reviewOnly && request === accountRequest.current) setAccount(connection);
        return connection;
      }),
      bridge.invoke<Draft>(base + "load").catch(error => {
        if (reviewOnly && request === accountRequest.current) setDraft(undefined);
        throw error;
      }),
    ]);
    if (request === accountRequest.current) {
      setAccount(connection);
      setDraft(draft);
    }
  }, [base, bridge, reviewOnly]);
  const load = useCallback(async () => {
    if (!bridge) return;
    setFailureMessage("");
    setSlugConflictState(null);
    try {
      await refreshAccount();
      if (!reviewOnly && !contribution && !isRevision(mode)) setSources(await bridge.invoke<IdentityPublicationSource[]>(base + "sources"));
    } catch (error) { showError(error); }
  }, [bridge, refreshAccount, showError, base, mode, reviewOnly, contribution]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (autoClearedReceiptRef.current || justSubmittedRef.current || !bridge || !draft || reviewOnly) return;
    if (draft.remote?.review.result?.status !== "PR_CREATED") return;
    const prevLocalId = "localId" in draft ? draft.localId : undefined;
    if (initialLocalId && prevLocalId && prevLocalId === initialLocalId) return;
    autoClearedReceiptRef.current = true;
    void action("new");
  }, [bridge, draft, initialLocalId, reviewOnly]);

  useEffect(() => {
    if (!bridge || !draft || draft.remote || reviewOnly || contribution || isRevision(mode)) return;
    const targetKey = `${account?.state ?? ""}:${account?.user?.id ?? "prelogin"}:${mode}:${initialSkillDir ?? initialLocalId ?? ""}`;
    if (autoSelectedKeyRef.current === targetKey) return;
    const skillDraft = mode === "skill" ? (draft as SkillPublicationDraft) : undefined;
    const hasValidSkillSelection = Boolean(
      skillDraft?.selected?.id && skillDraft.selected.files.length > 0,
    );
    const params = resolvePublicationAutoSelectParams({
      mode,
      draftLocalId: "localId" in draft ? draft.localId : undefined,
      hasValidSkillSelection,
      initialLocalId,
      initialSkillDir,
    });
    autoSelectedKeyRef.current = targetKey;
    if (!params) return;
    void run(async () => {
      setDraft(await bridge.invoke<Draft>(base + "select", params));
    });
  }, [account?.state, account?.user?.id, base, bridge, contribution, draft, initialLocalId, initialSkillDir, mode, reviewOnly]);

  useEffect(() => {
    if (!bridge || !draft || draft.remote || !("form" in draft)) return;
    const form = draft.form;
    const patch: Record<string, unknown> = {};
    const draftLocalId = "localId" in draft ? draft.localId ?? "" : "";

    if (taxonomy) {
      const defaultsKey = `${mode}:${draftLocalId}:${taxonomy.allowedLicenses.join(",")}`;
      if (autoDefaultsAppliedRef.current !== defaultsKey) {
        if (!form.license && taxonomy.allowedLicenses.length > 0) {
          patch.license = taxonomy.allowedLicenses.includes("MIT") ? "MIT" : taxonomy.allowedLicenses[0];
        }
        if (form.categories.length === 0 && draftLocalId) {
          const matchedSource = sources.find(s => s.id === draftLocalId);
          const matchedCats = (matchedSource?.userTags ?? []).filter(t => taxonomy.officialCategories.includes(t));
          if (matchedCats.length > 0) patch.categories = matchedCats;
        }
        autoDefaultsAppliedRef.current = defaultsKey;
      }
    }

    if (!reviewOnly && !contribution && !isRevision(mode) && catalogItems.length > 0) {
      const pubType = publicationType(mode);
      const slug = form.slug.trim();
      if (pubType !== "telegram" && slug) {
        const dirPrefix = dirForPublication[pubType];
        const existing = catalogItems.find(item => item.id === `${dirPrefix}/${slug}`);
        const login = account?.state === "logged-in" ? account.user?.github_login?.toLowerCase() : undefined;
        const ownedByMe = Boolean(login && existing?.owner_github && existing.owner_github.toLowerCase() === login);
        if (existing && !ownedByMe) {
          const dedupKey = `${mode}:${draftLocalId}:${slug}`;
          if (autoSlugFixedRef.current !== dedupKey) {
            autoSlugFixedRef.current = dedupKey;
            const takenIds = new Set(catalogItems.map(item => item.id));
            const nextSlug = suggestUniqueSlug(slug, dirPrefix, takenIds, login);
            patch.slug = nextSlug;
            setAutoRenamedFrom({
              origName: existing.name || slug,
              origOwner: existing.source === "official" ? (en ? "Official" : "官方") : existing.owner_github ? `@${existing.owner_github}` : (en ? "another maintainer" : "其他维护者"),
              nextSlug,
            });
          }
        }
      }
    }

    if (Object.keys(patch).length > 0) {
      const nextForm = { ...form, ...patch } as SkillForm | IdentityForm | McpForm | TemplateForm;
      setDraft({ ...draft, form: nextForm } as Draft);
      enqueueEdit("edit", nextForm);
    }
  }, [account, bridge, catalogItems, contribution, draft, en, enqueueEdit, mode, reviewOnly, sources, taxonomy]);

  useUiEvent<{ reason?: string }>(PLATFORM_ACCOUNT_CHANGED_EVENT, event => {
    if (event?.reason === "LOGIN_FAILED" || event?.reason === "LOGIN_TIMEOUT") {
      toast.push({ tone: "warn", text: en ? "Sign-in did not complete. Please sign in again." : "登录未完成，请重新登录。" });
    }
    if (event?.reason === "SESSION_EXPIRED") {
      toast.push({ tone: "warn", text: en ? "Market session expired. Please sign in again." : "市场登录已过期，请重新登录。" });
    }
    void refreshAccount().catch(showError);
  });

  useEffect(() => {
    if (reviewOnly || isRevision(mode) || contribution || account?.state !== "logged-in" || !bridge) { setTaxonomy(undefined); setIdentities([]); return; }
    let active = true;
    void Promise.all([
      bridge.invoke<PublicationTaxonomy>(prefix + "taxonomy", { identityTargets: mode === "identity" }),
      mode === "group_template" || mode === "secretary_template" ? bridge.invoke<string[]>(base + "identities") : [],
    ])
      .then(([next, options]) => { if (active) { setTaxonomy(next); setIdentities(options); } }, error => { if (active) showError(error); });
    return () => { active = false; };
  }, [account, base, bridge, mode, reviewOnly, contribution, showError]);

  const remote = draft?.remote;
  const owner = remote;
  const sameAccount = account?.state === "logged-in" && !!account.user &&
    (!owner || (account.origin === owner.origin && account.user.id === owner.accountId));
  const review = remote?.review;
  const reviewId = review?.id;
  const savedFiles = downloadForReview(download, remote);
  const authorization = contribution ? review?.write_authorization?.status ?? "required" : undefined;
  const refreshReview = useCallback(() => void bridge?.invoke<Draft>(base + "review").then(setDraft, error => {
    if (reviewOnly) setDraft(undefined);
    showError(error);
  }), [bridge, base, reviewOnly, showError]);
  useEffect(() => {
    if (!sameAccount) { refreshed.current = undefined; return; }
    if (!bridge || !reviewId || refreshed.current === reviewId) return;
    refreshed.current = reviewId;
    refreshReview();
  }, [bridge, reviewId, sameAccount, refreshReview]);

  useEffect(() => {
    if (authorization !== "pending" || !sameAccount) return;
    window.addEventListener("focus", refreshReview);
    return () => window.removeEventListener("focus", refreshReview);
  }, [authorization, sameAccount, refreshReview]);
  useUiEvent<{ draftId: string; origin: string; userId: string; status: string }>(PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT, event => {
    if (contribution && sameAccount && remote && event?.draftId === review?.id && event.origin === remote.origin &&
        event.userId === remote.accountId && event.status !== "authorizing") refreshReview();
  });

  async function run<T>(fn: () => Promise<T>, errorCtx?: { scopeKey?: string; slug?: string }) {
    const seq = ++actionSeqRef.current;
    setBusy(true);
    setFailureMessage("");
    try { return await fn(); } catch (error) {
      if (seq === actionSeqRef.current) showError(error, errorCtx);
    } finally {
      if (seq === actionSeqRef.current) setBusy(false);
    }
  }

  function change(form: SkillForm | IdentityForm | McpForm | TemplateForm) {
    if (!bridge || !draft || !("form" in draft)) return;
    const prevSlug = "slug" in draft.form ? draft.form.slug : "";
    const nextSlug = "slug" in form ? form.slug : "";
    if (nextSlug !== prevSlug) {
      setSlugConflictState((cur) => (cur && cur.slug !== nextSlug.trim() ? null : cur));
      setAutoRenamedFrom((cur) => (cur && cur.nextSlug !== nextSlug.trim() ? null : cur));
    }
    setDraft({ ...draft, form, canClaimPreloginDraft: undefined } as Draft);
    enqueueEdit("edit", form, showError);
  }

  const scopeKeyFor = (localId?: string) =>
    JSON.stringify([mode, account?.origin, account?.user?.id, localId]);

  const action = (method: string, value?: Record<string, unknown>) => {
    const submittedSlug = method === "preview" && typeof value?.slug === "string" ? value.slug.trim() : undefined;
    const submittedLocalId = draft && "localId" in draft ? draft.localId : initialLocalId;
    const errorCtx = submittedSlug ? { scopeKey: scopeKeyFor(submittedLocalId), slug: submittedSlug } : undefined;
    return run(async () => {
      if (!bridge) return;
      await editQueueRef.current.catch(() => undefined);

      const next = await bridge.invoke<Draft>(base + method, value).catch(error => {
        if (reviewOnly && method === "review") setDraft(undefined);
        throw error;
      });

      setSlugConflictState(null);
      if (method === "confirm" && next.remote?.review.result?.status === "PR_CREATED") {
        justSubmittedRef.current = true;
        setChangeNote("");
      }
      if (method === "new") {
        justSubmittedRef.current = false;
        setChangeNote("");
      }
      refreshed.current = next.remote?.review.id;
      setDraft(next);
    }, errorCtx);
  };
  const finishAndExit = () => void run(async () => {
    if (bridge && !reviewOnly) {
      await bridge.invoke<Draft>(base + "new").catch(() => undefined);
    }
    onFinishAndClose();
  });
  const chooseSkill = bridge?.chooseDirectory && (() => void run(async () => {
    const directory = await bridge.chooseDirectory?.({
      title: en ? "Choose folder containing SKILL.md" : "选择含 SKILL.md 的目录",
      createDirectory: false,
    });
    if (directory) setDraft(await bridge.invoke<SkillPublicationDraft>(base + "select", { directory }));
  }));
  const chooseTelegram = bridge?.chooseFile && account?.user && (() => {
    const owner = { origin: account.origin, accountId: account.user!.id };
    return void run(async () => {
      const picked = await bridge.chooseFile?.({
        title: en ? "Choose Telegram test-signed archive" : "选择 Telegram 试签归档",
        filters: [{ name: en ? "Archive" : "压缩归档", extensions: ["gz"] }],
      });
      if (picked?.length === 1) setDraft(await bridge.invoke<TelegramPublicationDraft>(base + "select", { path: picked[0], ...owner }));
    });
  });
  const result = review?.result;
  const draftUrl = (mode === "skill" || byId) && review && remote
    ? new URL("/market/submit?draft=" + encodeURIComponent(review.id), remote.origin).href : undefined;
  const resultLink = result && review ? publicationResultLink(result, review.repository) : undefined;
  const created = result?.status === "PR_CREATED";
  const pendingPR = result && !created;
  const heading = result
    ? !resultLink
      ? (en ? "Receipt Pending Verification" : "回执待核对")
      : created
        ? (contribution ? (en ? "Improvement PR Submitted to Author" : "已向原作者提交改进 PR") : (en ? "Submitted for Review" : "已提交审核"))
        : (en ? "Ready to Open PR" : "待创建 PR")
    : telegram
      ? (en ? "Review Telegram Private Draft" : "核对 Telegram 私稿")
      : contribution
        ? (en ? "Review Selected Contribution" : "核对选中的贡献")
        : (en ? "Review Redacted Files" : "核对送审文件");
  const skill = mode === "skill" ? draft as SkillPublicationDraft | undefined : undefined;
  const skillContribution = skillContributionMode ? draft as SkillContributionDraft | undefined : undefined;
  const fieldContribution = contribution && !skillContributionMode ? draft as FieldContributionDraft | undefined : undefined;
  const identity = mode === "identity" ? draft as IdentityPublicationDraft | undefined : undefined;
  const mcp = mode === "mcp" ? draft as McpPublicationDraft | undefined : undefined;
  const telegramDraft = telegram ? draft as TelegramPublicationDraft | undefined : undefined;
  const template = mode in templateLabels ? draft as TemplatePublicationDraft | undefined : undefined;
  const revision = isRevision(mode) ? draft as IdentityRevisionDraft | AuthorRevisionDraft | undefined : undefined;
  const draftKey = (_form: { slug: string }, localId?: string) => scopeKeyFor(localId);
  const revisedPurpose = mode === "identityRevision" || mode === "group_templateRevision" || mode === "secretary_templateRevision"
    ? revision?.selection?.changes.find(change => change.path.length === 1 && change.path[0] === "description")?.after : undefined;
  const contributedPurpose = mode === "identityContribution" || mode === "group_templateContribution" || mode === "secretary_templateContribution"
    ? fieldContribution?.selection?.changes.find(change => change.path.length === 1 && change.path[0] === "description")?.after : undefined;
  const mcpRevision = mode === "mcpRevision" ? draft as PublicationDraftView<AuthorRevisionDraft> | undefined : undefined;
  const mcpRevisionVersion = mcpRevision ? mcpRevision.version ?? "" : undefined;
  const mcpContribution = mode === "mcpContribution" ? draft as PublicationDraftView<FieldContributionDraft> | undefined : undefined;
  const mcpContributionVersion = mcpContribution ? mcpContribution.version ?? "" : undefined;
  const currentNewLocalId = draft && "localId" in draft ? draft.localId : initialLocalId;
  useEffect(() => {
    if (!reviewOnly && !contribution && !isRevision(mode) && currentNewLocalId && currentNewLocalId !== initialLocalId) {
      onLocalIdChange?.(currentNewLocalId);
    }
  }, [contribution, currentNewLocalId, initialLocalId, mode, onLocalIdChange, reviewOnly]);
  const matchedAdoptedForNew = !reviewOnly && !contribution && !isRevision(mode) && currentNewLocalId
    ? adoptedCopies.find(copy => copy.localId === currentNewLocalId)
    : undefined;
  const myLogin = account?.state === "logged-in" ? account.user?.github_login?.toLowerCase() : undefined;
  const matchedCatalogItem = matchedAdoptedForNew
    ? catalogItems.find(item => item.id === matchedAdoptedForNew.base.id)
    : undefined;
  const matchedOwnedByMe = Boolean(
    matchedCatalogItem && myLogin && matchedCatalogItem.owner_github && matchedCatalogItem.owner_github.toLowerCase() === myLogin,
  );
  const revisionResource = isRevision(mode) ? publicationType(mode) as FieldAction["resource"] : undefined;
  const contributionResource = fieldContribution ? publicationType(mode) as FieldAction["resource"] : undefined;
  const currentFormSlug = draft && "form" in draft && "slug" in draft.form ? draft.form.slug.trim() : "";
  const currentScopeKey = scopeKeyFor(currentNewLocalId);
  const slugConflict = Boolean(
    slugConflictState &&
      currentFormSlug &&
      slugConflictState.scopeKey === currentScopeKey &&
      slugConflictState.slug === currentFormSlug,
  );
  return <>
    {opaqueScenarioRef && !reviewOnly && !created && (
      <section className="market-pub-card" aria-label={en ? "Companion evaluation scenario receipt" : "前序试岗考题步骤回执"}>
        <h3 style={{ marginTop: 0 }}>
          {en
            ? `Evaluation scenario handled: ${opaqueScenarioRef.name ? `"${opaqueScenarioRef.name}"` : "Scenario"}`
            : `前序试岗考题已处理：${opaqueScenarioRef.name ? `《${opaqueScenarioRef.name}》` : "本次试岗考题"}`}
          {opaqueScenarioRef.version ? <> <small>v{opaqueScenarioRef.version}</small></> : null}
        </h3>
        <p className="market-pin" role="status">
          {opaqueScenarioRef.privateScenarioId
            ? (en ? "✓ Sealed to your private cloud scenario bank" : "✓ 已在评测侧封存至当前账号的云端私题库")
            : (en ? "✓ Local evaluation trial completed" : "✓ 已在评测侧完成本地试岗")}
          {opaqueScenarioRef.prNumber ? (en ? ` · Public scenario PR #${opaqueScenarioRef.prNumber}` : ` · 公开考题审核 PR #${opaqueScenarioRef.prNumber}`) : ""}
          {en ? "; this page submits only the template below without embedding scenario links." : "；本页仅提交下方模板本体，不会向模板包写入考题关联。"}
        </p>
      </section>
    )}
    {autoRenamedFrom && !remote && !reviewOnly && !contribution && !isRevision(mode) && (
      <Notice
        tone="info"
        title={en ? "Will publish as your standalone template (without overwriting the original author)" : "将作为您的独立新模板发布（不覆盖原作者）"}
        text={
          en
            ? `Adapted from "${autoRenamedFrom.origName}" (${autoRenamedFrom.origOwner}). Assigned a new unique resource ID "${autoRenamedFrom.nextSlug}" — preview and submit below.`
            : `该内容基于市场「${autoRenamedFrom.origName}」（原作者：${autoRenamedFrom.origOwner}）修改，已自动分配新的资源 ID「${autoRenamedFrom.nextSlug}」，直接点下方即可预览并提交审核。`
        }
      />
    )}
    {matchedAdoptedForNew && matchedOwnedByMe && !remote && (
      <Notice
        tone="info"
        title={en ? `You already published this template (v${matchedAdoptedForNew.base.version})` : `这是您已发布的模板（v${matchedAdoptedForNew.base.version}）`}
        text={
          en
            ? "To ship an update to your existing listing (with automatic version bump), click below. To publish separately, pick a new resource ID."
            : "如果是在原基础上迭代升级，点下方按钮直接更新已发布版本（自动升版本号）；若要另起炉灶，可直接改一个新资源 ID 作为全新模板发布。"
        }
      >
        <div className="market-actions" style={{ marginTop: 8 }}>
          <Button size="small" variant="primary" onClick={() => onSwitchToUpdate(matchedAdoptedForNew.localId)}>
            {en ? "Update my published version" : "更新我已发布的版本"}
          </Button>
        </div>
      </Notice>
    )}
    {owner && !sameAccount && <p role="status">{en ? "Sign in with the account that owns this draft to continue." : "请登录草稿所属的账号继续。"}</p>}
    {byId && sameAccount && account?.user && <form aria-label={en ? "Open Skill draft by ID" : "按稿号打开 Skill 草稿"} className="market-actions" onSubmit={event => {
      event.preventDefault();
      if (!busy && draftNumber.trim() && account.user) void action("open", { draftId: draftNumber.trim(), origin: account.origin, accountId: account.user.id });
    }}>
      <TextField label={en ? "Draft ID" : "草稿稿号"} value={draftNumber} onChange={setDraftNumber}/>
      <Button type="submit" size="small" disabled={busy || !draftNumber.trim()}>{en ? "Open Draft" : "打开草稿"}</Button>
    </form>}
    {draft?.canClaimPreloginDraft && sameAccount && <div className="market-actions">
      <Button size="small" disabled={busy} onClick={() => void action("claimPrelogin")}>{en ? "Claim pre-login draft" : "认领登录前草稿"}</Button>
    </div>}
    {contribution && draft?.reviewExpired && (
      <p role="status">
        {en
          ? "The previous contribution draft expired; your selected edits were preserved. Preview again and complete GitHub write authorization."
          : "原贡献草稿已过期，所选改动已保留。请重新预览并完成 GitHub 写授权。"}
      </p>
    )}
    {review && sameAccount && <section className={`market-pub-card${created ? " market-pub-card--success" : ""}`} aria-label={result ? (en ? "Submission result" : "提交结果") : (en ? "Submission preview" : "送审预览")}>
      <h3>{created && result?.pr_number ? (en ? `✓ ${heading} (PR #${result.pr_number})` : `✓ ${heading}（PR #${result.pr_number}）`) : heading}</h3>
      <p className="market-pin"><code>{review.item_id}</code> v{review.version} · {review.repository}</p>
      {draftUrl && <p className="market-pin">{en ? "Draft ID " : "稿号 "}<code>{review.id}</code></p>}
      {contribution && review.path && <p className="market-pin">{en ? "Target path " : "目标目录 "}<code>{review.path}</code></p>}
      {review.base && <p className="market-pin">{en ? "Sealed baseline " : "封存基线 "}v{review.base.version} · <code title={review.base.content_sha256}>{review.base.commit}</code></p>}
      {created && (
        <p className="market-pub-success-note">
          {contribution
            ? (en
              ? "Your improvement PR was sent to the original author. Once reviewed and merged, the original Market entry will upgrade cleanly without duplicates."
              : "改进建议 PR 已提交给原作者。等待原作者审核并合入后，原市场条目会自动升级版本，不会在市场多出重复条目。")
            : (en
              ? "A Market review PR has been opened. It will appear in the public catalog after review and merge. Track progress on GitHub below."
              : "已为你提交市场审核 PR。审核通过并合入后才会正式上架出现在市场列表中，你可以点击下方按钮在 GitHub 查看审核进度。")}
        </p>
      )}
      {created && opaqueScenarioRef && (opaqueScenarioRef.privateScenarioId || opaqueScenarioRef.prNumber) && (
        <div className="market-pin" role="status" style={{ marginTop: 6 }}>
          {opaqueScenarioRef.privateScenarioId && (
            <div>
              {en
                ? <>✓ Companion scenario sealed to private cloud bank (ID: <code>{opaqueScenarioRef.privateScenarioId.slice(0, 8)}</code>)</>
                : <>✓ 关联试岗考题已封存至云端私题库（ID: <code>{opaqueScenarioRef.privateScenarioId.slice(0, 8)}</code>）</>}
            </div>
          )}
          {opaqueScenarioRef.prNumber && (
            <div>
              {en
                ? <>✓ Companion public scenario PR: <strong>PR #{opaqueScenarioRef.prNumber}</strong>{" "}</>
                : <>✓ 关联公开考题审核 PR：<strong>PR #{opaqueScenarioRef.prNumber}</strong>{" "}</>}
              {opaqueScenarioRef.prUrl && bridge?.openExternal && (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => void bridge.openExternal?.(opaqueScenarioRef.prUrl!)}
                >
                  {en ? "View Scenario PR" : "查看公开考题 PR"}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {result ? <>
        {pendingPR && resultLink && (
          <p className="market-pin">
            {en ? "Branch pushed to " : "分支已推送至 "}<code>{result.forkRepo}</code> · <code>{result.branch}</code>
          </p>
        )}
        {!resultLink && (
          <p className="market-issue" role="alert">
            {en ? "Server has not returned a verifiable GitHub link yet. Reload the draft." : "服务端尚未返回可核对的 GitHub 链接，请读回草稿。"}
          </p>
        )}
      </> : <>
        <ReviewFiles review={review} en={en}/>
        {!!review.issues?.length && <ul className="market-issue">{review.issues.map((issue, index) => <li key={index}>
          <code>{issue.path}</code> {issue.message}
        </li>)}</ul>}
      </>}
      {!created && authorization && <p role="status">{authText[authorization]}</p>}
      {!reviewOnly && !result && (
        <TextField
          label={en ? "Change Note (optional, included in PR description and commit)" : "本次改动说明（选填，将写入 PR 描述与提交记录）"}
          value={changeNote}
          maxLength={400}
          hint={`${changeNote.length} / 400`}
          onChange={(next) => setChangeNote(next.slice(0, 400))}
          placeholder={contribution || revision
            ? (en ? "One sentence explaining what changed and why (auto-generated if blank)" : "用一句话说明这次改了什么、为什么改（不填则自动根据改动内容生成）")
            : (en ? "Optional note for reviewers (defaults to the summary above)" : "可补充给审稿人的备注（不填则自动使用上方的用途说明）")}
        />
      )}
      <div className="market-actions">
        {created && !reviewOnly && (
          <Button variant="primary" busy={busy} disabled={busy} onClick={finishAndExit}>
            {en ? `Done & ${returnLabel || "Return"}` : `完成并${returnLabel || "返回"}`}
          </Button>
        )}
        {result && resultLink && (
          <Button variant={pendingPR ? "primary" : undefined} disabled={busy || !bridge?.openExternal}
            onClick={() => void run(async () => { await bridge?.openExternal?.(resultLink); })}>
            {created
              ? (en ? `View PR #${result.pr_number} on GitHub` : `在 GitHub 查看 PR #${result.pr_number}`)
              : (en ? "Compare & Open PR on GitHub" : "在 GitHub 比较并创建 PR")}
          </Button>
        )}
        {pendingPR && resultLink && navigator.clipboard && (
          <Button size="small" variant="quiet" disabled={busy} onClick={() => void run(async () => {
            await navigator.clipboard.writeText(resultLink);
            setCopiedLink(resultLink);
          })}>{copiedLink === resultLink ? (en ? "Copied compare URL" : "已复制比较链接") : (en ? "Copy compare URL" : "复制比较链接")}</Button>
        )}
        {!created && authorization && authorization !== "ready" && <Button variant="primary" busy={busy}
          disabled={busy || !!review.issues?.length} onClick={() => void action("authorize")}>
          {authorization === "required"
            ? (en ? "Authorize GitHub Repository Write" : "授权 GitHub 仓库写入")
            : (en ? "Re-authorize GitHub Repository Write" : "重新授权 GitHub 仓库写入")}
        </Button>}
        {!reviewOnly && (!result || contribution && pendingPR) && <Button variant="primary" busy={busy}
          disabled={busy || !!review.issues?.length || (contribution && authorization !== "ready")}
          onClick={() => void action("confirm", changeNote.trim() ? { changeNote: changeNote.trim() } : undefined)}>
          {pendingPR
            ? (en ? "Confirm & Verify PR" : "确认并核对 PR")
            : contribution
              ? (en ? "Submit Improvement PR" : "确认提交改进 PR")
              : (en ? "Confirm & Submit for Review" : "确认并提交审核")}
        </Button>}
        {!created && <Button variant="quiet" disabled={busy} onClick={() => void action("review")}>{en ? "Reload Draft" : "读回草稿"}</Button>}
        {draftUrl && bridge?.openExternal && <Button variant="quiet" disabled={busy} onClick={() => void run(async () => {
          await bridge.openExternal?.(draftUrl);
        })}>{en ? "Open Draft in Browser" : "在网页打开草稿"}</Button>}
        {!contribution && remote && review.kind === "submissions" && <PublicationDownloadButton
          bridge={bridge} method={base + "saveFiles"} busy={busy} run={run} en={en}
          binding={{ origin: remote.origin, accountId: remote.accountId, draftId: review.id }} onSaved={setDownload}/>}
        {!reviewOnly && <Button variant="quiet" disabled={busy} onClick={() => void action(result ? "new" : "editAgain")}>
          {result
            ? (contribution
              ? (en ? "Propose another improvement" : "继续提另一份改进")
              : revision
                ? (en ? "Update another item" : "继续更新另一个")
                : (en ? "Publish another item" : "继续发布另一个"))
            : (en ? "Back to Edit" : "返回编辑")}
        </Button>}
      </div>
      {savedFiles && <p className="market-pin" role="status">
        {en
          ? <>Saved {savedFiles.fileCount} draft file(s) to <code>{savedFiles.directory}</code></>
          : <>已保存 {savedFiles.fileCount} 件草稿原件至 <code>{savedFiles.directory}</code></>}
      </p>}
    </section>}
    {telegramDraft && !remote && <section aria-label={en ? "Telegram self-signed test" : "Telegram 本人试签"}>
      <p>{en ? "Select a .tar.gz archive with the signature file in the same folder. Preview is saved as a private draft under your account." : "选择 .tar.gz 归档，并将试签文件放在归档同一目录。预览保存在当前账号的私稿中。"}</p>
      {telegramDraft.selected && <p className="market-pin">Telegram {telegramDraft.selected.version} · {telegramDraft.selected.target}</p>}
      <div className="market-actions">
        <Button disabled={busy || !sameAccount || !chooseTelegram} onClick={chooseTelegram}>{en ? "Choose Telegram Archive" : "选择 Telegram 试签归档"}</Button>
        <Button variant="primary" busy={busy} disabled={busy || !sameAccount || !telegramDraft.selected}
          onClick={() => void action("preview")}>{en ? "Preview Private Draft" : "预览私稿"}</Button>
      </div>
    </section>}
    {skill && !remote && <SkillPublicationForm draft={skill} sources={sources} taxonomy={taxonomy} busy={busy} signedIn={sameAccount} slugConflict={slugConflict}
      draftKey={draftKey(skill.form, skill.localId)}
      onSelectLocal={localId => { onLocalIdChange?.(localId); void action("select", { localId }); }}
      onSelect={chooseSkill} onChange={change} onPreview={() => void action("preview", {
        ...skill.form,
        license: skill.form.license || (taxonomy?.allowedLicenses.includes("MIT") ? "MIT" : taxonomy?.allowedLicenses[0] ?? "MIT"),
      })}/>}
    {skillContribution && !remote && (
      skillContribution.selection && !repickingDiff ? (
        <div className="market-pub-form">
          <div className="market-actions" style={{ marginTop: 0 }}>
            <Button size="small" variant="quiet" disabled={busy} onClick={() => setRepickingDiff(true)}>
              {en ? "Choose a different Skill copy or edits" : "重新选择本机 Skill 副本或改动"}
            </Button>
          </div>
          <SkillContributionForm draft={skillContribution} busy={busy} signedIn={sameAccount}
            edit={{
              onVersion: version => {
                setDraft({ ...skillContribution, version, canClaimPreloginDraft: undefined });
                enqueueEdit("editVersion", { version }, showError);
              },
              onPreview: () => void action("preview", skillContribution.version === undefined ? undefined : { version: skillContribution.version }),
            }}/>
        </div>
      ) : (
        <section className="market-pub-card" aria-label={en ? "Select Skill copy to update" : "选择要更新的 Skill 副本"}>
          <h3>{en ? "Select a local Skill copy and pick changes" : "选择本机已关联 Skill 并勾选改动"}</h3>
          {adoptedCopies.length === 0 ? (
            <p className="market-field-note">
              {en
                ? "No Market-installed Skill copies found locally. If you are the author publishing a new version, switch to Publish New with the same resource ID and a higher version."
                : "本机暂未找到已从市场安装的 Skill 副本。若你是作者要发新版，可以直接切回「首次发布」，使用相同资源 ID 并调高版本号提交。"}
            </p>
          ) : (
            <>
              <SelectField
                label={en ? "Select local Skill copy" : "选择本机 Skill 副本"}
                disabled={busy}
                value={pickedRevisionCopy}
                options={[
                  { value: "", label: en ? "Choose a Skill copy to update…" : "请选择要更新的 Skill 副本…", disabled: true },
                  ...adoptedCopies.map(copy => ({
                    value: copy.localId,
                    label: `${copy.name?.trim() || (en ? `${modes[publicationType(mode)]} copy` : `${modes[publicationType(mode)]} 副本`)} (v${copy.base.version})`,
                  })),
                ]}
                onChange={setPickedRevisionCopy}
              />
              {pickedRevisionCopy && (
                <MarketSkillLifecycle
                  key={pickedRevisionCopy}
                  inline
                  action={{ mode: "contribution", localId: pickedRevisionCopy }}
                  onBusy={setBusy}
                  onContribution={() => {
                    setRepickingDiff(false);
                    void load();
                  }}
                />
              )}
            </>
          )}
        </section>
      )
    )}
    {identity && !remote && <IdentityPublicationForm draft={identity} sources={sources} taxonomy={taxonomy} busy={busy} signedIn={sameAccount} slugConflict={slugConflict}
      draftKey={draftKey(identity.form, identity.localId)} publishedPin={publishedPin?.("identity_template", identity.form.slug)}
      onSelect={localId => { onLocalIdChange?.(localId); void action("select", { localId }); }}
      onVerifyTools={localId => void run(async () => {
        if (!bridge) return;
        await editQueueRef.current.catch(() => undefined);
        const currentForm = identity.form;
        const selected = await bridge.invoke<IdentityPublicationDraft>(base + "select", { localId });
        const mergedForm: IdentityForm = { ...currentForm, tools: selected.form.tools };
        const saved = await bridge.invoke<Draft>(base + "edit", mergedForm);
        setDraft(saved);
      })}
      onChange={change} onPreview={() => void action("preview", {
        ...identity.form,
        license: identity.form.license || (taxonomy?.allowedLicenses.includes("MIT") ? "MIT" : taxonomy?.allowedLicenses[0] ?? "MIT"),
      })}/>}
    {mcp && !remote && <McpPublicationForm draft={mcp} sources={sources} taxonomy={taxonomy} busy={busy} signedIn={sameAccount} slugConflict={slugConflict}
      draftKey={draftKey(mcp.form, mcp.localId)}
      onSelect={localId => { onLocalIdChange?.(localId); void action("select", { localId }); }} onChange={change} onPreview={() => void action("preview", {
        ...mcp.form,
        license: mcp.form.license || (taxonomy?.allowedLicenses.includes("MIT") ? "MIT" : taxonomy?.allowedLicenses[0] ?? "MIT"),
      })}
      onInspect={input => run(async () => bridge?.invoke<McpPublicationInspection>(base + "inspect", input))}/>}
    {template && !remote && <TemplatePublicationForm draft={template} sources={sources} identities={identities} taxonomy={taxonomy} slugConflict={slugConflict}
      draftKey={draftKey(template.form, template.localId)} publishedPin={template.form.type === "provider_preset"
        ? undefined : publishedPin?.(template.form.type, template.form.slug)}
      busy={busy} signedIn={sameAccount} onSelect={localId => { onLocalIdChange?.(localId); void action("select", { localId }); }} onChange={change}
      onPreview={() => void action("preview", {
        ...template.form,
        license: template.form.license || (taxonomy?.allowedLicenses.includes("MIT") ? "MIT" : taxonomy?.allowedLicenses[0] ?? "MIT"),
      })} onReload={() => void load()}/>}
    {fieldContribution && !remote && (fieldContribution.selection && !repickingDiff ? (
      <section className="market-pub-card" aria-label={en ? "Selected improvement" : "待提交改进建议"}>
        <h3>{en ? "Selected Improvements for Original Author" : "已选定向原作者提交的改进内容"}</h3>
        <p className="market-pin">
          <code>{fieldContribution.selection.market_id}</code> · {en ? "Local copy " : "本机副本 "}<code>{fieldContribution.selection.local_id}</code>
          {(en ? " · Base v" : " · 基于 v") + fieldContribution.selection.base.version}
        </p>
        <ul>{fieldContribution.selection.changes.map(({ path }) => <li key={JSON.stringify(path)}><code>{path.join(".")}</code></li>)}</ul>
        {typeof contributedPurpose === "string" && (
          <section className="market-purpose-preview" aria-label={en ? "Contribution draft preview (unpublished)" : "贡献草稿预览（未发布）"}>
            <h3>{en ? "What you can delegate to it" : PURPOSE_LABEL}</h3><p className="market-purpose-text">{templatePurpose(contributedPurpose).text}</p>
          </section>
        )}
        {mcpContribution && <TextField label={en ? "Suggested new version (higher than current)" : "建议的新版本号（高于当前版本）"} value={mcpContribution.version ?? ""} onChange={version => {
          setDraft({ ...mcpContribution, version, canClaimPreloginDraft: undefined });
          enqueueEdit("editVersion", { version }, showError);
        }}/>}
        <div className="market-pub-footer">
          <p className="market-pub-license-note">
            {!sameAccount
              ? (en ? "Sign in with GitHub above to preview redacted improvements." : "请先在上方完成 GitHub 登录，再预览脱敏改进内容。")
              : (en ? "After previewing, you will grant a one-time GitHub write authorization to open a PR against the original listing (no duplicate created)." : "预览后将引导你完成一次 GitHub 仓库写入授权，并以你的账号向原条目发起 PR（不会新增重复市场条目）。")}
          </p>
          <div className="market-actions" style={{ marginTop: 0 }}>
            <Button size="small" variant="quiet" disabled={busy} onClick={() => setRepickingDiff(true)}>{en ? "Reselect Changes" : "重新选取改动"}</Button>
            <Button variant="primary" busy={busy} disabled={busy || !sameAccount || mcpContributionVersion === ""}
              onClick={() => void action("preview", mcpContributionVersion === undefined ? undefined : { version: mcpContributionVersion })}>
              {en ? "Preview Redacted Improvements" : "预览脱敏改进内容"}
            </Button>
          </div>
        </div>
      </section>
    ) : (
      <section className="market-pub-card" aria-label={en ? "Choose Market copy to improve" : "选择要改进的市场副本"}>
        <h3>{en ? "Select an installed Market copy and pick changes" : "选择已安装的市场副本并勾选改动"}</h3>
        {adoptedCopies.length === 0 ? (
          <p className="market-field-note">
            {en
              ? `No Market-installed ${modes[publicationType(mode)]} copies found locally. You can switch above to publish your own standalone template.`
              : `本机暂未找到已从市场安装的${modes[publicationType(mode)]}副本。你也可以切换上方卡片，直接发布为你的独立新模板。`}
          </p>
        ) : (
          <>
            <SelectField
              label={en ? `Select ${modes[publicationType(mode)]} copy to improve` : `选择要改进的${modes[publicationType(mode)]}副本`}
              disabled={busy}
              value={pickedRevisionCopy}
              options={[
                { value: "", label: en ? `Choose a ${modes[publicationType(mode)]} copy…` : `请选择要向原作者提改进的${modes[publicationType(mode)]}副本…`, disabled: true },
                ...adoptedCopies.map(copy => ({
                  value: copy.localId,
                  label: `${copy.name || copy.base.id} · ${copy.localId} (v${copy.base.version})`,
                })),
              ]}
              onChange={next => { setPickedRevisionCopy(next); onLocalIdChange?.(next); }}
            />
            {pickedRevisionCopy && contributionResource && (
              <MarketFieldLifecycle
                key={contributionResource + ":contribution:" + pickedRevisionCopy}
                inline
                stageMode="contribution"
                action={{ mode: "contribution", resource: contributionResource, localId: pickedRevisionCopy }}
                onBusy={setBusy}
                onAuthorRevision={() => {
                  setRepickingDiff(false);
                  void load();
                }}
              />
            )}
          </>
        )}
      </section>
    ))}
    {revision && !remote && (revision.selection && !repickingDiff ? (
      <section className="market-pub-card" aria-label={en ? "Pending update" : "待送审更新"}>
        <h3>{en ? "Selected Updates" : "已选定更新内容"}</h3>
        <p className="market-pin">
          <code>{revision.selection.market_id}</code> · {en ? "Local copy " : "本机副本 "}<code>{revision.selection.local_id}</code>
          {(en ? " · Base v" : " · 基于 v") + revision.selection.base.version}
        </p>
        <ul>{revision.selection.changes.map(({ path }) => <li key={JSON.stringify(path)}><code>{path.join(".")}</code></li>)}</ul>
        {typeof revisedPurpose === "string" && (
          <section className="market-purpose-preview" aria-label={en ? "Author draft preview (unpublished)" : "作者草稿预览（未发布）"}>
            <h3>{en ? "What you can delegate to it" : PURPOSE_LABEL}</h3><p className="market-purpose-text">{templatePurpose(revisedPurpose).text}</p>
          </section>
        )}
        {mcpRevision && <TextField label={en ? "New version (higher than current)" : "新版本号（高于当前版本）"} value={mcpRevision.version ?? ""} onChange={version => {
          setDraft({ ...mcpRevision, version, canClaimPreloginDraft: undefined });
          enqueueEdit("editVersion", { version }, showError);
        }}/>}
        <div className="market-pub-footer">
          <p className="market-pub-license-note">
            {!sameAccount
              ? (en ? "Sign in with GitHub above to preview redacted updates." : "请先在上方完成 GitHub 登录，再预览脱敏更新内容。")
              : (en ? "The server automatically bumps the version from your previous release and opens a review PR." : "服务端将自动基于原版本递增版本号并生成审核 PR。")}
          </p>
          <div className="market-actions" style={{ marginTop: 0 }}>
            <Button size="small" variant="quiet" disabled={busy} onClick={() => setRepickingDiff(true)}>{en ? "Reselect Changes" : "重新选取改动"}</Button>
            <Button variant="primary" busy={busy} disabled={busy || !sameAccount || mcpRevisionVersion === ""}
              onClick={() => void action("preview", mcpRevisionVersion === undefined ? undefined : { version: mcpRevisionVersion })}>
              {en ? "Preview Redacted Update" : "预览脱敏更新内容"}
            </Button>
          </div>
        </div>
      </section>
    ) : (
      <section className="market-pub-card" aria-label={en ? "Choose local copy to update" : "选择要更新的本机副本"}>
        <h3>{en ? "Select your published local copy and pick changes" : "选择本机已发布副本并勾选改动"}</h3>
        {adoptedCopies.length === 0 ? (
          <p className="market-field-note">
            {en
              ? `No Market-linked ${modes[publicationType(mode)]} copies found locally. Install the release first, or publish as a new listing.`
              : `本机暂未找到已关联市场的${modes[publicationType(mode)]}副本。请先从市场安装对应版本，或在「首次发布」中作为全新资源发布。`}
          </p>
        ) : (
          <>
            <SelectField
              label={en ? `Select local ${modes[publicationType(mode)]} copy` : `选择本机${modes[publicationType(mode)]}副本`}
              disabled={busy}
              value={pickedRevisionCopy}
              options={[
                { value: "", label: en ? `Choose a ${modes[publicationType(mode)]} copy to update…` : `请选择要更新的${modes[publicationType(mode)]}副本…`, disabled: true },
                ...adoptedCopies.map(copy => ({
                  value: copy.localId,
                  label: `${copy.name || copy.base.id} · ${copy.localId} (v${copy.base.version})`,
                })),
              ]}
              onChange={setPickedRevisionCopy}
            />
            {pickedRevisionCopy && revisionResource && (
              <MarketFieldLifecycle
                key={revisionResource + ":" + pickedRevisionCopy}
                inline
                action={{ mode: "contribution", resource: revisionResource, localId: pickedRevisionCopy }}
                onBusy={setBusy}
                onAuthorRevision={() => {
                  setRepickingDiff(false);
                  void load();
                }}
              />
            )}
          </>
        )}
      </section>
    ))}
    {(!account || (reviewOnly || !contribution && !isRevision(mode) && account.state === "logged-in" && !taxonomy)) && failureMessage &&
      <Button size="small" onClick={() => void load()}>{en ? "Retry Connection" : "重试连接"}</Button>}
  </>;
}
