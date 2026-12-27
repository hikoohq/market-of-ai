import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isEvaluationFeatureEnabled } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  MarketInstallPanel as SharedMarketInstallPanel,
  usePaperToast,
  useUiBridge,
  useUiLocale,
  type MarketInstaller,
  type MarketTarget,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  describeSecretaryUninstallPreview,
  formatSecretaryIdentityMatchLabel,
  isNotFoundMarketError,
  normalizeConfirmedChannels,
  parseSecretaryChannelConfirmationDetails,
  parseSecretaryDeletePreview,
  parseSecretaryIdentityInUseDetails,
  type MarketSecretaryConfirmedChannel,
  type MarketSecretaryDeletePreview,
  type MarketSecretaryIdentityInUseDetails,
} from "../secretary-uninstall-preview.js";
import type {
  MarketAdoptedType,
  MarketCatalogView,
  MarketInstallResult,
  MarketPin,
  MarketPreview,
  MarketPreviewPackage,
  MarketRelease,
} from "@hikoo-plugins/system-shared/browser";
import { assessmentSubjectType, PURPOSE_LABEL } from "@hikoo-plugins/system-shared/browser";
import { errorText } from "../identity-model.js";
import {
  installedFocusKeyForTarget,
  uninstallAdoptedResource,
  uninstallRuntimePlugin,
  type PluginInventoryItem,
} from "../plugin-inventory.js";
import { MarketSkillLifecycle, type SkillAction } from "./MarketSkillLifecycle.js";
import { MarketFieldLifecycle, type FieldAction } from "./MarketFieldLifecycle.js";
import type { MarketPublicationMode } from "./MarketPublicationPanel.js";
import { resolveUpstreamAttribution } from "../upstream-attribution.js";
import { UpstreamDetailCard } from "./UpstreamAttributionView.js";
import {
  resolveMarketPackageDependencies,
  resolveMarketReferencingTemplates,
  type MarketBrowseHistoryEntry,
  type MarketRelationEntry,
} from "../market-relations.js";
import { MarketHistoryBackBar, MarketPackageRelations } from "./MarketPackageRelations.js";

interface SubjectOverviewMeta {
  id: string;
  name?: string;
  type?: string;
}

type EvaluationMode = "run" | "import";

const TARGET_KIND_TO_ADOPTED_TYPE: Readonly<Record<string, MarketAdoptedType>> = {
  identity: "identity_template",
  skill: "skill",
  mcp: "mcp",
  "group-template": "group_template",
  secretary: "secretary_template",
  gateway: "provider_preset",
};

interface Props {
  pin: MarketPin;
  subjectMeta?: SubjectOverviewMeta;
  bundledPlugin?: PluginInventoryItem;
  catalog?: MarketCatalogView;
  previousEntry?: MarketBrowseHistoryEntry | null;
  historyDepth?: number;
  onHistoryBack?: () => void;
  onJumpPackage?: (target: MarketRelationEntry) => void;
  versions: MarketRelease[];
  initialLocalId?: string;
  onSelect: (pin: MarketPin) => void;
  active: boolean;
  onCancel: () => void;
  onInstalled: () => void | Promise<void>;
  onBusy: (busy: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onAuthorRevision?: (resource: FieldAction["resource"]) => void;
  onSkillContribution?: () => void;
  onOpenPublishForCopy?: (mode: MarketPublicationMode, localId: string) => void;
  onViewLocalIdentity?: (localId: string) => void;
  onManageInstalled?: (itemId?: string) => void;
}

export function MarketInstallPanel({
  pin,
  subjectMeta,
  bundledPlugin,
  catalog,
  previousEntry,
  historyDepth,
  onHistoryBack,
  onJumpPackage,
  versions,
  initialLocalId,
  onSelect,
  active,
  onCancel,
  onInstalled,
  onBusy,
  onDirtyChange,
  onAuthorRevision,
  onSkillContribution,
  onOpenPublishForCopy,
  onViewLocalIdentity,
  onManageInstalled,
}: Props) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  const [latestPreview, setLatestPreview] = useState<MarketPreview>();
  const [installingBundled, setInstallingBundled] = useState(false);
  const [sharedBusy, setSharedBusy] = useState(false);
  const [secretaryChannelPreviews, setSecretaryChannelPreviews] = useState<
    Record<string, { preview: MarketSecretaryDeletePreview; staleChanged?: boolean }>
  >({});
  const [armedSecretaryUninstallId, setArmedSecretaryUninstallId] = useState<string | null>(null);
  const [uninstallingSecretaryId, setUninstallingSecretaryId] = useState<string | null>(null);
  const [identityInUseBlock, setIdentityInUseBlock] = useState<{
    targetId: string;
    details: MarketSecretaryIdentityInUseDetails;
  } | null>(null);
  const busySourcesRef = useRef({ bundled: false, shared: false, lifecycle: false, uninstall: false });
  const updateBusy = useCallback(
    (source: "bundled" | "shared" | "lifecycle" | "uninstall", next: boolean) => {
      busySourcesRef.current[source] = next;
      if (source === "shared") setSharedBusy(next);
      onBusy(
        busySourcesRef.current.bundled ||
          busySourcesRef.current.shared ||
          busySourcesRef.current.lifecycle ||
          busySourcesRef.current.uninstall,
      );
    },
    [onBusy],
  );
  useEffect(
    () => () => {
      const state = busySourcesRef.current;
      if (state.bundled || state.shared || state.lifecycle || state.uninstall) {
        state.bundled = false;
        state.shared = false;
        state.lifecycle = false;
        state.uninstall = false;
        onBusy(false);
      }
    },
    [onBusy],
  );
  const anyInstallBusy = installingBundled || sharedBusy || Boolean(uninstallingSecretaryId);
  const installer = useMemo<MarketInstaller<MarketPreviewPackage> | null>(
    () =>
      bridge && {
        preview: async (request) => {
          const merged = initialLocalId
            ? {
                ...request,
                options: {
                  ...request.options,
                  localIds: { [pin.id]: initialLocalId, ...request.options?.localIds },
                },
              }
            : request;
          const next = await bridge.invoke<MarketPreview>("market.preview", { ...merged });
          setLatestPreview(next);
          return next;
        },
        install: (request) => {
          const merged = initialLocalId
            ? {
                ...request,
                options: {
                  ...request.options,
                  localIds: { [pin.id]: initialLocalId, ...request.options?.localIds },
                },
              }
            : request;
          return bridge.invoke<MarketInstallResult>("market.install", { ...merged });
        },
      },
    [bridge, initialLocalId, pin.id],
  );
  const [skillAction, setSkillAction] = useState<SkillAction>();
  const [fieldAction, setFieldAction] = useState<FieldAction>();
  const [refreshKey, setRefreshKey] = useState(0);
  const editing = Boolean(skillAction || fieldAction);
  const assessmentType = assessmentSubjectType(pin.id);
  const evaluationEnabled = isEvaluationFeatureEnabled();
  const currentTarget =
    latestPreview &&
    latestPreview.pin.id === pin.id &&
    latestPreview.pin.version === pin.version &&
    latestPreview.pin.commit === pin.commit
      ? latestPreview.target
      : undefined;

  const navigateLocalTarget = useCallback(
    (target: MarketTarget, pkg?: Pick<MarketPreviewPackage, "id" | "type">) => {
      if (target.kind === "identity") {
        if (onViewLocalIdentity) {
          onViewLocalIdentity(target.id);
        } else {
          void bridge
            ?.invoke("shell.navigate", {
              pageId: "plugin-hikoo-path-of-ai",
              tab: "identities",
              itemId: target.id,
            })
            .catch(() => undefined);
        }
        return;
      }
      if (!bridge) return;
      if (target.kind === "group-template") {
        void bridge
          .invoke("shell.navigate", {
            pageId: "written-templates",
            section: "templates",
            tab: "mine",
            itemId: target.id,
          })
          .catch(() => undefined);
      } else if (target.kind === "secretary") {
        void bridge
          .invoke("shell.navigate", {
            pageId: "written-secretary",
            section: "secretary",
            secretaryId: target.id,
            tab: "mine",
          })
          .catch(() => undefined);
      } else if (target.kind === "gateway") {
        void bridge
          .invoke("shell.navigate", {
            pageId: "plugin-hikoo-gate-of-ai",
            itemId: target.id,
          })
          .catch(() => undefined);
      } else if (target.kind === "skill" || target.kind === "mcp") {
        void bridge
          .invoke("shell.navigate", {
            pageId: "plugin-hikoo-hand-of-ai",
            itemId: target.id,
            tab: target.kind,
          })
          .catch(() => undefined);
      } else if (target.kind === "plugin") {
        const pluginType = pkg?.type ?? currentTarget?.type ?? subjectMeta?.type;
        const pluginPkgId = pkg?.id ?? pin.id;
        if (pluginType === "channel" || pluginPkgId.startsWith("channels/")) {
          void bridge
            .invoke("shell.navigate", {
              pageId: "written-secretary",
              section: "secretary",
              tab: "channels",
            })
            .catch(() => undefined);
        } else if (pluginType === "harness_adapter" || pluginPkgId.startsWith("harness-adapters/")) {
          void bridge
            .invoke("shell.navigate", {
              pageId: "plugin-hikoo-path-of-ai",
              tab: "harness",
            })
            .catch(() => undefined);
        } else if (onManageInstalled) {
          onManageInstalled(installedFocusKeyForTarget("plugin", target.id));
        } else {
          void bridge
            .invoke("shell.navigate", {
              pageId: "market",
              tab: "installed",
              itemId: installedFocusKeyForTarget("plugin", target.id),
            })
            .catch(() => undefined);
        }
      }
    },
    [bridge, currentTarget?.type, onManageInstalled, onViewLocalIdentity, pin.id, subjectMeta?.type],
  );

  const openMarketEvaluation = (targetPin: MarketPin, mode: EvaluationMode) => {
    if (!evaluationEnabled || !bridge) return;
    void bridge
      .invoke<{ evaluationOpen?: boolean }>("shell.overlay.setEvaluation", {
        open: true,
        request: {
          action: "market",
          itemId: targetPin.id,
          intentVersion: targetPin.version,
          intentCommit: targetPin.commit,
          mode,
          subjectName: subjectMeta?.name ?? targetPin.id,
          subjectType: subjectMeta?.type,
          originBookmark: "market",
        },
      })
      .then((res) => {
        if (!res?.evaluationOpen) void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined);
      })
      .catch(() => void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined));
  };

  const handleManageInstalled = useCallback(
    (rawItemId?: string) => {
      if (!onManageInstalled) return;
      const trimmed = rawItemId?.trim();
      if (!trimmed) {
        onManageInstalled(undefined);
        return;
      }
      if (trimmed.startsWith("plugin:") || trimmed.startsWith("adopted:")) {
        onManageInstalled(trimmed);
        return;
      }
      const pkgType = currentTarget?.type ?? subjectMeta?.type;
      if (pkgType === "channel" || pkgType === "harness_adapter" || pkgType === "system_plugin") {
        onManageInstalled(`plugin:${trimmed}`);
        return;
      }
      if (
        pkgType === "skill" ||
        pkgType === "mcp" ||
        pkgType === "identity_template" ||
        pkgType === "group_template" ||
        pkgType === "secretary_template" ||
        pkgType === "provider_preset"
      ) {
        onManageInstalled(`adopted:${pkgType}/${trimmed}`);
        return;
      }
      onManageInstalled(trimmed);
    },
    [currentTarget?.type, onManageInstalled, subjectMeta?.type],
  );

  const handleInstallBundledQuick = async () => {
    if (!bridge || !bundledPlugin || anyInstallBusy) return;
    setInstallingBundled(true);
    updateBusy("bundled", true);
    try {
      await bridge.invoke("throne.plugins.installBundled", { id: bundledPlugin.id });
      toast.push({
        tone: "ok",
        text: en
          ? `Installed bundled plugin “${bundledPlugin.name}”.`
          : `已安装随壳内置插件「${bundledPlugin.name}」。`,
      });
      setRefreshKey((key) => key + 1);
      await onInstalled();
    } catch (failure) {
      toast.push({ tone: "error", text: errorText(failure) });
    } finally {
      setInstallingBundled(false);
      updateBusy("bundled", false);
    }
  };

  const copyDisplayName = (row: { localId: string; baseDocument?: Record<string, unknown> }, fallbackName: string): string => {
    const docName = typeof row.baseDocument?.name === "string" ? row.baseDocument.name.trim() : "";
    return docName || fallbackName?.trim() || row.localId;
  };

  useEffect(() => {
    setSecretaryChannelPreviews({});
    setArmedSecretaryUninstallId(null);
    setIdentityInUseBlock(null);
  }, [pin.id, pin.version, pin.commit, refreshKey]);

  const installedSecretaryIdsKey =
    currentTarget?.type === "secretary_template"
      ? (currentTarget.templateInstances ?? [])
          .filter((row) => row.resourceType === "secretary_template")
          .map((row) => row.localId)
          .join("\0")
      : "";

  useEffect(() => {
    if (!bridge || !active || !installedSecretaryIdsKey) return;
    let cancelled = false;
    const ids = installedSecretaryIdsKey.split("\0").filter(Boolean);
    void Promise.all(
      ids.map(async (localId) => {
        try {
          const raw = await bridge.invoke<unknown>("market.secretaries.previewDelete", { id: localId });
          const parsed = parseSecretaryDeletePreview(raw);
          return parsed && parsed.affectedChannels.length > 0 ? ([localId, parsed] as const) : null;
        } catch {
          return null;
        }
      }),
    ).then((rows) => {
      if (cancelled) return;
      const next: Record<string, { preview: MarketSecretaryDeletePreview }> = {};
      for (const row of rows) {
        if (row) next[row[0]] = { preview: row[1] };
      }
      setSecretaryChannelPreviews(next);
    });
    return () => {
      cancelled = true;
    };
  }, [active, bridge, installedSecretaryIdsKey, refreshKey]);

  const handleConfirmSecretaryChannelUninstall = useCallback(
    async (localId: string, displayName: string, preview: MarketSecretaryDeletePreview) => {
      if (!bridge || anyInstallBusy) return;
      setUninstallingSecretaryId(localId);
      updateBusy("uninstall", true);
      try {
        const result = await uninstallAdoptedResource(bridge, "secretary_template", localId, {
          confirmedChannels: normalizeConfirmedChannels(preview.affectedChannels),
        });
        setSecretaryChannelPreviews((prev) => {
          const next = { ...prev };
          delete next[localId];
          return next;
        });
        setArmedSecretaryUninstallId((prev) => (prev === localId ? null : prev));
        if (result.receiptPending) {
          toast.push({
            id: "market-uninstall-receipt-pending",
            tone: "warn",
            text: en
              ? `Removed “${displayName}”, but the market adoption receipt is still syncing. Refresh Installed later.`
              : `「${displayName}」本机资源已删除，仅市场回执尚未同步，无需重复卸载。`,
          });
        } else if (result.alreadyMissing) {
          toast.push({
            tone: "info",
            text: en
              ? `“${displayName}” was already absent locally; cleaned up its market record.`
              : `「${displayName}」在本机已不存在，已清理市场安装记录。`,
          });
        } else {
          const channelCount = result.unboundChannels?.length ?? preview.affectedChannels.length;
          toast.push({
            id: "market-uninstall-ok",
            tone: "ok",
            text:
              channelCount > 0
                ? (en
                    ? `Uninstalled secretary “${displayName}” (${channelCount} channel binding(s) updated). Other data in ~/.hikoo was untouched.`
                    : `已卸载秘书「${displayName}」（同步处理 ${channelCount} 个关联渠道绑定），其余 ~/.hikoo 用户数据不受影响。`)
                : (en
                    ? `Uninstalled secretary “${displayName}”. Other data in ~/.hikoo was untouched.`
                    : `已卸载秘书「${displayName}」，其余 ~/.hikoo 用户数据不受影响。`),
          });
        }
        setRefreshKey((key) => key + 1);
        try {
          await onInstalled();
        } catch {
          // Deletion succeeded; refresh errors must not turn uninstall into a failure.
        }
      } catch (failure) {
        const stalePreview = parseSecretaryChannelConfirmationDetails(failure);
        if (stalePreview) {
          setSecretaryChannelPreviews((prev) => ({
            ...prev,
            [localId]: { preview: stalePreview, staleChanged: true },
          }));
          setArmedSecretaryUninstallId(localId);
          toast.push({ tone: "warn", text: errorText(failure) });
          return;
        }
        toast.push({ tone: "error", text: errorText(failure) });
      } finally {
        setUninstallingSecretaryId(null);
        updateBusy("uninstall", false);
      }
    },
    [anyInstallBusy, bridge, en, onInstalled, toast, updateBusy],
  );

  const handleUninstallLocal = useCallback(
    async (
      target: MarketTarget,
      uninstallOptions?: { removeBrowsers?: boolean; confirmedChannels?: readonly MarketSecretaryConfirmedChannel[] },
    ) => {
      if (!bridge) return;
      if (target.kind === "plugin") {
        await uninstallRuntimePlugin(bridge, target.id, en);
      } else {
        const adoptedType = TARGET_KIND_TO_ADOPTED_TYPE[target.kind];
        if (!adoptedType) {
          throw new Error(
            en
              ? "Unsupported resource type for local uninstall."
              : "暂不支持在此卸载该资源类型。",
          );
        }
        if (target.kind === "secretary" && !uninstallOptions?.confirmedChannels) {
          let previewRaw: unknown;
          try {
            previewRaw = await bridge.invoke<unknown>("market.secretaries.previewDelete", { id: target.id });
          } catch (failure) {
            if (!isNotFoundMarketError(failure)) throw failure;
          }
          const preview = parseSecretaryDeletePreview(previewRaw);
          if (preview && preview.affectedChannels.length > 0) {
            setSecretaryChannelPreviews((prev) => ({ ...prev, [target.id]: { preview } }));
            setArmedSecretaryUninstallId(target.id);
            throw Object.assign(new Error("Secretary channel confirmation required"), {
              code: "FAILED_PRECONDITION",
              details: {
                code: "SECRETARY_CHANNEL_CONFIRMATION_REQUIRED",
                affectedChannels: preview.affectedChannels,
                takeoverSecretary: preview.takeoverSecretary,
              },
            });
          }
        }
        let result;
        try {
          result = await uninstallAdoptedResource(
            bridge,
            adoptedType,
            target.id,
            target.kind === "identity"
              ? { removeBrowsers: Boolean(uninstallOptions?.removeBrowsers) }
              : target.kind === "secretary" && uninstallOptions?.confirmedChannels
                ? { confirmedChannels: uninstallOptions.confirmedChannels }
                : undefined,
          );
        } catch (failure) {
          if (target.kind === "secretary") {
            const stalePreview = parseSecretaryChannelConfirmationDetails(failure);
            if (stalePreview) {
              setSecretaryChannelPreviews((prev) => ({
                ...prev,
                [target.id]: { preview: stalePreview, staleChanged: true },
              }));
              setArmedSecretaryUninstallId(target.id);
            }
          } else if (target.kind === "identity") {
            const inUse = parseSecretaryIdentityInUseDetails(failure);
            if (inUse) {
              setIdentityInUseBlock({ targetId: target.id, details: inUse });
            }
          }
          throw failure;
        }
        if (target.kind === "secretary") {
          setSecretaryChannelPreviews((prev) => {
            if (!(target.id in prev)) return prev;
            const next = { ...prev };
            delete next[target.id];
            return next;
          });
          setArmedSecretaryUninstallId((prev) => (prev === target.id ? null : prev));
        } else if (target.kind === "identity") {
          setIdentityInUseBlock((prev) => (prev?.targetId === target.id ? null : prev));
        }
        if (result.receiptPending) {
          const targetName =
            (target as { name?: string }).name?.trim() ||
            subjectMeta?.name?.trim() ||
            currentTarget?.name?.trim() ||
            (en ? "Unnamed resource" : "未命名资源");
          toast.push({
            id: "market-uninstall-receipt-pending",
            tone: "warn",
            text: en
              ? `Removed “${targetName}”, but the market adoption receipt is still syncing. Refresh Installed later.`
              : `「${targetName}」本机资源已删除，仅市场回执尚未同步，无需重复卸载。`,
          });
        }
      }
      try {
        await onInstalled();
      } catch {
        // Deletion succeeded; refresh errors must not turn uninstall into a failure.
      }
    },
    [bridge, currentTarget?.name, en, onInstalled, subjectMeta?.name, toast],
  );

  const pinnedRelease =
    versions.find((r) => r.version === pin.version && r.commit_sha === pin.commit) ??
    versions.find((r) => r.commit_sha === pin.commit);
  const topUpstreamAttribution = resolveUpstreamAttribution(currentTarget?.upstream ?? pinnedRelease?.upstream);
  const heroDescForDedup = (
    currentTarget?.skillSource?.description ??
    currentTarget?.mcpSource?.description ??
    currentTarget?.providerSource?.description ??
    currentTarget?.summary
  )?.trim();
  const rawReleaseSummary = currentTarget?.summary?.trim();
  const topReleaseSummary =
    rawReleaseSummary && rawReleaseSummary !== heroDescForDedup ? rawReleaseSummary : undefined;
  const packageDependencies = useMemo(
    () => (onJumpPackage ? resolveMarketPackageDependencies({ pin, preview: latestPreview, catalog, en }) : []),
    [catalog, en, latestPreview, onJumpPackage, pin],
  );
  const referencingTemplates = useMemo(
    () => (onJumpPackage ? resolveMarketReferencingTemplates({ targetId: pin.id, catalog, en }) : []),
    [catalog, en, onJumpPackage, pin.id],
  );

  return (
    <>
      {skillAction && (
        <MarketSkillLifecycle
          action={skillAction}
          onBusy={(next) => updateBusy("lifecycle", next)}
          onClose={() => setSkillAction(undefined)}
          onContribution={() => {
            setSkillAction(undefined);
            setRefreshKey((key) => key + 1);
            onSkillContribution?.();
          }}
        />
      )}
      {fieldAction && (
        <MarketFieldLifecycle
          action={fieldAction}
          onBusy={(next) => updateBusy("lifecycle", next)}
          onClose={() => setFieldAction(undefined)}
          onAuthorRevision={(resource) => {
            setFieldAction(undefined);
            setRefreshKey((key) => key + 1);
            onAuthorRevision?.(resource);
          }}
        />
      )}
      <div hidden={editing} className="market-preview-container">
        {previousEntry && onHistoryBack && (
          <MarketHistoryBackBar
            previousEntry={previousEntry}
            depth={historyDepth}
            disabled={anyInstallBusy}
            en={en}
            onBack={onHistoryBack}
          />
        )}
        {bundledPlugin?.source === "available" && bridge && (
          <div className="market-upstream-banner-wrap">
            <div className="market-bundled-banner" role="region" aria-label={en ? "Bundled plugin quick install" : "随壳内置一键安装"}>
              <div className="market-bundled-banner-copy">
                <strong>{en ? "Bundled with Hikoo" : "随壳内置版本已就绪"}</strong>
                <span>
                  {en
                    ? `Install “${bundledPlugin.name}” immediately offline, or review the online release below.`
                    : `可直接一键安装随壳内置版「${bundledPlugin.name}」，或在下方预览在线市场发行版。`}
                </span>
              </div>
              <Button
                size="small"
                variant="primary"
                busy={installingBundled}
                disabled={anyInstallBusy}
                data-action="market-quick-install-bundled"
                onClick={() => void handleInstallBundledQuick()}
              >
                {en ? "Install bundled" : "一键安装随壳内置"}
              </Button>
            </div>
          </div>
        )}
        {topUpstreamAttribution && (
          <div className="market-upstream-banner-wrap">
            <UpstreamDetailCard
              attribution={topUpstreamAttribution}
              summary={topReleaseSummary}
              en={en}
              openExternal={bridge?.openExternal}
            />
          </div>
        )}
        <SharedMarketInstallPanel
          pin={pin}
          fallbackName={subjectMeta?.name?.trim() || bundledPlugin?.name?.trim() || undefined}
          active={active && !editing && !installingBundled}
          versions={versions}
          installer={installer}
          refreshKey={refreshKey}
          onSelect={onSelect}
          onCancel={onCancel}
          onInstalled={onInstalled}
          onBusy={(next) => updateBusy("shared", next)}
          onDirtyChange={onDirtyChange}
          formatError={errorText}
          onViewLocal={bridge || onViewLocalIdentity ? navigateLocalTarget : undefined}
          onUninstallLocal={bridge ? handleUninstallLocal : undefined}
          onManageInstalled={onManageInstalled ? handleManageInstalled : undefined}
          renderTargetOverview={(p) => {
            const shownSummary = (p.skillSource?.description ?? p.mcpSource?.description ?? p.providerSource?.description ?? p.summary)?.trim();
            const showExtraPurpose = Boolean(!p.secretarySource && !p.groupSource && !p.identitySource && p.publishedPurpose && p.publishedPurpose.trim() !== shownSummary);
            return (
              <>
                {showExtraPurpose && (
                  <section className="market-purpose-preview" aria-label={en ? "Template purpose" : "模板用途说明"}>
                    <h3>{PURPOSE_LABEL}</h3>
                    <p className="market-purpose-text">{p.publishedPurpose}</p>
                  </section>
                )}
                {onJumpPackage && (packageDependencies.length > 0 || referencingTemplates.length > 0) && (
                  <MarketPackageRelations
                    dependencies={packageDependencies}
                    referencedBy={referencingTemplates}
                    disabled={anyInstallBusy}
                    en={en}
                    onJump={onJumpPackage}
                  />
                )}
                {evaluationEnabled && p.id === pin.id && assessmentType && (
                  <div className="market-evaluation">
                    <h4>{en ? "Scenario evaluation" : "情景评测"}</h4>
                    <p className="market-field-note">
                      {en
                        ? "Evaluation responses and reports are saved locally first; you decide whether to keep them local or share them."
                        : "情景评测作答与报告先保存在本机，完成后可由你自行决定保留本机，或提交为网页私有 / 公开报告。"}
                    </p>
                    <div className="market-actions">
                      <Button size="small" variant="primary" onClick={() => openMarketEvaluation(pin, "run")}>
                        {en ? "Start evaluation" : "开始评测"}
                      </Button>
                      <Button size="small" variant="quiet" onClick={() => openMarketEvaluation(pin, "import")}>
                        {en ? "Submit existing eval" : "提交已有评测"}
                      </Button>
                    </div>
                  </div>
                )}
              </>
            );
          }}
          renderInstalledActions={({ target }, { pkg: p, options, edit, totalCopies }) => {
            const selectButton =
              totalCopies > 1 ? (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() =>
                    edit({
                      ...options,
                      ...(target.kind === "mcp" ? { workspace: undefined } : {}),
                      localIds: { ...options.localIds, [p.id]: target.id },
                    })
                  }
                >
                  {en ? "Select copy" : "选择此副本"}
                </Button>
              ) : null;
            if (target.kind === "skill") {
              return (
                <>
                  {selectButton}
                  {onOpenPublishForCopy ? (
                    <Button size="small" variant="quiet" onClick={() => onOpenPublishForCopy("skillContribution", target.id)}>
                      {en ? "Propose / Publish update" : "提改进 / 发布新版"}
                    </Button>
                  ) : (
                    <Button size="small" variant="quiet" onClick={() => setSkillAction({ mode: "contribution", localId: target.id })}>
                      {en ? "Select contribution changes" : "选取贡献改动"}
                    </Button>
                  )}
                </>
              );
            }
            if (target.kind === "mcp") {
              return (
                <>
                  {selectButton}
                  {onOpenPublishForCopy ? (
                    <Button size="small" variant="quiet" onClick={() => onOpenPublishForCopy("mcpRevision", target.id)}>
                      {en ? "Propose / Publish update" : "提改进 / 发布新版"}
                    </Button>
                  ) : (
                    <Button size="small" variant="quiet" onClick={() => setFieldAction({ resource: "mcp", mode: "contribution", localId: target.id })}>
                      {en ? "Select MCP changes" : "选取 MCP 贡献改动"}
                    </Button>
                  )}
                </>
              );
            }
            if (target.kind === "identity") {
              return (
                <>
                  {selectButton}
                  {onOpenPublishForCopy ? (
                    <Button size="small" variant="quiet" onClick={() => onOpenPublishForCopy("identityRevision", target.id)}>
                      {en ? "Propose / Publish update" : "提改进 / 发布新版"}
                    </Button>
                  ) : (
                    <Button size="small" variant="quiet" onClick={() => setFieldAction({ resource: "identity", mode: "contribution", localId: target.id })}>
                      {en ? "Select identity changes" : "选取身份贡献改动"}
                    </Button>
                  )}
                </>
              );
            }
            const tplRow = p.templateInstances?.find((row) => row.localId === target.id);
            if (tplRow) {
              return (
                <>
                  {selectButton}
                  {onOpenPublishForCopy ? (
                    <Button
                      size="small"
                      variant="quiet"
                      onClick={() => onOpenPublishForCopy(`${tplRow.resourceType}Revision`, tplRow.localId)}
                    >
                      {en ? "Propose / Publish update" : "提改进 / 发布新版"}
                    </Button>
                  ) : (
                    <Button
                      size="small"
                      variant="quiet"
                      onClick={() => setFieldAction({ resource: tplRow.resourceType, mode: "contribution", localId: tplRow.localId })}
                    >
                      {en ? "Select template changes" : "选取模板贡献改动"}
                    </Button>
                  )}
                </>
              );
            }
            return selectButton;
          }}
          renderInstalledFooter={({ pkg: p }) => {
            if (p.type === "provider_preset") {
              return (
                <p className="market-field-note">
                  {en
                    ? "Provider presets are installed once and maintained locally in Gateway."
                    : "供应商预设仅安装一次，安装后在网关中自行维护，不提供升级入口。"}
                </p>
              );
            }
            if (p.type === "secretary_template") {
              const affectedRows = (p.templateInstances ?? [])
                .filter((row) => row.resourceType === "secretary_template" && secretaryChannelPreviews[row.localId])
                .map((row) => ({
                  row,
                  displayName: copyDisplayName(row, p.name),
                  entry: secretaryChannelPreviews[row.localId],
                }));
              if (affectedRows.length === 0) return null;
              return (
                <>
                  {affectedRows.map(({ row, displayName, entry }) => {
                    const copy = describeSecretaryUninstallPreview(entry.preview, displayName, en);
                    const armed = armedSecretaryUninstallId === row.localId;
                    const busyHere = uninstallingSecretaryId === row.localId;
                    return (
                      <div key={row.localId} className="market-uninstall-preview" role="alert" data-secretary-channel-preview="">
                        {entry.staleChanged && (
                          <span className="market-uninstall-preview-stale">
                            {en
                              ? "Linked channel bindings changed before uninstall. Review the latest destination below and confirm again:"
                              : "渠道绑定状态在提交前发生了变化，请核对最新去向后再次确认："}
                          </span>
                        )}
                        <span>{copy.summaryText}</span>
                        <div className="market-uninstall-preview-list">
                          {copy.accountLines.map((line, idx) => (
                            <span key={idx} className="market-uninstall-preview-item">{line}</span>
                          ))}
                        </div>
                        <div className="market-uninstall-preview-actions">
                          {bridge && (
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={anyInstallBusy}
                              onClick={() => {
                                void bridge
                                  .invoke("shell.navigate", { pageId: "written-secretary", section: "secretary", tab: "channels" })
                                  .catch(() => undefined);
                              }}
                            >
                              {en ? "Manage channel bindings first ↗" : "先去处理外部渠道绑定 ↗"}
                            </Button>
                          )}
                          {armed ? (
                            <>
                              <Button
                                size="small"
                                variant="danger"
                                busy={busyHere}
                                disabled={anyInstallBusy && !busyHere}
                                onClick={() => void handleConfirmSecretaryChannelUninstall(row.localId, displayName, entry.preview)}
                              >
                                {copy.confirmLabel}
                              </Button>
                              <Button
                                size="small"
                                variant="quiet"
                                disabled={busyHere}
                                onClick={() => setArmedSecretaryUninstallId(null)}
                              >
                                {en ? "Cancel" : "取消"}
                              </Button>
                            </>
                          ) : (
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={anyInstallBusy}
                              onClick={() => setArmedSecretaryUninstallId(row.localId)}
                            >
                              {en ? "Uninstall with this plan" : "按此去向卸载"}
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </>
              );
            }
            if (p.type === "identity_template" && identityInUseBlock) {
              return (
                <div className="market-uninstall-preview is-error" role="alert" data-identity-in-use="">
                  <span>
                    {en
                      ? "Cannot uninstall yet: the following secretar(ies) still bind this identity. Rebind them first, then retry:"
                      : "暂无法卸载：以下秘书仍绑定了该身份。请先前往为相关秘书改绑其他身份后再重试："}
                  </span>
                  <div className="market-uninstall-preview-list">
                    {identityInUseBlock.details.secretaries.map((sec) => (
                      <div key={sec.id} className="market-uninstall-preview-item">
                        <span>{sec.name} · {formatSecretaryIdentityMatchLabel(sec.match, en)}</span>
                        {bridge && (
                          <Button
                            size="small"
                            variant="quiet"
                            onClick={() => {
                              void bridge
                                .invoke("shell.navigate", {
                                  pageId: "written-secretary",
                                  section: "secretary",
                                  secretaryId: sec.id,
                                  tab: "mine",
                                })
                                .catch(() => undefined);
                            }}
                          >
                            {en ? "Rebind ↗" : "去改绑 ↗"}
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              );
            }
            return null;
          }}
          renderPackageControls={({ pkg: p, options, edit }) =>
            p.id === pin.id ? null : (
              <>
                {!!p.skillInstances?.length && p.skillInstances.length > 1 && (
                  <ul className="market-skill-copies" aria-label={en ? "Local Skill copies" : "本机 Skill 副本"}>
                    {p.skillInstances.map((row) => (
                      <li key={row.localId}>
                        <span title={row.localId}>{copyDisplayName(row, p.name)}</span> <small>v{row.base.version}</small>
                        <Button size="small" onClick={() => edit({ ...options, localIds: { ...options.localIds, [p.id]: row.localId } })}>
                          {en ? "Select copy" : "选择此副本"}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {!!p.mcpInstances?.length && p.mcpInstances.length > 1 && (
                  <ul className="market-skill-copies" aria-label={en ? "Local MCP copies" : "本机 MCP 副本"}>
                    {p.mcpInstances.map((row) => (
                      <li key={row.localId}>
                        <span title={row.localId}>{copyDisplayName(row, p.name)}</span> <small>v{row.base.version}</small>
                        <Button
                          size="small"
                          onClick={() => edit({ ...options, workspace: undefined, localIds: { ...options.localIds, [p.id]: row.localId } })}
                        >
                          {en ? "Select copy" : "选择此副本"}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {!!p.identityInstances?.length && p.identityInstances.length > 1 && (
                  <ul className="market-skill-copies" aria-label={en ? "Local identity copies" : "本机身份模板副本"}>
                    {p.identityInstances.map((row) => (
                      <li key={row.localId}>
                        <span title={row.localId}>{copyDisplayName(row, p.name)}</span> <small>v{row.base.version}</small>
                        <Button size="small" onClick={() => edit({ ...options, localIds: { ...options.localIds, [p.id]: row.localId } })}>
                          {en ? "Select copy" : "选择此副本"}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )
          }
          renderResultActions={(p) => (
            <span className="market-result-handoff">
              {p.type === "identity_template" &&
                p.targets
                  .filter((t) => t.kind === "identity")
                  .map((t) => (
                    <Button
                      key={`id-handoff-${t.id}`}
                      size="small"
                      variant="primary"
                      onClick={() => navigateLocalTarget(t)}
                    >
                      {en ? "Configure engine in Identities" : "前往身份配置引擎"}
                    </Button>
                  ))}
              {p.type === "secretary_template" &&
                p.targets
                  .filter((t) => t.kind === "secretary")
                  .map((t) => (
                    <Button
                      key={`sec-handoff-${t.id}`}
                      size="small"
                      variant="primary"
                      onClick={() => navigateLocalTarget(t)}
                    >
                      {en ? "Configure & enable in Secretary" : "前往秘书页配置并启用"}
                    </Button>
                  ))}
              {p.type === "group_template" &&
                p.targets
                  .filter((t) => t.kind === "group-template")
                  .map((t) => (
                    <Button
                      key={`tpl-handoff-${t.id}`}
                      size="small"
                      variant="primary"
                      onClick={() => navigateLocalTarget(t)}
                    >
                      {en ? "View & configure in Templates" : "前往模板页查看与配置"}
                    </Button>
                  ))}
              {p.type === "channel" && (
                <Button
                  size="small"
                  variant="primary"
                  onClick={() => {
                    void bridge
                      ?.invoke("shell.navigate", {
                        pageId: "written-secretary",
                        section: "secretary",
                        tab: "channels",
                      })
                      .catch(() => undefined);
                  }}
                >
                  {en ? "Configure channel" : "前往外部渠道配置"}
                </Button>
              )}
              {p.type === "harness_adapter" && (
                <Button
                  size="small"
                  variant="primary"
                  onClick={() => {
                    void bridge
                      ?.invoke("shell.navigate", {
                        pageId: "plugin-hikoo-path-of-ai",
                        tab: "harness",
                      })
                      .catch(() => undefined);
                  }}
                >
                  {en ? "Open in Local Engines" : "前往本机引擎查看"}
                </Button>
              )}
              {p.targets
                .filter((t) => t.kind === "skill" || t.kind === "mcp")
                .map((t) => (
                  <Button
                    key={`hand-handoff-${t.kind}-${t.id}`}
                    size="small"
                    variant="primary"
                    onClick={() => navigateLocalTarget(t)}
                  >
                    {en ? "Open in Tools" : "前往工具查看"}
                  </Button>
                ))}
              {p.targets
                .filter((t) => t.kind === "gateway")
                .map((t) => (
                  <Button
                    key={`gate-handoff-${t.id}`}
                    size="small"
                    variant="primary"
                    onClick={() => navigateLocalTarget(t)}
                  >
                    {en ? "Configure key & enable in Gateway" : "前往网关配置密钥并启用"}
                  </Button>
                ))}
              {evaluationEnabled && p.id === pin.id && assessmentType && (
                <span className="market-result-eval-actions">
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() => openMarketEvaluation({ id: p.id, version: p.version, commit: p.commit }, "run")}
                  >
                    {en ? "Run evaluation" : "运行情景评测"}
                  </Button>
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() => openMarketEvaluation({ id: p.id, version: p.version, commit: p.commit }, "import")}
                  >
                    {en ? "Submit existing eval" : "提交已有评测"}
                  </Button>
                </span>
              )}
              {p.targets
                .filter((t) => t.kind === "skill")
                .map((t) => (
                  <Button key={t.id} size="small" variant="quiet" onClick={() => setSkillAction({ mode: "contribution", localId: t.id })}>
                    {en ? "Select contribution changes" : "选取贡献改动"}
                  </Button>
                ))}
              {p.targets
                .filter((t) => t.kind === "mcp")
                .map((t) => (
                  <Button
                    key={t.id}
                    size="small"
                    variant="quiet"
                    onClick={() => setFieldAction({ resource: "mcp", mode: "contribution", localId: t.id })}
                  >
                    {en ? "Select MCP changes" : "选取 MCP 贡献改动"}
                  </Button>
                ))}
              {p.targets
                .filter((t) => t.kind === "identity")
                .map((t) => (
                  <Button
                    key={t.id}
                    size="small"
                    variant="quiet"
                    onClick={() => setFieldAction({ resource: "identity", mode: "contribution", localId: t.id })}
                  >
                    {en ? "Select identity changes" : "选取身份贡献改动"}
                  </Button>
                ))}
            </span>
          )}
        />
      </div>
    </>
  );
}
