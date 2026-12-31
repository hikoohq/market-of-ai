import { useState, type ReactNode } from "react";
import {
  formatMarketFieldLabel,
  type MarketMergeChoice,
  type MarketMergeFieldItem,
  type MarketOptions,
  type MarketPackage,
  type MarketPreview,
  type MarketSecretaryIdentityConflictState,
  type MarketUpgradeItem,
} from "@hikoo-core/ai-weaver-ui/react";

const LONG_TEXT_CHAR_THRESHOLD = 140;
const LONG_TEXT_EXPAND_CHAR_THRESHOLD = 400;
const LONG_TEXT_EXPAND_LINE_THRESHOLD = 10;
const LONG_TEXT_CONTEXT_LINES = 2;

const PACKAGE_TARGET_KIND: Readonly<Record<string, string>> = {
  identity_template: "identity",
  group_template: "group-template",
  secretary_template: "secretary",
  provider_preset: "gateway",
  skill: "skill",
  mcp: "mcp",
};

export interface TextDiffRegionSummary {
  isLong: boolean;
  changedBefore: string;
  changedAfter: string;
  leadingSame: number;
  trailingSame: number;
  totalBeforeLines: number;
  totalAfterLines: number;
}

export function summarizeTextDiffRegion(before: string, after: string): TextDiffRegionSummary | null {
  if (before === after) return null;
  if (
    before.length <= LONG_TEXT_CHAR_THRESHOLD &&
    after.length <= LONG_TEXT_CHAR_THRESHOLD &&
    !before.includes("\n") &&
    !after.includes("\n")
  ) {
    return null;
  }

  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);
  const minLen = Math.min(beforeLines.length, afterLines.length);

  let leadingSame = 0;
  while (leadingSame < minLen && beforeLines[leadingSame] === afterLines[leadingSame]) {
    leadingSame += 1;
  }

  let trailingSame = 0;
  while (
    trailingSame < minLen - leadingSame &&
    beforeLines[beforeLines.length - 1 - trailingSame] === afterLines[afterLines.length - 1 - trailingSame]
  ) {
    trailingSame += 1;
  }

  const startLine = Math.max(0, leadingSame - LONG_TEXT_CONTEXT_LINES);
  const beforeEnd = Math.min(beforeLines.length, beforeLines.length - trailingSame + LONG_TEXT_CONTEXT_LINES);
  const afterEnd = Math.min(afterLines.length, afterLines.length - trailingSame + LONG_TEXT_CONTEXT_LINES);

  const isLong =
    leadingSame > LONG_TEXT_CONTEXT_LINES ||
    trailingSame > LONG_TEXT_CONTEXT_LINES ||
    Math.max(beforeLines.length, afterLines.length) > LONG_TEXT_EXPAND_LINE_THRESHOLD ||
    Math.max(before.length, after.length) > LONG_TEXT_EXPAND_CHAR_THRESHOLD;

  const formatWindow = (lines: readonly string[], end: number): string => {
    const slice = lines.slice(startLine, Math.max(startLine, end));
    const head = startLine > 0 ? [`… (${startLine})`] : [];
    const tail = end < lines.length ? [`… (${lines.length - end})`] : [];
    return [...head, ...slice, ...tail].join("\n");
  };

  return {
    isLong,
    changedBefore: formatWindow(beforeLines, beforeEnd),
    changedAfter: formatWindow(afterLines, afterEnd),
    leadingSame,
    trailingSame,
    totalBeforeLines: beforeLines.length,
    totalAfterLines: afterLines.length,
  };
}

export function describeProtectedLocalFields(resourceType: string, en: boolean): string {
  switch (resourceType) {
    case "identity_template":
      return en
        ? "Protected locally: your engine binding, model gateway, official account/login, and execution permission are always preserved. Locally customized avatar and mounted tools are kept by default (unmodified template avatar and tool references still merge)."
        : "本机受保护项：本机引擎绑定、模型网关、官方账号与登录方式、执行权限默认始终保护不被覆盖；你自定义修改的本机头像与工具挂载也会默认保留（未修改的模板头像与工具引用仍参与合并）。";
    case "group_template":
      return en
        ? "Protected locally: each role's local engine/identity bindings and existing execution permissions are always preserved. Locally customized rules and tool mounts are kept by default (unmodified template tool references and rules still merge)."
        : "本机受保护项：各岗位本机引擎与身份绑定、已有执行权限默认始终保护不被覆盖；你自定义修改的规则与工具挂载也会默认保留（未修改的模板共享工具与规则仍参与合并）。";
    case "secretary_template":
      return en
        ? "Protected locally: your local memory (MEMORY.md), engine binding, approval mode, and governance/execution permissions are always preserved. Locally customized avatar is kept by default (unmodified template avatar still merges)."
        : "本机受保护项：本机记忆（MEMORY.md）、引擎绑定、审批模式与管控/执行权限默认始终保护不被覆盖；你自定义修改的本机头像也会默认保留（未修改的模板头像仍参与合并）。";
    case "mcp":
      return en
        ? "Protected locally: your stored credentials/secrets and local working directory are always preserved across updates."
        : "本机受保护项：本机已保存的密钥/凭据与本地工作目录始终保护不被更新覆盖。";
    case "skill":
      return en
        ? "Protected locally: your local edits and extra files are kept by default; only upstream changes merge and conflicts wait for your decision."
        : "本机受保护项：你在本机修改过的技能内容与额外文件默认保留，仅合入新版改动并在冲突时由你逐项决定。";
    default:
      return en
        ? "Protected locally: local accounts, gateway bindings, credentials, and customizations are protected from silent overwrite."
        : "本机受保护项：本机登录、网关绑定、凭据与个性化配置默认始终保护不被静默覆盖。";
  }
}

export function classifyActiveUpgradeItems(upgrades: readonly MarketUpgradeItem[] | undefined): {
  activeUpgrades: MarketUpgradeItem[];
  conflictCount: number;
  upstreamCount: number;
  localCount: number;
  hasMerge: boolean;
} {
  const activeUpgrades = (upgrades ?? []).filter(
    (u) => u.status === "fast-forward" || u.status === "three-way" || u.status === "conflicts",
  );
  let conflictCount = 0;
  let upstreamCount = 0;
  let localCount = 0;
  let hasMerge = false;
  for (const item of activeUpgrades) {
    if (item.status === "three-way" || item.status === "conflicts") hasMerge = true;
    for (const field of item.fields) {
      if (field.kind === "conflict") {
        conflictCount += 1;
        hasMerge = true;
      } else if (field.kind === "upstream") {
        upstreamCount += 1;
      } else {
        localCount += 1;
        hasMerge = true;
      }
    }
  }
  return { activeUpgrades, conflictCount, upstreamCount, localCount, hasMerge };
}

function MergeFieldDiffRow({
  item,
  field,
  targetKind,
  displayName,
  selectedChoice,
  onSelectChoice,
  resolveIdentName,
  renderFieldValue,
  en,
}: {
  item: MarketUpgradeItem;
  field: MarketMergeFieldItem;
  targetKind: string;
  displayName: string;
  selectedChoice?: MarketMergeChoice;
  onSelectChoice: (fieldId: string, choice: MarketMergeChoice) => void;
  resolveIdentName?: (id: string | undefined) => string | undefined;
  renderFieldValue: (value: unknown, fieldPath: string, displayName: string | undefined, en: boolean) => ReactNode;
  en: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const label = formatMarketFieldLabel(targetKind, field.path, en);
  const isConflict = field.kind === "conflict";
  const isUpstream = field.kind === "upstream";
  const isLocalLike = field.kind === "local" || field.kind === "historical-drift";
  const isSecId = item.type === "secretary_template" && field.path === "identity";
  const currentChoice = selectedChoice ?? field.defaultChoice ?? undefined;
  const chosenRaw =
    currentChoice === "keep-local" ? field.local : currentChoice === "use-upstream" ? field.upstream : undefined;
  const chosenName =
    typeof chosenRaw === "string" && chosenRaw.trim()
      ? resolveIdentName?.(chosenRaw.trim()) || chosenRaw.trim()
      : undefined;

  const textSummary =
    typeof field.local === "string" && typeof field.upstream === "string"
      ? summarizeTextDiffRegion(field.local, field.upstream)
      : null;

  const renderVal = (raw: unknown, side?: "base" | "local" | "upstream") => {
    if (isSecId && typeof raw === "string" && raw.trim()) {
      const id = raw.trim();
      const name = resolveIdentName?.(id) || id;
      return (
        <span className="market-diff-text">
          {name}
          {name !== id && (
            <>
              {" "}(<code>{id}</code>)
            </>
          )}
        </span>
      );
    }
    if (textSummary && typeof raw === "string" && (side === "local" || side === "upstream")) {
      return (
        <pre className={`market-text-diff-box${side === "local" ? " is-before" : " is-after"}`}>
          {expanded ? raw : side === "local" ? textSummary.changedBefore : textSummary.changedAfter}
        </pre>
      );
    }
    if (typeof raw === "string" && (raw.length > LONG_TEXT_CHAR_THRESHOLD || raw.includes("\n"))) {
      const shown =
        !expanded && raw.length > LONG_TEXT_EXPAND_CHAR_THRESHOLD
          ? `${raw.slice(0, LONG_TEXT_EXPAND_CHAR_THRESHOLD).trimEnd()}…`
          : raw;
      return <pre className="market-text-diff-box">{shown}</pre>;
    }
    return renderFieldValue(raw, field.path, displayName, en);
  };

  const needsExpandToggle = Boolean(
    textSummary?.isLong ||
      (typeof field.base === "string" && field.base.length > LONG_TEXT_EXPAND_CHAR_THRESHOLD) ||
      (typeof field.local === "string" && field.local.length > LONG_TEXT_EXPAND_CHAR_THRESHOLD) ||
      (typeof field.upstream === "string" && field.upstream.length > LONG_TEXT_EXPAND_CHAR_THRESHOLD),
  );

  return (
    <div
      className="market-conflict-field"
      data-conflict-field={isConflict ? field.id : undefined}
      data-upgrade-field={field.id}
      data-upgrade-field-kind={field.kind}
    >
      <div className="market-conflict-field-head">
        <div className="market-diff-field-title-group">
          <span className="market-conflict-field-label">{label}</span>
          {field.kind === "historical-drift" && (
            <span className="market-diff-kind-tag is-local">
              {en ? "Local preference" : "本机偏好"}
            </span>
          )}
          {isUpstream && (
            <span className="market-diff-kind-tag is-upstream">
              {en ? "Will apply update" : "将合入新版"}
            </span>
          )}
          {isLocalLike && (
            <span
              className={`market-diff-kind-tag ${currentChoice === "use-upstream" ? "is-upstream" : "is-local"}`}
            >
              {currentChoice === "use-upstream"
                ? en ? "Switched to new version" : "已选采纳新版"
                : en ? "Kept locally" : "默认保留本机"}
            </span>
          )}
        </div>
        {(isConflict || isLocalLike) && (
          <div className="market-conflict-radios" role="radiogroup" aria-label={label}>
            {(["keep-local", "use-upstream"] as const).map((choice) => (
              <label
                key={choice}
                className={`market-conflict-radio${currentChoice === choice ? " is-selected" : ""}`}
              >
                <input
                  type="radio"
                  name={`market-merge-${item.packageId}-${field.id}`}
                  checked={currentChoice === choice}
                  onChange={() => onSelectChoice(field.id, choice)}
                />
                <span>
                  {choice === "keep-local"
                    ? en ? "Keep local" : "保留本机"
                    : isSecId
                      ? en ? "Use selected" : "采纳所选"
                      : en ? "Use new version" : "采纳新版"}
                </span>
              </label>
            ))}
          </div>
        )}
      </div>

      {(textSummary || needsExpandToggle) && (
        <div className="market-text-diff-meta">
          {textSummary ? (
            <span>
              {textSummary.leadingSame > 0 || textSummary.trailingSame > 0
                ? en
                  ? `Changed region (${textSummary.leadingSame} unchanged lines above, ${textSummary.trailingSame} below)`
                  : `已定位变化区域（上方 ${textSummary.leadingSame} 行、下方 ${textSummary.trailingSame} 行未改动）`
                : en
                  ? `${textSummary.totalBeforeLines} → ${textSummary.totalAfterLines} lines`
                  : `${textSummary.totalBeforeLines} 行 → ${textSummary.totalAfterLines} 行`}
            </span>
          ) : (
            <span />
          )}
          {needsExpandToggle && (
            <button
              type="button"
              className="market-text-diff-toggle"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? (en ? "Show changes only" : "收起未改行") : (en ? "Expand full text" : "展开全文")}
            </button>
          )}
        </div>
      )}

      {isConflict ? (
        <div className="market-conflict-compare is-three-way">
          <div className="market-conflict-col is-base">
            <span className="market-conflict-col-title">{en ? "Original base" : "原版基准"}</span>
            <div className="market-conflict-col-val">{renderVal(field.base, "base")}</div>
          </div>
          <div className="market-conflict-col">
            <span className="market-conflict-col-title">{en ? "Current local" : "你本机当前"}</span>
            <div className="market-conflict-col-val">{renderVal(field.local, "local")}</div>
          </div>
          <div className="market-conflict-col">
            <span className="market-conflict-col-title">
              {isSecId ? (en ? "Selected" : "本次选定") : (en ? "Market new" : "市场新版")}
            </span>
            <div className="market-conflict-col-val">{renderVal(field.upstream, "upstream")}</div>
          </div>
        </div>
      ) : isUpstream ? (
        <div className="market-conflict-compare">
          <div className="market-conflict-col">
            <span className="market-conflict-col-title">{en ? "Current local" : "本机当前"}</span>
            <div className="market-conflict-col-val">{renderVal(field.local, "local")}</div>
          </div>
          <div className="market-conflict-col is-incoming">
            <span className="market-conflict-col-title">{en ? "Market new (incoming)" : "市场新版（将合入）"}</span>
            <div className="market-conflict-col-val">{renderVal(field.upstream, "upstream")}</div>
          </div>
        </div>
      ) : (
        <div className="market-conflict-compare">
          <div className="market-conflict-col is-kept">
            <span className="market-conflict-col-title">
              {currentChoice === "use-upstream"
                ? en ? "Current local (will replace)" : "本机当前（将被覆盖）"
                : en ? "Current local (kept)" : "你本机当前（默认保留）"}
            </span>
            <div className="market-conflict-col-val">{renderVal(field.local, "local")}</div>
          </div>
          <div className="market-conflict-col is-base">
            <span className="market-conflict-col-title">{en ? "Original / Market version" : "原版 / 市场新版"}</span>
            <div className="market-conflict-col-val">{renderVal(field.upstream, "upstream")}</div>
          </div>
        </div>
      )}

      {isConflict && isSecId && (
        <p className="market-field-note" data-identity-conflict-status={currentChoice ?? "pending"}>
          {!currentChoice
            ? en
              ? "Decision required before applying — neither identity is applied yet."
              : "请先在上方选择最终绑定身份，确认前不会生效。"
            : en
              ? `Final bound identity: ${chosenName ?? currentChoice}`
              : `确认后最终将绑定身份：「${chosenName ?? currentChoice}」`}
        </p>
      )}
    </div>
  );
}

export interface MarketUpgradeDiffProps<P extends MarketPackage = MarketPackage> {
  preview: MarketPreview<P>;
  options: MarketOptions;
  onSelectChoice: (packageId: string, fieldId: string, choice: MarketMergeChoice) => void;
  secIdentityConflict: MarketSecretaryIdentityConflictState | null;
  onlySecIdentityConflict: boolean;
  resolveIdentName: (id: string | undefined) => string | undefined;
  renderFieldValue: (value: unknown, fieldPath: string, displayName: string | undefined, en: boolean) => ReactNode;
  en: boolean;
}

export function MarketUpgradeDiffSection<P extends MarketPackage = MarketPackage>({
  preview,
  options,
  onSelectChoice,
  secIdentityConflict,
  onlySecIdentityConflict,
  resolveIdentName,
  renderFieldValue,
  en,
}: MarketUpgradeDiffProps<P>) {
  const { activeUpgrades, conflictCount, upstreamCount, localCount, hasMerge } =
    classifyActiveUpgradeItems(preview.upgrades);
  if (activeUpgrades.length === 0) return null;

  const heading = hasMerge
    ? en ? "Update & three-way merge diff" : "更新与三方合并差异"
    : en ? "Update diff preview" : "更新差异预览";

  return (
    <section
      className="market-upgrade-diff-section"
      data-upgrade-merge-diff="true"
      aria-label={heading}
    >
      <div className="market-upgrade-diff-head">
        <h3>{heading}</h3>
        <div className="market-diff-summary-pills">
          {conflictCount > 0 && (
            <span className="market-diff-summary-pill is-conflict">
              {en ? `${conflictCount} conflict(s)` : `${conflictCount} 项冲突待决定`}
            </span>
          )}
          {upstreamCount > 0 && (
            <span className="market-diff-summary-pill is-upstream">
              {en ? `${upstreamCount} incoming` : `${upstreamCount} 项新版改动`}
            </span>
          )}
          {localCount > 0 && (
            <span className="market-diff-summary-pill is-local">
              {en ? `${localCount} local kept` : `${localCount} 项本机保留`}
            </span>
          )}
        </div>
      </div>

      <div className="market-overwrite-list">
        {activeUpgrades.map((item) => {
          const targetKind = PACKAGE_TARGET_KIND[item.type] ?? "plugin";
          const displayName =
            item.name && item.name !== item.localId ? `${item.name}（${item.localId}）` : item.localId;
          const conflicts = item.fields.filter((f) => f.kind === "conflict");
          const upstream = item.fields.filter((f) => f.kind === "upstream");
          const localKept = item.fields.filter((f) => f.kind === "local" || f.kind === "historical-drift");
          const itemChoices = options.choices?.[item.packageId];

          return (
            <div
              key={`${item.packageId}:${item.localId}`}
              className="market-upgrade-diff-card"
              data-upgrade-item={`${item.type}:${item.localId}`}
              data-upgrade-status={item.status}
            >
              <div className="market-overwrite-head">
                <strong>{displayName}</strong>
                <span className="market-overwrite-count market-num">
                  {item.baseVersion ? `v${item.baseVersion} → v${item.targetVersion}` : `v${item.targetVersion}`}
                </span>
              </div>

              {item.fields.length === 0 && (
                <p className="market-field-note">
                  {en
                    ? "No configuration field changes in this update (version metadata update only)."
                    : "本次升级无配置文件字段改动（仅版本元数据更新）。"}
                </p>
              )}

              {conflicts.length > 0 && (
                <div className="market-diff-group is-conflict" data-diff-group="conflict">
                  <div className="market-diff-group-head">
                    <h4>
                      {onlySecIdentityConflict
                        ? en ? "Identity binding conflict" : "需你拍板的身份绑定冲突"
                        : secIdentityConflict
                          ? en ? "Identity & configuration conflicts" : "需你拍板的冲突（含身份绑定）"
                          : en ? "Conflicts requiring your decision" : "需你拍板的冲突"}
                    </h4>
                    <span className="market-diff-group-count market-num">{conflicts.length}</span>
                  </div>
                  <p className="market-field-note">
                    {onlySecIdentityConflict
                      ? en
                        ? "Your local secretary currently binds a different identity from the one selected for this update. Choose which identity to apply:"
                        : "本机当前绑定的身份与本次选择不同，请选择保留本机或采纳本次选定的身份："
                      : en
                        ? "Both your local copy and the new market release modified these fields. Choose Keep local or Use new version for each:"
                        : "以下配置在本机已修改且市场新版也有更新，请对照原版基准、你本机与市场新版逐项二选一："}
                  </p>
                  <div className="market-conflict-fields">
                    {conflicts.map((field) => (
                      <MergeFieldDiffRow
                        key={field.id}
                        item={item}
                        field={field}
                        targetKind={targetKind}
                        displayName={displayName}
                        selectedChoice={itemChoices?.[field.id]}
                        onSelectChoice={(fieldId, choice) => onSelectChoice(item.packageId, fieldId, choice)}
                        resolveIdentName={resolveIdentName}
                        renderFieldValue={renderFieldValue}
                        en={en}
                      />
                    ))}
                  </div>
                </div>
              )}

              {upstream.length > 0 && (
                <div className="market-diff-group is-upstream" data-diff-group="upstream">
                  <div className="market-diff-group-head">
                    <h4>{en ? "Incoming upstream changes" : "将合入的新版改动"}</h4>
                    <span className="market-diff-group-count market-num">{upstream.length}</span>
                  </div>
                  <div className="market-conflict-fields">
                    {upstream.map((field) => (
                      <MergeFieldDiffRow
                        key={field.id}
                        item={item}
                        field={field}
                        targetKind={targetKind}
                        displayName={displayName}
                        selectedChoice={itemChoices?.[field.id]}
                        onSelectChoice={(fieldId, choice) => onSelectChoice(item.packageId, fieldId, choice)}
                        resolveIdentName={resolveIdentName}
                        renderFieldValue={renderFieldValue}
                        en={en}
                      />
                    ))}
                  </div>
                </div>
              )}

              {localKept.length > 0 && (
                <div className="market-diff-group is-local" data-diff-group="local">
                  <div className="market-diff-group-head">
                    <h4>{en ? "Your local edits (kept by default)" : "将保留的你的本机修改"}</h4>
                    <span className="market-diff-group-count market-num">{localKept.length}</span>
                  </div>
                  <p className="market-field-note">
                    {en
                      ? "Your local customizations below are preserved by default. Switch any item to Use new version if you want to adopt the upstream value instead."
                      : "以下为你本机改过的配置，本次更新默认保留；如需恢复市场新版，可按需单条切为「采纳新版」。"}
                  </p>
                  <div className="market-conflict-fields">
                    {localKept.map((field) => (
                      <MergeFieldDiffRow
                        key={field.id}
                        item={item}
                        field={field}
                        targetKind={targetKind}
                        displayName={displayName}
                        selectedChoice={itemChoices?.[field.id]}
                        onSelectChoice={(fieldId, choice) => onSelectChoice(item.packageId, fieldId, choice)}
                        resolveIdentName={resolveIdentName}
                        renderFieldValue={renderFieldValue}
                        en={en}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <p className="market-protected-note-box" data-protected-fields-note={preview.target.type}>
        {describeProtectedLocalFields(preview.target.type, en)}
      </p>
    </section>
  );
}
