import { useCallback, useMemo, useState } from "react";
import { isEvaluationFeatureEnabled } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  MarketInstallPanel as SharedMarketInstallPanel,
  useUiBridge,
  useUiLocale,
  type MarketInstaller,
  type MarketTarget,
} from "@hikoo-core/ai-weaver-ui/react";
import type {
  MarketInstallResult,
  MarketPin,
  MarketPreview,
  MarketPreviewPackage,
  MarketRelease,
} from "@hikoo-plugins/system-shared/browser";
import { assessmentSubjectType, PURPOSE_LABEL } from "@hikoo-plugins/system-shared/browser";
import { errorText } from "../identity-model.js";
import { MarketSkillLifecycle, type SkillAction } from "./MarketSkillLifecycle.js";
import { MarketFieldLifecycle, type FieldAction } from "./MarketFieldLifecycle.js";
import type { MarketPublicationMode } from "./MarketPublicationPanel.js";
import { resolveUpstreamAttribution } from "../upstream-attribution.js";
import { UpstreamDetailCard } from "./UpstreamAttributionView.js";

interface SubjectOverviewMeta {
  id: string;
  name?: string;
  type?: string;
}

type EvaluationMode = "run" | "import";

interface Props {
  pin: MarketPin;
  subjectMeta?: SubjectOverviewMeta;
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
}

export function MarketInstallPanel({
  pin,
  subjectMeta,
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
}: Props) {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");
  const [latestPreview, setLatestPreview] = useState<MarketPreview>();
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
        } else {
          void bridge
            .invoke("shell.navigate", {
              pageId: "settings",
              tab: "plugins",
            })
            .catch(() => undefined);
        }
      }
    },
    [bridge, currentTarget?.type, onViewLocalIdentity, pin.id, subjectMeta?.type],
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

  const pinnedRelease =
    versions.find((r) => r.version === pin.version && r.commit_sha === pin.commit) ??
    versions.find((r) => r.commit_sha === pin.commit);
  const topUpstreamAttribution = resolveUpstreamAttribution(currentTarget?.upstream ?? pinnedRelease?.upstream);
  const topReleaseSummary = currentTarget?.summary;
  const canUninstallIdentity = Boolean(
    bridge && ((subjectMeta?.type ?? currentTarget?.type) === "identity_template" || pin.id.startsWith("identity-templates/")),
  );

  return (
    <>
      {skillAction && (
        <MarketSkillLifecycle
          action={skillAction}
          onBusy={onBusy}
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
          onBusy={onBusy}
          onClose={() => setFieldAction(undefined)}
          onAuthorRevision={(resource) => {
            setFieldAction(undefined);
            setRefreshKey((key) => key + 1);
            onAuthorRevision?.(resource);
          }}
        />
      )}
      <div hidden={editing} className="market-preview-container">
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
          active={active && !editing}
          versions={versions}
          installer={installer}
          refreshKey={refreshKey}
          onSelect={onSelect}
          onCancel={onCancel}
          onInstalled={onInstalled}
          onBusy={onBusy}
          onDirtyChange={onDirtyChange}
          formatError={errorText}
          onViewLocal={bridge || onViewLocalIdentity ? navigateLocalTarget : undefined}
          onUninstallLocal={
            canUninstallIdentity && bridge
              ? async (target, uninstallOptions) => {
                  if (target.kind !== "identity") {
                    throw new Error(
                      en
                        ? "Uninstall this resource from its local module page or Market."
                        : "请前往对应模块的本地页面或市场中卸载该资源。",
                    );
                  }
                  await bridge.invoke("core.identities.remove", {
                    identity: target.id,
                    removeBrowsers: Boolean(uninstallOptions?.removeBrowsers),
                  });
                  await bridge
                    .invoke("market.adopted.forget", { type: "identity_template", localId: target.id })
                    .catch(() => undefined);
                  try {
                    await onInstalled();
                  } catch {
                    // Deletion succeeded; refresh errors must not turn uninstall into a failure.
                  }
                }
              : undefined
          }
          renderTargetOverview={(p) => (
            <>
              {!p.secretarySource && !p.groupSource && !p.identitySource && p.publishedPurpose && (
                <section className="market-purpose-preview" aria-label={en ? "Template purpose" : "模板用途说明"}>
                  <h3>{PURPOSE_LABEL}</h3>
                  <p className="market-purpose-text">{p.publishedPurpose}</p>
                </section>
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
          )}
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
            if (p.type !== "provider_preset") return null;
            return (
              <p className="market-field-note">
                {en
                  ? "Provider presets are installed once and maintained locally in Gate of AI."
                  : "供应商预设仅安装一次，安装后在万径通中自行维护，不提供升级入口。"}
              </p>
            );
          }}
          renderPackageControls={({ pkg: p, options, edit }) =>
            p.id === pin.id ? null : (
              <>
                {!!p.skillInstances?.length && p.skillInstances.length > 1 && (
                  <ul className="market-skill-copies" aria-label={en ? "Local Skill copies" : "本机 Skill 副本"}>
                    {p.skillInstances.map((row) => (
                      <li key={row.localId}>
                        <code>{row.localId}</code> <small>v{row.base.version}</small>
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
                        <code>{row.localId}</code> <small>v{row.base.version}</small>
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
                        <code>{row.localId}</code> <small>v{row.base.version}</small>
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
                      {en ? "Configure engine in Path of AI" : "前往命途配置引擎"}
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
              {p.targets
                .filter((t) => t.kind === "skill" || t.kind === "mcp")
                .map((t) => (
                  <Button
                    key={`hand-handoff-${t.kind}-${t.id}`}
                    size="small"
                    variant="primary"
                    onClick={() => navigateLocalTarget(t)}
                  >
                    {en ? "Open in Hand of AI" : "前往 AI之手 查看"}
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
                    {en ? "Configure key & enable in Gate of AI" : "前往万径通配置密钥并启用"}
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
