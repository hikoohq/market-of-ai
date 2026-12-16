import { useEffect, useMemo, useState } from "react";
import { isEvaluationFeatureEnabled } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  EmptyState,
  ListDetailLayout,
  StatusBadge,
  marketTypeName,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  useViewportTier,
  type ListDetailMode,
} from "@hikoo-core/ai-weaver-ui/react";
import { assessmentSubjectType, type MarketAdoptedCopy, type MarketPin } from "@hikoo-plugins/system-shared/browser";
import type { useMarketAdopted } from "../useMarketAdopted.js";
import { errorText } from "../identity-model.js";
import { pt } from "../i18n.js";
import { MarketInstallPanel } from "./MarketInstallPanel.js";

interface Props {
  adopted: ReturnType<typeof useMarketAdopted>;
  selected?: MarketAdoptedCopy;
  busy: boolean;
  onPreview: (copy: MarketAdoptedCopy) => void;
  onClose: () => void;
  onApplied: () => void;
  onBusy: (busy: boolean) => void;
  onMarket: (pin?: MarketPin) => void;
  onViewLocalIdentity?: (localId: string) => void;
}

function isProviderPresetType(type: string | undefined): boolean {
  return type === "provider_preset";
}

function copyKey(copy: MarketAdoptedCopy): string {
  return `${copy.type}/${copy.localId}`;
}

function hasUpgradeAvailable(copy: MarketAdoptedCopy | undefined): boolean {
  return Boolean(copy && !isProviderPresetType(copy.type) && copy.update);
}

export function MarketAdopted({
  adopted,
  selected,
  busy,
  onPreview,
  onClose,
  onApplied,
  onBusy,
  onMarket,
  onViewLocalIdentity,
}: Props) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  const tier = useViewportTier();
  const { copies, loading, error, catalogUnavailable, reload } = adopted;
  const [viewMode, setViewMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [showUpgradePreview, setShowUpgradePreview] = useState(false);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [removeBrowsers, setRemoveBrowsers] = useState(false);
  const [uninstallingKey, setUninstallingKey] = useState<string | null>(null);

  const activeCopy = useMemo(() => {
    if (selected) {
      const matched = copies.find((c) => c.type === selected.type && c.localId === selected.localId);
      if (matched) return matched;
    }
    return copies[0];
  }, [copies, selected]);

  useEffect(() => {
    setShowUpgradePreview(false);
    setConfirmKey(null);
    setRemoveBrowsers(false);
  }, [activeCopy?.type, activeCopy?.localId]);

  const activeIsPreset = isProviderPresetType(activeCopy?.type);
  const activeCanUpgrade = hasUpgradeAvailable(activeCopy);
  const previewKey =
    activeCopy && activeCopy.update && showUpgradePreview && !activeIsPreset
      ? [activeCopy.type, activeCopy.localId, activeCopy.update.commit, activeCopy.base.commit].join("/")
      : undefined;

  const count = error ? 0 : copies.filter((copy) => hasUpgradeAvailable(copy)).length;

  const evaluationEnabled = isEvaluationFeatureEnabled();
  const openCopyEvaluation = (copy: MarketAdoptedCopy) => {
    if (!evaluationEnabled || !bridge) return;
    void bridge
      .invoke<{ evaluationOpen?: boolean }>("shell.overlay.setEvaluation", {
        open: true,
        request: {
          action: "market",
          itemId: copy.base.id,
          intentVersion: copy.base.version,
          intentCommit: copy.base.commit,
          mode: "run",
          subjectName: copy.name ?? copy.base.id,
          subjectType: copy.type,
          originBookmark: "market",
        },
      })
      .then((res) => {
        if (!res?.evaluationOpen) void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined);
      })
      .catch(() => void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined));
  };

  const openLocalResource = (copy: MarketAdoptedCopy) => {
    if (copy.type === "identity_template") {
      if (onViewLocalIdentity) {
        onViewLocalIdentity(copy.localId);
        return;
      }
      void bridge
        ?.invoke("shell.navigate", {
          pageId: "plugin-hikoo-path-of-ai",
          tab: "identities",
          itemId: copy.localId,
        })
        .catch(() => undefined);
      return;
    }
    if (!bridge) return;
    if (copy.type === "provider_preset") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-hikoo-gate-of-ai",
          itemId: copy.localId,
        })
        .catch(() => undefined);
    } else if (copy.type === "group_template") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "written-templates",
          section: "templates",
          tab: "mine",
          itemId: copy.localId,
        })
        .catch(() => undefined);
    } else if (copy.type === "secretary_template") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "written-secretary",
          section: "secretary",
          secretaryId: copy.localId,
          tab: "mine",
        })
        .catch(() => undefined);
    } else if (copy.type === "skill" || copy.type === "mcp") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-hikoo-hand-of-ai",
          itemId: copy.localId,
          tab: copy.type,
        })
        .catch(() => undefined);
    }
  };

  async function handleUninstall(copy: MarketAdoptedCopy) {
    if (!bridge || copy.type !== "identity_template" || uninstallingKey) return;
    const key = copyKey(copy);
    setUninstallingKey(key);
    onBusy(true);
    try {
      await bridge.invoke("core.identities.remove", { identity: copy.localId, removeBrowsers });
      await bridge.invoke("market.adopted.forget", { type: copy.type, localId: copy.localId }).catch(() => undefined);
      setConfirmKey(null);
      setRemoveBrowsers(false);
      if (selected?.localId === copy.localId && selected.type === copy.type) onClose();
      toast.push({ tone: "ok", text: en ? `Removed local identity “${copy.localId}”.` : `已卸载本机身份「${copy.localId}」。` });
      onApplied();
    } catch (failure) {
      toast.push({ tone: "error", text: errorText(failure) });
    } finally {
      setUninstallingKey(null);
      onBusy(false);
    }
  }

  const activeKey = activeCopy ? copyKey(activeCopy) : null;
  const confirming = Boolean(activeKey && confirmKey === activeKey);
  const busyHere = Boolean(activeKey && uninstallingKey === activeKey);

  const detail = !activeCopy ? (
    <EmptyState
      center
      title={en ? "Select an installed resource" : "选择左侧已安装条目查看详情"}
      text={
        evaluationEnabled
          ? (en ? "Review version status, upgrades, evaluations, and local actions." : "可在此查看版本状态、升级差异、发起评测或管理本机副本。")
          : (en ? "Review version status, upgrades, and local actions." : "可在此查看版本状态、升级差异或管理本机副本。")
      }
    />
  ) : showUpgradePreview && activeCanUpgrade && activeCopy.update ? (
    <MarketInstallPanel
      key={previewKey}
      pin={activeCopy.update}
      subjectMeta={{ id: activeCopy.update.id, name: activeCopy.name, type: activeCopy.type }}
      initialLocalId={activeCopy.localId}
      versions={[]}
      active
      onSelect={() => undefined}
      onCancel={() => setShowUpgradePreview(false)}
      onInstalled={() => {
        setShowUpgradePreview(false);
        onApplied();
      }}
      onBusy={onBusy}
      onViewLocalIdentity={onViewLocalIdentity}
    />
  ) : (
    <section className="market-inspector" aria-label={activeCopy.name ?? activeCopy.base.id}>
      {tier === "mobile" && (
        <div className="market-mobile-back">
          <Button size="small" variant="quiet" onClick={() => setMobileView("list")}>
            ← {en ? "List" : "返回列表"}
          </Button>
        </div>
      )}
      <div className="market-adopted-detail-head">
        <h2>{activeCopy.name ?? activeCopy.base.id}</h2>
        <div className="market-adopted-detail-badges">
          <StatusBadge tone="idle">{marketTypeName(activeCopy.type, en)}</StatusBadge>
          {activeIsPreset ? (
            <StatusBadge tone="idle">{en ? "Managed locally" : "本机自管"}</StatusBadge>
          ) : activeCanUpgrade ? (
            <StatusBadge tone="waiting">{pt("path.card.hasUpdate")}</StatusBadge>
          ) : (
            <StatusBadge tone="ok">{en ? "Up to date" : "已是最新"}</StatusBadge>
          )}
        </div>
      </div>

      <dl className="market-adopted-detail-meta">
        <dt>{en ? "Local copy" : "本机副本"}</dt>
        <dd><code>{activeCopy.localId}</code></dd>
        <dt>{en ? "Installed version" : "当前版本"}</dt>
        <dd className="market-num">
          v{activeCopy.base.version}
          {activeCanUpgrade && activeCopy.update && <> → v{activeCopy.update.version}</>}
        </dd>
        <dt>{en ? "Market source" : "市场来源"}</dt>
        <dd><code>{activeCopy.base.id}</code></dd>
      </dl>

      {activeIsPreset && (
        <p className="market-field-note">
          {en
            ? "Provider presets are installed once and maintained locally in Gate of AI without upstream upgrades."
            : "供应商预设仅装一次，安装后即作为你在万径通中自行维护的网关，不随上游升级。"}
        </p>
      )}

      <div className="market-actions">
        {activeCanUpgrade && (
          <Button
            size="small"
            variant="primary"
            disabled={busy || !!error}
            onClick={() => setShowUpgradePreview(true)}
          >
            {pt("path.adopted.preview")}
          </Button>
        )}
        {activeIsPreset && (
          <Button
            size="small"
            variant="primary"
            disabled={busy}
            onClick={() => openLocalResource(activeCopy)}
          >
            {en ? "Manage in Gate of AI ↗" : "前往万径通查看 ↗"}
          </Button>
        )}
        {!activeIsPreset && (bridge || (activeCopy.type === "identity_template" && onViewLocalIdentity)) && (
          <Button
            size="small"
            variant={activeCanUpgrade ? "quiet" : "primary"}
            disabled={busy}
            onClick={() => openLocalResource(activeCopy)}
          >
            {activeCopy.type === "identity_template"
              ? (en ? "Configure in Path of AI" : "前往命途查看")
              : activeCopy.type === "group_template"
                ? (en ? "View in Templates" : "前往模板页查看")
                : activeCopy.type === "secretary_template"
                  ? (en ? "View in Secretary" : "前往秘书页查看")
                  : (en ? "Open in Hand of AI" : "前往 AI之手 查看")}
          </Button>
        )}
        {evaluationEnabled && assessmentSubjectType(activeCopy.base.id) && (
          <Button
            size="small"
            variant="quiet"
            disabled={busy}
            onClick={() => openCopyEvaluation(activeCopy)}
          >
            {en ? "Evaluate" : "评测"}
          </Button>
        )}
        <Button
          size="small"
          variant="quiet"
          disabled={busy}
          onClick={() => onMarket((!activeIsPreset && activeCopy.update) || activeCopy.base)}
        >
          {en ? "Open in Market" : "在市场查看"}
        </Button>
        {activeCopy.type === "identity_template" && bridge && !confirming && (
          <Button
            size="small"
            variant="quiet"
            disabled={busy}
            onClick={() => {
              setRemoveBrowsers(false);
              setConfirmKey(activeKey);
            }}
          >
            {en ? "Uninstall" : "卸载"}
          </Button>
        )}
      </div>

      {confirming && (
        <div className="market-uninstall-confirm market-adopted-confirm">
          <label className="market-check">
            <input
              type="checkbox"
              checked={removeBrowsers}
              disabled={busyHere}
              onChange={(e) => setRemoveBrowsers(e.target.checked)}
            />
            <span>{en ? "Also delete browser profile (kept locally by default)" : "同时删除浏览器资料（默认保留本机资料目录）"}</span>
          </label>
          <div className="market-installed-actions">
            <Button size="small" variant="danger" busy={busyHere} onClick={() => void handleUninstall(activeCopy)}>
              {en ? "Confirm" : "确认卸载"}
            </Button>
            <Button
              size="small"
              variant="quiet"
              disabled={busyHere}
              onClick={() => {
                setRemoveBrowsers(false);
                setConfirmKey(null);
              }}
            >
              {en ? "Cancel" : "取消"}
            </Button>
          </div>
        </div>
      )}
    </section>
  );

  return (
    <div className="paper-scroll-body sp-market-market">
      <div className="sp-instrument">
        <ListDetailLayout
          workbench
          splitShare={tier === "tablet" ? 40 : 34}
          mode={copies.length > 0 ? viewMode : "list"}
          onModeChange={setViewMode}
          mobileView={mobileView}
          listTitle={pt("path.tab.adopted")}
          listCount={copies.length}
          listActions={
            <>
              {count > 0 && <StatusBadge tone="waiting">{pt("path.adopted.count", { count })}</StatusBadge>}
              <Button size="small" busy={loading} disabled={busy} onClick={() => void reload(true)}>
                {pt("path.adopted.refresh")}
              </Button>
            </>
          }
          list={
            <>
              {(error || catalogUnavailable) && (
                <p className="market-issue" role="alert">
                  {error || pt("path.adopted.unavailable")}
                </p>
              )}
              {!copies.length && !loading && (
                <EmptyState
                  center
                  title={pt("path.adopted.empty")}
                  actions={<Button onClick={() => onMarket()}>{pt("path.tab.market")}</Button>}
                />
              )}
              {copies.length > 0 && (
                <ul className="market-adopted-copies" aria-label={pt("path.tab.adopted")}>
                  {copies.map((copy) => {
                    const key = copyKey(copy);
                    const isSelected = activeKey === key;
                    const upgradable = hasUpgradeAvailable(copy);
                    return (
                      <li
                        key={key}
                        tabIndex={busy ? -1 : 0}
                        className={isSelected ? "is-selected" : undefined}
                        aria-current={isSelected ? "true" : undefined}
                        onClick={() => {
                          if (busy) return;
                          onPreview(copy);
                          setMobileView("detail");
                          if (viewMode === "list") setViewMode("split");
                        }}
                        onKeyDown={(event) => {
                          if (busy || (event.key !== "Enter" && event.key !== " ")) return;
                          event.preventDefault();
                          onPreview(copy);
                          setMobileView("detail");
                          if (viewMode === "list") setViewMode("split");
                        }}
                      >
                        <div>
                          <strong>{copy.name ?? copy.base.id}</strong>
                          <p className="market-num">
                            {marketTypeName(copy.type, en)} · <code>{copy.localId}</code> · v{copy.base.version}
                            {upgradable && copy.update && <> → v{copy.update.version}</>}
                          </p>
                        </div>
                        {upgradable && (
                          <StatusBadge tone="waiting">{pt("path.card.hasUpdate")}</StatusBadge>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          }
          detail={detail}
        />
      </div>
    </div>
  );
}
