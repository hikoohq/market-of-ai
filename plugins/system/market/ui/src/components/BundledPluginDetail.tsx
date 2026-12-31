import { useEffect, useState } from "react";
import {
  Button,
  StatusBadge,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { errorText } from "../identity-model.js";
import {
  formatPluginDisableBlockedError,
  formatPluginRollbackBlockedError,
  formatPluginTargetLabel,
} from "../market-validation.js";
import {
  classifyInventoryPlugin,
  fineTypeLabel,
  isPluginMutable,
  isProtectedMarketPlugin,
  pluginPublisherLabel,
  pluginSourceLabel,
  pluginStatusBadge,
  signatureStatusLabel,
  uninstallRuntimePlugin,
  type PluginInstalledRelease,
  type PluginInventoryItem,
  type ShellToolEntry,
} from "../plugin-inventory.js";

export interface PluginDetailPanelProps {
  plugin: PluginInventoryItem;
  tool?: ShellToolEntry;
  managementAvailable?: boolean;
  busy?: boolean;
  hasUpdate?: boolean;
  updateVersion?: string;
  onBusy: (busy: boolean) => void;
  onChanged: () => Promise<void> | void;
  onClose?: () => void;
  onMobileBack?: () => void;
  onManageInstalled?: (itemId: string) => void;
  onUpgrade?: () => void;
  onOpenModule?: () => void;
  onOpenDiscover?: () => void;
}

export type BundledPluginDetailProps = PluginDetailPanelProps;

export { pluginStatusBadge as pluginStateBadge, signatureStatusLabel };

export function PluginDetailPanel({
  plugin,
  tool,
  managementAvailable = true,
  busy = false,
  hasUpdate = false,
  updateVersion,
  onBusy,
  onChanged,
  onClose,
  onMobileBack,
  onManageInstalled,
  onUpgrade,
  onOpenModule,
  onOpenDiscover,
}: PluginDetailPanelProps) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  const [workingAction, setWorkingAction] = useState<string | null>(null);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState<PluginInstalledRelease | null>(null);
  const [rollbackBlockedError, setRollbackBlockedError] = useState<unknown>(null);
  const [disableBlockedError, setDisableBlockedError] = useState<unknown>(null);

  useEffect(() => {
    setConfirmUninstall(false);
    setConfirmRollback(null);
    setRollbackBlockedError(null);
    setDisableBlockedError(null);
  }, [plugin.id, plugin.source, plugin.enabled]);

  const rollbackBlockedNotice = rollbackBlockedError
    ? formatPluginRollbackBlockedError(rollbackBlockedError, plugin.name, en)
    : null;
  const disableBlockedNotice =
    plugin.enabled && disableBlockedError
      ? formatPluginDisableBlockedError(disableBlockedError, plugin.name, en)
      : null;

  const fineType = classifyInventoryPlugin(plugin);
  const protectedCore = isProtectedMarketPlugin(plugin.id);
  const isAvailable = plugin.source === "available";
  const isReadOnlyBundled = plugin.source === "bundled";
  const mutable = isPluginMutable(plugin);
  const badge = pluginStatusBadge(plugin, en, hasUpdate);
  const canOpenStandalone = Boolean(
    bridge && managementAvailable && !isAvailable && plugin.enabled && tool?.modes.includes("standalone"),
  );
  const rollbackCandidates = mutable ? plugin.versions.filter((v) => !v.active && v.compatible) : [];
  const disabledAll = busy || workingAction !== null;

  async function runAction(actionKey: string, task: () => Promise<void>) {
    if (!bridge || disabledAll) return;
    setWorkingAction(actionKey);
    onBusy(true);
    try {
      await task();
    } catch (failure) {
      toast.push({ tone: "error", text: errorText(failure) });
    } finally {
      setWorkingAction(null);
      onBusy(false);
    }
  }

  async function handleInstallBundled() {
    await runAction("installBundled", async () => {
      await bridge!.invoke("throne.plugins.installBundled", { id: plugin.id });
      toast.push({
        tone: "ok",
        text: en ? `Installed bundled plugin “${plugin.name}”.` : `已安装内置插件「${plugin.name}」。`,
      });
      await onChanged();
    });
  }

  async function handleToggleEnabled() {
    if (protectedCore || !mutable || !bridge || disabledAll) return;
    const nextEnabled = !plugin.enabled;
    setDisableBlockedError(null);
    setWorkingAction("toggle");
    onBusy(true);
    try {
      await bridge.invoke("throne.plugins.setEnabled", { id: plugin.id, enabled: nextEnabled });
      toast.push({
        tone: "ok",
        text: nextEnabled
          ? (en ? `Enabled “${plugin.name}”.` : `已启用「${plugin.name}」。`)
          : (en ? `Disabled “${plugin.name}”.` : `已停用「${plugin.name}」。`),
      });
      await onChanged();
    } catch (failure) {
      const blockedMsg = !nextEnabled ? formatPluginDisableBlockedError(failure, plugin.name, en) : null;
      if (blockedMsg) {
        setDisableBlockedError(failure);
      } else {
        toast.push({ tone: "error", text: errorText(failure) });
      }
    } finally {
      setWorkingAction(null);
      onBusy(false);
    }
  }

  async function handleUninstall() {
    if (protectedCore || !mutable) return;
    setDisableBlockedError(null);
    await runAction("uninstall", async () => {
      await uninstallRuntimePlugin(bridge!, plugin.id, en);
      setConfirmUninstall(false);
      toast.push({
        tone: "ok",
        text: en
          ? `Uninstalled plugin “${plugin.name}”. Your local user data and settings were preserved.`
          : `已卸载插件「${plugin.name}」，本地用户数据与配置已保留。`,
      });
      await onChanged();
      onClose?.();
    });
  }

  async function handleRollback(release: PluginInstalledRelease) {
    if (!mutable || !bridge || disabledAll) return;
    setRollbackBlockedError(null);
    setDisableBlockedError(null);
    setWorkingAction("rollback");
    onBusy(true);
    try {
      await bridge.invoke("throne.plugins.rollback", {
        id: plugin.id,
        version: release.version,
        target: release.target,
      });
      setConfirmRollback(null);
      toast.push({
        tone: "ok",
        text: en
          ? `Rolled back “${plugin.name}” to v${release.version}.`
          : `已将「${plugin.name}」回滚至 v${release.version}。`,
      });
      await onChanged();
    } catch (failure) {
      const blockedMsg = formatPluginRollbackBlockedError(failure, plugin.name, en);
      if (blockedMsg) {
        setConfirmRollback(null);
        setRollbackBlockedError(failure);
      } else {
        toast.push({ tone: "error", text: errorText(failure) });
      }
    } finally {
      setWorkingAction(null);
      onBusy(false);
    }
  }

  async function handleOpenStandalone() {
    await runAction("openTool", async () => {
      await bridge!.invoke("shell.openTool", { pluginId: plugin.id });
    });
  }

  const activeVersion =
    plugin.activeVersion ?? plugin.versions.find((v) => v.active)?.version ?? plugin.versions[0]?.version ?? "—";

  return (
    <section className="market-inspector" aria-label={plugin.name}>
      {onMobileBack && (
        <div className="market-mobile-back">
          <Button size="small" variant="quiet" onClick={onMobileBack}>
            ← {en ? "List" : "返回列表"}
          </Button>
        </div>
      )}
      <div className="market-adopted-detail-head">
        <h2>{plugin.name}</h2>
        <div className="market-adopted-detail-badges">
          <StatusBadge tone="idle">{fineTypeLabel(fineType, en)}</StatusBadge>
          <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
          {hasUpdate && badge.tone !== "waiting" && (
            <StatusBadge tone="waiting">{en ? "Update available" : "可更新"}</StatusBadge>
          )}
        </div>
      </div>

      {plugin.description && <p className="market-blueprint-text">{plugin.description}</p>}

      {plugin.error && (
        <div className="market-issue" role="alert">
          <strong>{en ? "Plugin error: " : "插件运行异常："}</strong>
          {plugin.error}
        </div>
      )}

      {protectedCore && (
        <p className="market-protected-note" role="status">
          {en
            ? "Plugins & Market is a core center component and cannot be disabled or uninstalled. Upgrades and version rollbacks remain available."
            : "「插件与市场」中心为核心组件，不可停用或卸载，仍支持升级与版本回滚。"}
        </p>
      )}

      {!protectedCore && isReadOnlyBundled && (
        <p className="market-protected-note" role="status">
          {en
            ? "This plugin is loaded directly with the application bundle (no independent installation record), so it cannot be disabled or uninstalled here."
            : "该插件当前随应用本体直接加载（无独立安装注册表记录），不支持在此停用或卸载。"}
        </p>
      )}

      <dl className="market-adopted-detail-meta">
        <dt>{en ? "Plugin ID" : "插件 ID"}</dt>
        <dd><code>{plugin.id}</code></dd>
        <dt>{en ? "Version" : "当前版本"}</dt>
        <dd className="market-num">
          v{activeVersion}
          {hasUpdate && updateVersion && <> → v{updateVersion}</>}
          {plugin.activeTarget ? ` · ${formatPluginTargetLabel(plugin.activeTarget, en)}` : ""}
        </dd>
        <dt>{en ? "Distribution" : "安装来源"}</dt>
        <dd>{pluginSourceLabel(plugin.source, en)}</dd>
        <dt>{en ? "Publisher & signature" : "发布与签名"}</dt>
        <dd>
          {pluginPublisherLabel(plugin.publisher, en)}
          {" · "}
          {signatureStatusLabel(plugin.signatureStatus, en)}
        </dd>
        {plugin.capabilities && plugin.capabilities.length > 0 && (
          <>
            <dt>{en ? "Capabilities" : "声明能力"}</dt>
            <dd>
              <span className="market-cap-tags">
                {plugin.capabilities.map((cap) => (
                  <span key={cap} className="market-blueprint-tool-tag">{cap}</span>
                ))}
              </span>
            </dd>
          </>
        )}
      </dl>

      <div className="market-actions">
        {isAvailable ? (
          managementAvailable && (
            <Button
              size="small"
              variant="primary"
              busy={workingAction === "installBundled"}
              disabled={disabledAll || !bridge}
              data-action="plugin-install-bundled"
              onClick={() => void handleInstallBundled()}
            >
              {en ? "Install bundled plugin" : "一键安装内置插件"}
            </Button>
          )
        ) : (
          <>
            {hasUpdate && onUpgrade && (
              <Button
                size="small"
                variant="primary"
                disabled={disabledAll}
                data-action="installed-plugin-upgrade"
                onClick={onUpgrade}
              >
                {updateVersion
                  ? (en ? `Update to v${updateVersion}` : `升级到 v${updateVersion}`)
                  : (en ? "Preview update" : "预览在线升级")}
              </Button>
            )}
            {managementAvailable && (mutable || protectedCore) && (
              <Button
                size="small"
                variant={hasUpdate ? "quiet" : plugin.enabled ? "quiet" : "primary"}
                className={protectedCore || !mutable ? "market-btn-disabled-outline" : undefined}
                busy={workingAction === "toggle"}
                disabled={disabledAll || !bridge || protectedCore || !mutable}
                title={
                  protectedCore
                    ? (en ? "Core Plugins & Market center cannot be disabled" : "「插件与市场」中心为核心组件，不可停用")
                    : undefined
                }
                data-action="installed-plugin-toggle"
                onClick={() => void handleToggleEnabled()}
              >
                {plugin.enabled ? (en ? "Disable" : "停用") : (en ? "Enable" : "启用")}
              </Button>
            )}
            {onOpenModule && (fineType === "channel" || fineType === "harness_adapter") && bridge && (
              <Button
                size="small"
                variant="quiet"
                disabled={disabledAll}
                onClick={onOpenModule}
              >
                {fineType === "channel"
                  ? (en ? "Configure in Channels" : "前往外部渠道配置")
                  : (en ? "Open in Local Engines" : "前往本机引擎查看")}
              </Button>
            )}
            {canOpenStandalone && (
              <Button
                size="small"
                variant="quiet"
                busy={workingAction === "openTool"}
                disabled={disabledAll}
                data-action="installed-plugin-open-tool"
                onClick={() => void handleOpenStandalone()}
              >
                {en ? "Open in standalone window ↗" : "在独立窗口打开 ↗"}
              </Button>
            )}
            {onManageInstalled && (
              <Button
                size="small"
                variant="quiet"
                disabled={disabledAll}
                data-action="plugin-goto-installed"
                onClick={() => onManageInstalled(plugin.id)}
              >
                {en ? "Manage in Installed ↗" : "在已安装中管理 ↗"}
              </Button>
            )}
            {onOpenDiscover && (
              <Button
                size="small"
                variant="quiet"
                disabled={disabledAll}
                onClick={onOpenDiscover}
              >
                {en ? "Open in Discover" : "在发现页查看"}
              </Button>
            )}
            {managementAvailable && (mutable || protectedCore) && !confirmUninstall && (
              <Button
                size="small"
                variant="quiet"
                className={protectedCore || !mutable ? "market-btn-disabled-outline" : undefined}
                disabled={disabledAll || !bridge || protectedCore || !mutable}
                title={
                  protectedCore
                    ? (en ? "Core Plugins & Market center cannot be uninstalled" : "「插件与市场」中心为核心组件，不可卸载")
                    : undefined
                }
                data-action="installed-plugin-uninstall"
                onClick={() => {
                  setConfirmRollback(null);
                  setConfirmUninstall(true);
                }}
              >
                {en ? "Uninstall" : "卸载"}
              </Button>
            )}
          </>
        )}
        {onClose && (
          <Button size="small" variant="quiet" disabled={disabledAll} onClick={onClose}>
            {en ? "Close" : "关闭"}
          </Button>
        )}
      </div>

      {disableBlockedNotice && (
        <div className="market-issue" role="alert" data-disable-blocked="true">
          {disableBlockedNotice}
        </div>
      )}

      {confirmUninstall && !protectedCore && mutable && (
        <div className="market-uninstall-confirm market-adopted-confirm" role="alert">
          <span>
            {en
              ? `Uninstall plugin “${plugin.name}”? This removes the plugin package while preserving your local user data and settings.`
              : `确定卸载插件「${plugin.name}」？将移除该插件本体，你的本地用户数据与配置会完整保留。`}
          </span>
          <div className="market-installed-actions">
            <Button
              size="small"
              variant="danger"
              busy={workingAction === "uninstall"}
              disabled={disabledAll && workingAction !== "uninstall"}
              data-action="installed-confirm-uninstall"
              onClick={() => void handleUninstall()}
            >
              {en ? "Confirm uninstall" : "确认卸载"}
            </Button>
            <Button
              size="small"
              variant="quiet"
              disabled={workingAction === "uninstall"}
              onClick={() => setConfirmUninstall(false)}
            >
              {en ? "Cancel" : "取消"}
            </Button>
          </div>
        </div>
      )}

      {managementAvailable && mutable && rollbackCandidates.length > 0 && (
        <section className="market-plugin-versions" aria-label={en ? "Version history & rollback" : "版本历史与回滚"}>
          <h3>{en ? "Installed versions & rollback" : "版本历史与回滚"}</h3>
          {rollbackBlockedNotice && (
            <div className="market-issue" role="alert" data-rollback-blocked="true">
              {rollbackBlockedNotice}
            </div>
          )}
          <ul className="market-plugin-version-list">
            {plugin.versions.map((rel) => {
              const isConfirmingHere =
                confirmRollback?.version === rel.version && confirmRollback?.target === rel.target;
              return (
                <li key={`${rel.version}@${rel.target}`} className="market-plugin-version-row">
                  <span className="market-plugin-version-meta market-num">
                    <code>v{rel.version}</code>
                    <small>{formatPluginTargetLabel(rel.target, en)}</small>
                    {rel.active && <StatusBadge tone="ok">{en ? "Active" : "当前使用"}</StatusBadge>}
                    {!rel.compatible && <StatusBadge tone="idle">{en ? "Incompatible" : "不兼容"}</StatusBadge>}
                  </span>
                  {!rel.active && rel.compatible && !isConfirmingHere && (
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={disabledAll || !bridge}
                      data-action="installed-plugin-rollback"
                      onClick={() => {
                        setConfirmUninstall(false);
                        setConfirmRollback(rel);
                      }}
                    >
                      {en ? "Roll back" : "回滚到此版"}
                    </Button>
                  )}
                  {isConfirmingHere && (
                    <span className="market-installed-actions">
                      <Button
                        size="small"
                        variant="primary"
                        busy={workingAction === "rollback"}
                        onClick={() => void handleRollback(rel)}
                      >
                        {en ? "Confirm rollback" : "确认回滚"}
                      </Button>
                      <Button
                        size="small"
                        variant="quiet"
                        disabled={workingAction === "rollback"}
                        onClick={() => setConfirmRollback(null)}
                      >
                        {en ? "Cancel" : "取消"}
                      </Button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </section>
  );
}

export const BundledPluginDetail = PluginDetailPanel;
