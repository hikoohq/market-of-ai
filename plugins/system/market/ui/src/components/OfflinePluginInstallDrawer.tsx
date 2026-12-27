import { useCallback, useEffect, useRef, useState } from "react";
import {
  Button,
  Drawer,
  Field,
  PaperSegmented,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { errorText } from "../identity-model.js";
import {
  isOfflineVerifyInstallable,
  isRequiresMarketError,
  type PluginVerifyResult,
} from "../plugin-inventory.js";
import { PluginVerifyCard } from "./PluginVerifyCard.js";

export interface OfflinePluginInstallDrawerProps {
  open: boolean;
  reverifyToken: number;
  onClose: () => void;
  onInstalled: (pluginId?: string) => Promise<void> | void;
  onRequestTrustPublisher: (pluginId: string) => void;
  onOpenMarket?: (pluginId?: string) => void;
}

type SignatureMode = "sibling" | "file" | "inline";

export function OfflinePluginInstallDrawer({
  open,
  reverifyToken,
  onClose,
  onInstalled,
  onRequestTrustPublisher,
  onOpenMarket,
}: OfflinePluginInstallDrawerProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  const [source, setSource] = useState("");
  const [sigMode, setSigMode] = useState<SignatureMode>("sibling");
  const [signaturePath, setSignaturePath] = useState("");
  const [signatureJson, setSignatureJson] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [verifyResult, setVerifyResult] = useState<PluginVerifyResult | null>(null);
  const [formError, setFormError] = useState("");
  const [marketRequiredPluginId, setMarketRequiredPluginId] = useState<string | null>(null);
  const lastReverifyRef = useRef(reverifyToken);
  const verifySeqRef = useRef(0);
  const inputSnapshot = JSON.stringify([source.trim(), sigMode, signaturePath.trim(), signatureJson.trim()]);
  const inputSnapshotRef = useRef(inputSnapshot);
  inputSnapshotRef.current = inputSnapshot;

  const busy = verifying || installing;

  const resetVerify = useCallback(() => {
    verifySeqRef.current += 1;
    setVerifying(false);
    setVerifyResult(null);
    setFormError("");
    setMarketRequiredPluginId(null);
  }, []);

  const runVerify = useCallback(async () => {
    if (!bridge || !source.trim()) {
      setFormError(en ? "Specify a local .tar.gz path or HTTPS release URL." : "请输入本地 .tar.gz 归档路径或 HTTPS 发布地址。");
      return;
    }
    const params: Record<string, unknown> = { source: source.trim() };
    if (sigMode === "file") {
      if (!signaturePath.trim()) {
        setFormError(en ? "Choose or enter the .signature.json file path." : "请选择或填写 .signature.json 签名文件路径。");
        return;
      }
      params.signaturePath = signaturePath.trim();
    } else if (sigMode === "inline") {
      if (!signatureJson.trim()) {
        setFormError(en ? "Paste the release signature JSON." : "请粘贴签名 JSON 内容。");
        return;
      }
      try {
        params.signature = JSON.parse(signatureJson.trim());
      } catch {
        setFormError(en ? "Signature JSON could not be parsed." : "签名 JSON 格式无效，无法解析。");
        return;
      }
    }

    const seq = ++verifySeqRef.current;
    const expectedSnapshot = inputSnapshotRef.current;
    setVerifying(true);
    setFormError("");
    setMarketRequiredPluginId(null);
    try {
      const next = await bridge.invoke<PluginVerifyResult>("throne.plugins.verify", params);
      if (seq !== verifySeqRef.current || expectedSnapshot !== inputSnapshotRef.current) return;
      setVerifyResult(next);
    } catch (failure) {
      if (seq !== verifySeqRef.current || expectedSnapshot !== inputSnapshotRef.current) return;
      setVerifyResult(null);
      setFormError(errorText(failure));
    } finally {
      if (seq === verifySeqRef.current) {
        setVerifying(false);
      }
    }
  }, [bridge, en, sigMode, signatureJson, signaturePath, source]);

  useEffect(() => {
    if (!open || reverifyToken === lastReverifyRef.current) return;
    lastReverifyRef.current = reverifyToken;
    if (source.trim()) {
      void runVerify();
    }
  }, [open, reverifyToken, runVerify, source]);

  async function chooseFileField(kind: "archive" | "signature") {
    if (!bridge?.chooseFile || busy) return;
    try {
      const picked = await bridge.chooseFile(
        kind === "archive"
          ? {
              title: en ? "Choose plugin release archive (.tar.gz)" : "选择插件离线归档包（.tar.gz）",
              filters: [{ name: "Plugin Archive", extensions: ["gz", "tgz", "tar"] }],
            }
          : {
              title: en ? "Choose release signature (.signature.json)" : "选择发布签名文件（.signature.json）",
              filters: [{ name: "Signature JSON", extensions: ["json"] }],
            },
      );
      if (picked && picked[0]) {
        if (kind === "archive") {
          setSource(picked[0]);
        } else {
          setSignaturePath(picked[0]);
        }
        resetVerify();
      }
    } catch (failure) {
      toast.push({ tone: "error", text: errorText(failure) });
    }
  }

  async function handleInstall() {
    if (!bridge || busy || !isOfflineVerifyInstallable(verifyResult) || !verifyResult?.signature) return;
    setInstalling(true);
    setFormError("");
    setMarketRequiredPluginId(null);
    try {
      await bridge.invoke("throne.plugins.install", {
        source: source.trim(),
        signature: verifyResult.signature,
      });
      const installedPluginId = verifyResult.signature.pluginId;
      toast.push({
        tone: "ok",
        text: en
          ? `Installed plugin “${installedPluginId}” v${verifyResult.signature.version}.`
          : `已安装离线签名插件「${installedPluginId}」v${verifyResult.signature.version}。`,
      });
      verifySeqRef.current += 1;
      setSource("");
      setSignaturePath("");
      setSignatureJson("");
      setVerifyResult(null);
      setMarketRequiredPluginId(null);
      await onInstalled(installedPluginId);
      onClose();
    } catch (failure) {
      if (isRequiresMarketError(failure)) {
        setMarketRequiredPluginId(verifyResult.signature.pluginId);
        setFormError(
          en
            ? "This plugin requires Market-approved isolation and cannot be installed offline. Open Discover to install it."
            : "该插件需在市场批准的隔离策略下运行，不支持离线安装；请前往在线「发现」市场安装。",
        );
      } else {
        setFormError(errorText(failure));
      }
    } finally {
      setInstalling(false);
    }
  }

  const canInstall = Boolean(isOfflineVerifyInstallable(verifyResult) && !busy && bridge);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      busy={busy}
      size="md"
      eyebrow={en ? "Plugins & Market · Signed Package" : "插件与市场 · 离线签名包"}
      title={en ? "Import Signed Plugin Package" : "离线签名包导入"}
      footer={
        <div className="market-drawer-footer">
          <Button size="small" variant="quiet" disabled={busy} onClick={onClose}>
            {en ? "Cancel" : "取消"}
          </Button>
          <Button
            size="small"
            variant={canInstall ? "quiet" : "primary"}
            busy={verifying}
            disabled={busy || !bridge || !source.trim()}
            data-action="offline-verify"
            onClick={() => void runVerify()}
          >
            {en ? "Verify package" : "校验签名"}
          </Button>
          <Button
            size="small"
            variant="primary"
            busy={installing}
            disabled={!canInstall}
            data-action="offline-install"
            onClick={() => void handleInstall()}
          >
            {en ? "Install verified package" : "安装已校验包"}
          </Button>
        </div>
      }
    >
      <div className="market-drawer-stack">
        <p className="market-field-note">
          {en
            ? "Import a signed .tar.gz plugin archive from local disk or an HTTPS release URL. Every archive is verified against a trusted Ed25519 key before extraction. Community plugins and third-party adapters requiring isolation must be installed from Discover."
            : "支持导入本地 .tar.gz 签名归档包或 HTTPS 发布地址。安装前将严格执行 Ed25519 验签与 SHA-256 完整性核对；社区插件及需隔离运行的第三方适配器请通过在线「发现」市场安装。"}
        </p>

        <Field
          label={en ? "Package archive path or HTTPS URL" : "归档包路径或 HTTPS 地址"}
          required
        >
          <div className="path-inline-row">
            <input
              type="text"
              className="sp-input"
              value={source}
              disabled={busy}
              data-drawer-autofocus=""
              placeholder={en ? "/path/to/plugin.tar.gz or https://..." : "选择 .tar.gz 文件或输入 https:// 发布地址"}
              onChange={(e) => {
                setSource(e.target.value);
                resetVerify();
              }}
            />
            {bridge?.chooseFile && (
              <Button size="small" variant="quiet" disabled={busy} onClick={() => void chooseFileField("archive")}>
                {en ? "Browse…" : "选择包…"}
              </Button>
            )}
          </div>
        </Field>

        <Field label={en ? "Signature source" : "签名来源"}>
          <PaperSegmented
            size="small"
            overflow="wrap"
            disabled={busy}
            className="market-drawer-segmented"
            ariaLabel={en ? "Signature source" : "签名来源"}
            value={sigMode}
            options={[
              { value: "sibling", label: en ? "Auto sibling .signature.json" : "同目录自动查找" },
              { value: "file", label: en ? "Choose file" : "指定签名文件" },
              { value: "inline", label: en ? "Paste JSON" : "粘贴签名 JSON" },
            ]}
            onChange={(next) => {
              if (busy) return;
              setSigMode(next as SignatureMode);
              resetVerify();
            }}
          />
        </Field>

        {sigMode === "file" && (
          <Field label={en ? "Signature file path (.signature.json)" : "签名文件路径（.signature.json）"} required>
            <div className="path-inline-row">
              <input
                type="text"
                className="sp-input"
                value={signaturePath}
                disabled={busy}
                placeholder={en ? "/path/to/plugin.signature.json" : "选择或输入 .signature.json 文件路径"}
                onChange={(e) => {
                  setSignaturePath(e.target.value);
                  resetVerify();
                }}
              />
              {bridge?.chooseFile && (
                <Button size="small" variant="quiet" disabled={busy} onClick={() => void chooseFileField("signature")}>
                  {en ? "Browse…" : "选择文件…"}
                </Button>
              )}
            </div>
          </Field>
        )}

        {sigMode === "inline" && (
          <Field label={en ? "Signature JSON" : "签名 JSON 内容"} required>
            <textarea
              className="sp-input market-pem-textarea"
              rows={5}
              value={signatureJson}
              disabled={busy}
              placeholder={'{"pluginId":"...","version":"1.0.0","target":"any","sha256":"...","signature":"..."}'}
              onChange={(e) => {
                setSignatureJson(e.target.value);
                resetVerify();
              }}
            />
          </Field>
        )}

        {formError && (
          <p className="market-issue" role="alert">
            {formError}
          </p>
        )}

        {marketRequiredPluginId !== null && onOpenMarket && (
          <div className="market-verify-trust-cta" role="status">
            <span>
              {en
                ? `Install “${marketRequiredPluginId}” from Discover with its approved isolation policy.`
                : `请前往在线「发现」市场安装「${marketRequiredPluginId}」。`}
            </span>
            <Button
              size="small"
              variant="primary"
              data-action="offline-install-open-market"
              onClick={() => onOpenMarket(marketRequiredPluginId)}
            >
              {en ? "Install from Discover →" : "前往发现市场安装 →"}
            </Button>
          </div>
        )}

        {verifyResult && (
          <PluginVerifyCard
            result={verifyResult}
            onTrustPublisher={(pluginId) => onRequestTrustPublisher(pluginId)}
            onOpenMarket={onOpenMarket}
          />
        )}
      </div>
    </Drawer>
  );
}
