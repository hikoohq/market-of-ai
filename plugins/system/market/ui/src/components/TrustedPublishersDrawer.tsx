import { useEffect, useState } from "react";
import {
  Button,
  Drawer,
  Field,
  Notice,
  PaperSegmented,
  StatusBadge,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { errorText } from "../identity-model.js";
import {
  formatTrustPublisherError,
  trustedPublisherValidationMessage,
  validateTrustedPublisherInput,
} from "../market-validation.js";
import { resolveOfficialKeyStatus, type PluginInventory } from "../plugin-inventory.js";

export interface TrustedPublishersDrawerProps {
  open: boolean;
  inventory?: PluginInventory;
  initialPluginId?: string;
  returnToImport?: boolean;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
  onTrustedForImport?: (pluginId: string) => void;
}

type KeyInputMode = "file" | "pem";

export function TrustedPublishersDrawer({
  open,
  inventory,
  initialPluginId,
  returnToImport = false,
  onClose,
  onChanged,
  onTrustedForImport,
}: TrustedPublishersDrawerProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  const [pluginId, setPluginId] = useState("");
  const [keyMode, setKeyMode] = useState<KeyInputMode>("file");
  const [publicKeyPath, setPublicKeyPath] = useState("");
  const [publicKeyPem, setPublicKeyPem] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [formError, setFormError] = useState("");

  useEffect(() => {
    if (!open) return;
    setFormError("");
    setConfirmRemoveId(null);
    if (initialPluginId) {
      setPluginId(initialPluginId);
    }
  }, [initialPluginId, open]);

  const busy = submitting || removingId !== null;
  const publishers = inventory?.trustedPublishers ?? [];
  const officialKeyStatus = resolveOfficialKeyStatus(inventory, en);
  const builtInKeyHeading =
    officialKeyStatus.state === "unofficial"
      ? (en ? "Unofficial build key" : "非官方构建公钥")
      : officialKeyStatus.state === "unverified"
        ? (en ? "Built-in signing key" : "当前内置公钥")
        : (en ? "Official Hikoo key" : "Hikoo 官方公钥");

  async function handleChoosePemFile() {
    if (!bridge?.chooseFile || busy) return;
    try {
      const picked = await bridge.chooseFile({
        title: en ? "Choose Ed25519 public key (.pem)" : "选择 Ed25519 公钥文件（.pem）",
        filters: [{ name: "PEM Public Key", extensions: ["pem", "pub", "key"] }],
      });
      if (picked && picked[0]) {
        setPublicKeyPath(picked[0]);
        setFormError("");
      }
    } catch (failure) {
      toast.push({ tone: "error", text: errorText(failure) });
    }
  }

  async function handleAddTrust() {
    if (!bridge || busy) return;
    const validation = validateTrustedPublisherInput(pluginId, keyMode, publicKeyPath, publicKeyPem);
    if (!validation.ok) {
      setFormError(trustedPublisherValidationMessage(validation.reason, en));
      return;
    }
    const cleanId = validation.pluginId;
    setSubmitting(true);
    setFormError("");
    try {
      await bridge.invoke("throne.plugins.trust", {
        id: cleanId,
        ...(keyMode === "file" ? { publicKeyPath: publicKeyPath.trim() } : { publicKey: publicKeyPem.trim() }),
      });
      await onChanged();
      toast.push({
        tone: "ok",
        text: en ? `Trusted publisher key for “${cleanId}”.` : `已添加「${cleanId}」的发布者公钥信任。`,
      });
      setPublicKeyPath("");
      setPublicKeyPem("");
      if (returnToImport && onTrustedForImport) {
        onTrustedForImport(cleanId);
      } else {
        setPluginId("");
      }
    } catch (failure) {
      setFormError(formatTrustPublisherError(failure, en, errorText));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRemoveTrust(targetId: string) {
    if (!bridge || busy) return;
    setRemovingId(targetId);
    try {
      await bridge.invoke("throne.plugins.untrust", { id: targetId });
      setConfirmRemoveId(null);
      await onChanged();
      toast.push({
        tone: "ok",
        text: en ? `Removed publisher trust for “${targetId}”.` : `已移除「${targetId}」的发布者信任。`,
      });
    } catch (failure) {
      toast.push({ tone: "error", text: errorText(failure) });
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      busy={busy}
      size="md"
      className="market-trust-drawer"
      eyebrow={en ? "Plugins & Market · Security" : "插件与市场 · 签名信任"}
      title={en ? "Trusted Publisher Keys" : "信任公钥管理"}
      footer={
        <div className="market-drawer-footer-wrap">
          {formError && <Notice tone="error" text={formError} />}
          <div className="market-drawer-footer">
            <Button size="small" variant="quiet" disabled={busy} onClick={onClose}>
              {returnToImport ? (en ? "Back to offline import" : "返回离线导入") : (en ? "Close" : "关闭")}
            </Button>
            <Button
              size="small"
              variant="primary"
              busy={submitting}
              disabled={busy || !bridge}
              data-action="trust-submit"
              onClick={() => void handleAddTrust()}
            >
              {returnToImport
                ? (en ? "Trust & return to verify" : "添加信任并返回复验")
                : (en ? "Add trusted key" : "添加信任公钥")}
            </Button>
          </div>
        </div>
      }
    >
      <div className="market-drawer-stack">
        <section className="market-drawer-card" aria-label={builtInKeyHeading}>
          <div className="market-drawer-card-head">
            <h3>{builtInKeyHeading}</h3>
            <StatusBadge tone={officialKeyStatus.tone} data-official-key-state={officialKeyStatus.state}>
              {officialKeyStatus.label}
            </StatusBadge>
          </div>
          {inventory?.officialKeyFingerprint && (
            <p className="market-field-note">
              {en ? "Fingerprint: " : "公钥指纹："}
              <code>{inventory.officialKeyFingerprint}</code>
            </p>
          )}
          {officialKeyStatus.state === "unofficial" ? (
            <Notice
              tone="warn"
              text={
                en
                  ? "This build's signing key is not in the official Hikoo trust list (e.g. a local ephemeral or third-party build key). Official automatic updates and plugin hot updates are disabled."
                  : "当前构建内置公钥不在官方白名单内（例如本地临时密钥或第三方构建公钥），已标记为非官方构建公钥，不支持自动更新与官方插件热更新。"
              }
            />
          ) : officialKeyStatus.state === "unverified" ? (
            <p className="market-field-note">
              {en
                ? "The host did not report official key trust verification for this build; treating the built-in key as unverified."
                : "当前宿主未上报内置公钥的官方白名单校验结果，暂标注为未验证。"}
            </p>
          ) : !inventory?.officialKeyFingerprint ? (
            <p className="market-field-note">
              {en
                ? "Official releases are verified against the built-in Hikoo release key."
                : "官方插件发行包由内置 Hikoo 官方公钥自动校验。"}
            </p>
          ) : null}
        </section>

        <section className="market-drawer-card" aria-label={en ? "Third-party trusted keys" : "第三方已信任公钥"}>
          <div className="market-drawer-card-head">
            <h3>{en ? "Third-party publishers" : "已信任的第三方发布者"}</h3>
            <span className="market-num market-field-note">{publishers.length}</span>
          </div>
          {publishers.length === 0 ? (
            <p className="market-field-note">
              {en
                ? "No third-party publisher keys added yet."
                : "暂未添加第三方发布者公钥。导入第三方签名包前需在此登记其 Ed25519 公钥。"}
            </p>
          ) : (
            <ul className="market-trust-list">
              {publishers.map((entry) => {
                const confirming = confirmRemoveId === entry.pluginId;
                const removingHere = removingId === entry.pluginId;
                return (
                  <li key={entry.pluginId} className="market-trust-row">
                    <div className="market-trust-info">
                      <strong><code>{entry.pluginId}</code></strong>
                      <small>{en ? "Fingerprint: " : "指纹："}<code>{entry.fingerprint}</code></small>
                    </div>
                    {confirming ? (
                      <div className="market-installed-actions">
                        <Button
                          size="small"
                          variant="danger"
                          busy={removingHere}
                          onClick={() => void handleRemoveTrust(entry.pluginId)}
                        >
                          {en ? "Confirm remove" : "确认移除"}
                        </Button>
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={removingHere}
                          onClick={() => setConfirmRemoveId(null)}
                        >
                          {en ? "Cancel" : "取消"}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        size="small"
                        variant="quiet"
                        disabled={busy}
                        onClick={() => setConfirmRemoveId(entry.pluginId)}
                      >
                        {en ? "Untrust" : "移除信任"}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="market-drawer-card" aria-label={en ? "Add trusted publisher key" : "添加第三方公钥"}>
          <h3>{en ? "Add third-party publisher key" : "添加第三方发布者公钥"}</h3>
          <Field
            label={en ? "Plugin ID" : "插件 ID"}
            required
            hint={
              en
                ? "For third-party signed packages (e.g. thirdparty.*) matching the signature pluginId. Community plugins use online Discover."
                : "仅适用于第三方签名包（如 thirdparty.*），需与签名声明中的 pluginId 一致；社区插件请从在线「发现」市场安装。"
            }
          >
            <input
              type="text"
              className="sp-input"
              value={pluginId}
              disabled={busy}
              data-drawer-autofocus=""
              placeholder={en ? "e.g. thirdparty.acme.connector" : "例如 thirdparty.acme.connector"}
              onChange={(e) => {
                setPluginId(e.target.value);
                setFormError("");
              }}
            />
          </Field>

          <Field label={en ? "Public key source" : "公钥来源"}>
            <PaperSegmented
              size="small"
              overflow="wrap"
              disabled={busy}
              className="market-drawer-segmented"
              ariaLabel={en ? "Public key source" : "公钥来源"}
              value={keyMode}
              options={[
                { value: "file", label: en ? "PEM file" : "本地 .pem 文件" },
                { value: "pem", label: en ? "Paste PEM" : "粘贴 PEM 内容" },
              ]}
              onChange={(next) => {
                if (busy) return;
                setKeyMode(next as KeyInputMode);
                setFormError("");
              }}
            />
          </Field>

          {keyMode === "file" ? (
            <Field label={en ? "Public key file path" : "公钥文件路径"} required>
              <div className="path-inline-row">
                <input
                  type="text"
                  className="sp-input"
                  value={publicKeyPath}
                  disabled={busy}
                  placeholder={en ? "/path/to/publisher.pem" : "选择或输入 .pem 公钥文件路径"}
                  onChange={(e) => {
                    setPublicKeyPath(e.target.value);
                    setFormError("");
                  }}
                />
                {bridge?.chooseFile && (
                  <Button size="small" variant="quiet" disabled={busy} onClick={() => void handleChoosePemFile()}>
                    {en ? "Browse…" : "选择文件…"}
                  </Button>
                )}
              </div>
            </Field>
          ) : (
            <Field label={en ? "Ed25519 Public Key (PEM)" : "Ed25519 公钥（PEM）"} required>
              <textarea
                className="sp-input market-pem-textarea"
                rows={5}
                value={publicKeyPem}
                disabled={busy}
                placeholder={"-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"}
                onChange={(e) => {
                  setPublicKeyPem(e.target.value);
                  setFormError("");
                }}
              />
            </Field>
          )}
        </section>
      </div>
    </Drawer>
  );
}
