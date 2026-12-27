import { Button, StatusBadge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { PluginVerifyResult } from "../plugin-inventory.js";

export interface PluginVerifyCardProps {
  result: PluginVerifyResult;
  onTrustPublisher?: (pluginId: string) => void;
  onOpenMarket?: (pluginId?: string) => void;
}

function actionLabel(action: PluginVerifyResult["action"], en: boolean): string {
  switch (action) {
    case "install":
      return en ? "New install" : "全新安装";
    case "upgrade":
      return en ? "Upgrade" : "升级版本";
    case "reinstall":
      return en ? "Reinstall" : "重新安装";
    case "downgrade-blocked":
      return en ? "Downgrade blocked" : "已阻止降级";
    default:
      return en ? "Unknown" : "待判定";
  }
}

function trustStatusLabel(status: PluginVerifyResult["trustStatus"], en: boolean): string {
  switch (status) {
    case "official":
      return en ? "Official Hikoo key" : "官方签名公钥";
    case "trusted":
      return en ? "Trusted third-party key" : "已信任的第三方公钥";
    case "untrusted":
      return en ? "Publisher not yet trusted" : "发布者公钥尚未信任";
    case "official-key-missing":
      return en ? "Official key not configured" : "未配置官方验证公钥";
    default:
      return en ? "Unknown" : "未知";
  }
}

function digestStatusLabel(status: PluginVerifyResult["digestStatus"], en: boolean): string {
  switch (status) {
    case "matched":
      return en ? "SHA-256 matched" : "SHA-256 一致";
    case "pending-download":
      return en ? "Verified after download" : "下载后实时校验";
    case "mismatch":
      return en ? "SHA-256 mismatch" : "SHA-256 不匹配";
    case "unreadable":
      return en ? "Archive unreadable" : "无法读取归档文件";
    default:
      return en ? "Skipped" : "已跳过";
  }
}

function signatureSourceLabel(source: PluginVerifyResult["signatureSource"], en: boolean): string {
  switch (source) {
    case "sibling":
      return en ? "sibling file" : "同目录文件";
    case "file":
      return en ? "selected file" : "指定文件";
    case "inline":
      return en ? "pasted JSON" : "粘贴 JSON";
    default:
      return "";
  }
}

function ed25519StatusLabel(result: PluginVerifyResult, en: boolean): string {
  if (result.signatureValid) return en ? "Valid" : "有效";
  if (result.signatureMissing) return en ? "Missing signature" : "缺少签名文件";
  if (result.trustStatus === "untrusted") return en ? "Pending trusted key" : "待信任公钥后验证";
  if (result.trustStatus === "official-key-missing") {
    return en ? "Official key missing (cannot verify)" : "未配置官方公钥，尚无法验证";
  }
  return en ? "Invalid" : "无效";
}

function localizeVerifyIssue(raw: string, isCommunity: boolean, en: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (en) return trimmed;
  if (/^Release signature is missing\.?$/i.test(trimmed)) {
    return "缺少发布签名文件（.signature.json），无法校验归档完整性。";
  }
  if (/^No (?:trusted|approved) publisher key/i.test(trimmed) || /publisher.*not trusted/i.test(trimmed)) {
    return isCommunity
      ? "社区插件（community.*）不支持通过离线信任公钥安装，请前往在线「发现」市场审查发布者后安装。"
      : "尚未信任该发布者的 Ed25519 公钥，请先添加信任公钥后自动复验。";
  }
  if (/^Community plugins cannot be installed offline/i.test(trimmed)) {
    return "社区插件（community.*）受安全策略限制，不支持离线包安装，请前往在线「发现」市场安装。";
  }
  if (/Install this plugin through Market of AI/i.test(trimmed)) {
    return "该插件需经由市场受控隔离策略运行（如社区插件或第三方 AI 引擎适配器），不支持离线安装，请前往在线「发现」市场安装。";
  }
  if (/^Archive SHA-256 mismatch/i.test(trimmed)) {
    return "归档文件 SHA-256 摘要与签名声明不一致。";
  }
  if (/^Downgrade blocked/i.test(trimmed)) {
    return "已阻止降级：安装包版本低于本机当前运行版本。";
  }
  return trimmed;
}

export function PluginVerifyCard({ result, onTrustPublisher, onOpenMarket }: PluginVerifyCardProps) {
  const en = useUiLocale().startsWith("en");
  const sig = result.signature;
  const isCommunityPlugin = Boolean(sig?.pluginId.startsWith("community."));
  const requiresMarket = Boolean(result.requiresMarket);
  const needsTrust = !requiresMarket && result.trustStatus === "untrusted" && Boolean(sig?.pluginId);
  const localizedIssues = Array.from(
    new Set(
      [
        ...(result.signatureMissing
          ? [en ? "Release signature is missing." : "缺少发布签名文件（.signature.json），无法校验归档完整性。"]
          : []),
        ...(result.signatureError ? [localizeVerifyIssue(result.signatureError, isCommunityPlugin, en)] : []),
        ...(result.reason ? [localizeVerifyIssue(result.reason, isCommunityPlugin, en)] : []),
        ...result.reasons.map((reason) => localizeVerifyIssue(reason, isCommunityPlugin, en)),
      ].filter(Boolean),
    ),
  );

  return (
    <section
      className={`market-verify-card${result.ok ? " is-ok" : " is-fail"}`}
      aria-label={en ? "Verification report" : "签名与完整性校验报告"}
      data-verify-ok={result.ok ? "true" : "false"}
    >
      <div className="market-verify-head">
        <strong>{en ? "Verification report" : "签名与完整性校验结果"}</strong>
        <StatusBadge tone={result.ok ? "ok" : "error"}>
          {result.ok ? (en ? "Verified · Ready" : "校验通过 · 可安装") : (en ? "Blocked" : "未通过校验")}
        </StatusBadge>
      </div>

      <dl className="market-adopted-detail-meta market-verify-meta">
        <dt>{en ? "Archive source" : "安装包来源"}</dt>
        <dd>
          {result.sourceKind === "local"
            ? (en ? "Local archive" : "本地归档文件")
            : result.sourceKind === "https"
              ? "HTTPS URL"
              : (en ? "Invalid source" : "无效来源")}
          {result.sourceError ? ` · ${result.sourceError}` : ""}
        </dd>

        {sig && (
          <>
            <dt>{en ? "Plugin & release" : "插件与版本"}</dt>
            <dd className="market-num">
              <code>{sig.pluginId}</code> · v{sig.version} · {sig.target}
            </dd>
          </>
        )}

        {result.action && (
          <>
            <dt>{en ? "Operation" : "安装动作"}</dt>
            <dd>
              {actionLabel(result.action, en)}
              {result.activeVersion ? (
                <span className="market-num">
                  {" "}
                  ({en ? `current v${result.activeVersion}` : `本机当前 v${result.activeVersion}`})
                </span>
              ) : null}
            </dd>
          </>
        )}

        {result.targetCompatible !== undefined && (
          <>
            <dt>{en ? "Platform compatibility" : "平台兼容"}</dt>
            <dd>
              {result.targetCompatible
                ? (en ? "Compatible with this device" : "与当前设备兼容")
                : (en ? "Incompatible platform target" : "与当前平台不兼容")}
            </dd>
          </>
        )}

        {result.trustStatus && (
          <>
            <dt>{en ? "Publisher trust" : "发布者信任"}</dt>
            <dd>
              {trustStatusLabel(result.trustStatus, en)}
              {result.publisherFingerprint && (
                <>
                  {" · "}
                  <code>{result.publisherFingerprint}</code>
                </>
              )}
            </dd>
          </>
        )}

        {(result.signatureValid !== undefined || result.signatureMissing) && (
          <>
            <dt>{en ? "Ed25519 signature" : "Ed25519 签名"}</dt>
            <dd>
              {ed25519StatusLabel(result, en)}
              {result.signatureSource ? ` (${signatureSourceLabel(result.signatureSource, en)})` : ""}
            </dd>
          </>
        )}

        <dt>{en ? "Archive digest" : "文件摘要校验"}</dt>
        <dd>
          {digestStatusLabel(result.digestStatus, en)}
          {result.digestError ? ` · ${result.digestError}` : ""}
        </dd>

        {sig?.sha256 && (
          <>
            <dt>{en ? "Declared SHA-256" : "签名声明 SHA-256"}</dt>
            <dd><code>{sig.sha256}</code></dd>
          </>
        )}
      </dl>

      {(requiresMarket || (needsTrust && isCommunityPlugin)) && (
        <div className="market-verify-trust-cta" role="status">
          <span>
            {sig && isCommunityPlugin
              ? (en
                  ? `Community plugin “${sig.pluginId}” cannot be trusted or installed offline. Review its publisher key and install from Discover.`
                  : `社区插件「${sig.pluginId}」受安全策略限制，不支持离线信任公钥与离线导入；请前往在线「发现」市场审查发布者公钥后安装。`)
              : sig
                ? (en
                    ? `Plugin “${sig.pluginId}” requires Market-approved isolation (such as third-party engine adapters) and cannot be installed offline. Install it from Discover instead.`
                    : `插件「${sig.pluginId}」需在市场批准的隔离策略下运行（如第三方 AI 引擎适配器），不支持离线安装；请前往在线「发现」市场安装。`)
                : (en
                    ? "This plugin requires Market-approved isolation and cannot be installed offline. Install it from Discover instead."
                    : "该插件需在市场批准的隔离策略下运行，不支持离线安装；请前往在线「发现」市场安装。")}
          </span>
          {onOpenMarket && (
            <Button
              size="small"
              variant="primary"
              data-action="verify-open-market"
              onClick={() => onOpenMarket(sig?.pluginId)}
            >
              {en ? "Install from Discover →" : "前往发现市场安装 →"}
            </Button>
          )}
        </div>
      )}

      {needsTrust && !isCommunityPlugin && onTrustPublisher && sig && (
        <div className="market-verify-trust-cta" role="status">
          <span>
            {en
              ? `Trust the Ed25519 public key for “${sig.pluginId}” first, then return here to auto re-verify.`
              : `尚未信任「${sig.pluginId}」的发布者公钥；添加信任后将自动返回此处复验。`}
          </span>
          <Button
            size="small"
            variant="primary"
            data-action="verify-open-trust"
            onClick={() => onTrustPublisher(sig.pluginId)}
          >
            {en ? "Trust publisher key →" : "前往信任此发布者公钥 →"}
          </Button>
        </div>
      )}

      {!result.ok && localizedIssues.length > 0 && (
        <div className="market-issue" role="alert">
          <strong>{en ? "Issues preventing installation:" : "阻止安装的原因："}</strong>
          <ul>
            {localizedIssues.map((reason, idx) => (
              <li key={idx}>{reason}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
