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
const LONG_TEXT_CONTEXT_LINES = 2;
const LONG_LINE_CHAR_CONTEXT = 80;
const PREVIEW_TEXT_LIMIT = 64 * 1024;
const PREVIEW_TRUNCATED_MARKER = "\n…";

const PACKAGE_TARGET_KIND: Readonly<Record<string, string>> = {
  identity_template: "identity",
  group_template: "group-template",
  secretary_template: "secretary",
  provider_preset: "gateway",
  skill: "skill",
  mcp: "mcp",
};

export interface TextDiffRegionSummary {
  canExpand: boolean;
  truncated: boolean;
  changedBase?: string;
  changedBefore: string;
  changedAfter: string;
  hiddenAbove: number;
  hiddenBelow: number;
  charFocused: boolean;
  totalBeforeLines: number;
  totalAfterLines: number;
}

export function isBackendPreviewTruncated(value: unknown): boolean {
  return typeof value === "string" && value.length > PREVIEW_TEXT_LIMIT && value.endsWith(PREVIEW_TRUNCATED_MARKER);
}

function focusLongChars(values: readonly string[]): { focused: string[]; changed: boolean } {
  if (Math.max(...values.map((v) => v.length)) <= LONG_TEXT_EXPAND_CHAR_THRESHOLD) {
    return { focused: [...values], changed: false };
  }
  const minLen = Math.min(...values.map((v) => v.length));
  let prefix = 0;
  while (prefix < minLen && values.every((v) => v.charCodeAt(prefix) === values[0].charCodeAt(prefix))) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    values.every((v) => v.charCodeAt(v.length - 1 - suffix) === values[0].charCodeAt(values[0].length - 1 - suffix))
  ) {
    suffix += 1;
  }
  const trimHead = Math.max(0, prefix - LONG_LINE_CHAR_CONTEXT);
  const trimTail = Math.max(0, suffix - LONG_LINE_CHAR_CONTEXT);
  if (trimHead < 24 && trimTail < 24) {
    return { focused: [...values], changed: false };
  }
  const focused = values.map((v) => {
    const start = trimHead >= 24 ? trimHead : 0;
    const end = trimTail >= 24 ? Math.max(start, v.length - trimTail) : v.length;
    return `${start > 0 ? "… " : ""}${v.slice(start, end)}${end < v.length ? " …" : ""}`;
  });
  return { focused, changed: focused.some((v, idx) => v !== values[idx]) };
}

export function summarizeTextDiffRegion(
  before: string,
  after: string,
  base?: string,
): TextDiffRegionSummary | null {
  const hasBase = typeof base === "string" && base.length > 0;
  const rawSides = hasBase ? [base, before, after] : [before, after];
  if (rawSides.every((s) => s === rawSides[0])) return null;

  const truncated = rawSides.some(isBackendPreviewTruncated);
  const hasNewline = rawSides.some((s) => s.includes("\n"));
  if (!hasNewline && Math.max(...rawSides.map((s) => s.length)) <= LONG_TEXT_CHAR_THRESHOLD && !truncated) {
    return null;
  }

  const splitSides = rawSides.map((s) => s.split(/\r?\n/));
  const minLines = Math.min(...splitSides.map((lines) => lines.length));

  let leadingSame = 0;
  while (
    leadingSame < minLines &&
    splitSides.every((lines) => lines[leadingSame] === splitSides[0][leadingSame])
  ) {
    leadingSame += 1;
  }

  let trailingSame = 0;
  while (
    trailingSame < minLines - leadingSame &&
    splitSides.every(
      (lines) =>
        lines[lines.length - 1 - trailingSame] ===
        splitSides[0][splitSides[0].length - 1 - trailingSame],
    )
  ) {
    trailingSame += 1;
  }

  const hiddenAbove = Math.max(0, leadingSame - LONG_TEXT_CONTEXT_LINES);
  const hiddenBelow = Math.max(0, trailingSame - LONG_TEXT_CONTEXT_LINES);
  const middleTexts = splitSides.map((lines) =>
    lines.slice(hiddenAbove, Math.max(hiddenAbove, lines.length - hiddenBelow)).join("\n"),
  );

  const charFocus = focusLongChars(middleTexts);
  const collapsed = charFocus.focused.map((body) => {
    const parts: string[] = [];
    if (hiddenAbove > 0) parts.push(`… (${hiddenAbove})`);
    parts.push(body);
    if (hiddenBelow > 0) parts.push(`… (${hiddenBelow})`);
    return parts.join("\n");
  });

  const canExpand = collapsed.some((text, idx) => text !== rawSides[idx]);
  const beforeLines = splitSides[hasBase ? 1 : 0];
  const afterLines = splitSides[hasBase ? 2 : 1];

  return {
    canExpand,
    truncated,
    ...(hasBase ? { changedBase: collapsed[0] } : {}),
    changedBefore: collapsed[hasBase ? 1 : 0],
    changedAfter: collapsed[hasBase ? 2 : 1],
    hiddenAbove,
    hiddenBelow,
    charFocused: charFocus.changed,
    totalBeforeLines: beforeLines.length,
    totalAfterLines: afterLines.length,
  };
}

export function formatTextDiffRegionHint(
  summary: Pick<TextDiffRegionSummary, "hiddenAbove" | "hiddenBelow" | "charFocused"> | null,
  opts: { expanded: boolean; canExpand: boolean; truncated: boolean; en: boolean },
): string {
  const { expanded, canExpand, truncated, en } = opts;
  const parts: string[] = [];
  if (!expanded && summary && (summary.hiddenAbove > 0 || summary.hiddenBelow > 0 || summary.charFocused)) {
    if (summary.hiddenAbove > 0 || summary.hiddenBelow > 0) {
      const folded: string[] = [];
      if (summary.hiddenAbove > 0) {
        folded.push(en ? `${summary.hiddenAbove} above` : `上方 ${summary.hiddenAbove} 行`);
      }
      if (summary.hiddenBelow > 0) {
        folded.push(en ? `${summary.hiddenBelow} below` : `下方 ${summary.hiddenBelow} 行`);
      }
      parts.push(
        en ? `Focused on changed region (folded ${folded.join(", ")})` : `已定位变化区域（已折叠${folded.join("、")}）`,
      );
    } else {
      parts.push(en ? "Focused near changed text" : "已定位变化附近片段");
    }
  } else if (expanded && canExpand && !truncated) {
    parts.push(en ? "Showing full text" : "当前已展开全文");
  }
  if (truncated) {
    parts.push(
      en
        ? "Exceeds preview length limit; showing leading portion only"
        : "超出预览长度上限，仅展示前段内容",
    );
  }
  return parts.join(" · ");
}

export function describeProtectedLocalFields(resourceType: string, en: boolean): string {
  switch (resourceType) {
    case "mcp":
      return en
        ? "Protected locally: stored credentials/secrets and your local working folder are preserved across updates."
        : "本机受保护项：本机已保存的凭据/密钥与本地工作目录默认受保护，不会被更新覆盖。";
    case "skill":
      return en
        ? "Protected locally: your local edits and extra files are kept by default; conflicts wait for your choice."
        : "本机受保护项：你在本机修改过的技能内容与额外文件默认保留，冲突项会交由你确认。";
    case "secretary_template":
      return en
        ? "Protected locally: local memory (MEMORY.md), engine bindings, and governance/execution permissions are preserved; your other local edits stay unless switched."
        : "本机受保护项：本机记忆（MEMORY.md）、引擎绑定与权限设置默认受保护；其余你改过的配置也会默认保留。";
    default:
      return en
        ? "Protected locally: local engine/gateway/account bindings and execution permissions are preserved; your local edits stay unless switched."
        : "本机受保护项：本机引擎/网关/账号绑定与执行权限默认受保护；你在本机改过的配置默认保留，不会静默覆盖。";
  }
}

export function classifyActiveUpgradeItems(
  upgrades: readonly MarketUpgradeItem[] | undefined,
  choices?: Readonly<Record<string, Readonly<Record<string, MarketMergeChoice>>>>,
): {
  activeUpgrades: MarketUpgradeItem[];
  pendingConflictCount: number;
  resolvedConflictCount: number;
  upstreamCount: number;
  localKeptCount: number;
  hasMerge: boolean;
} {
  const activeUpgrades = (upgrades ?? []).filter(
    (u) =>
      u.status === "fast-forward" ||
      u.status === "three-way" ||
      u.status === "conflicts" ||
      u.fields.some((f) => f.kind === "conflict"),
  );
  let pendingConflictCount = 0;
  let resolvedConflictCount = 0;
  let upstreamCount = 0;
  let localKeptCount = 0;
  let hasMerge = false;
  for (const item of activeUpgrades) {
    if (item.status === "three-way" || item.status === "conflicts") hasMerge = true;
    const itemChoices = choices?.[item.packageId];
    for (const field of item.fields) {
      const effectiveChoice = itemChoices?.[field.id] ?? field.defaultChoice ?? null;
      if (field.kind === "conflict") {
        hasMerge = true;
        if (effectiveChoice) resolvedConflictCount += 1;
        else pendingConflictCount += 1;
      } else if (field.kind === "upstream") {
        upstreamCount += 1;
      } else {
        hasMerge = true;
        if (effectiveChoice === "use-upstream") upstreamCount += 1;
        else localKeptCount += 1;
      }
    }
  }
  return {
    activeUpgrades,
    pendingConflictCount,
    resolvedConflictCount,
    upstreamCount,
    localKeptCount,
    hasMerge,
  };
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
      ? summarizeTextDiffRegion(
          field.local,
          field.upstream,
          isConflict && typeof field.base === "string" ? field.base : undefined,
        )
      : null;

  const anyTruncated = Boolean(
    textSummary?.truncated ||
      isBackendPreviewTruncated(field.base) ||
      isBackendPreviewTruncated(field.local) ||
      isBackendPreviewTruncated(field.upstream),
  );

  const fallbackTruncates = (raw: unknown): boolean =>
    typeof raw === "string" && raw.length > LONG_TEXT_EXPAND_CHAR_THRESHOLD;

  const canExpand = Boolean(
    textSummary
      ? textSummary.canExpand
      : fallbackTruncates(field.base) || fallbackTruncates(field.local) || fallbackTruncates(field.upstream),
  );

  const renderVal = (raw: unknown, side: "base" | "local" | "upstream") => {
    if (isSecId && typeof raw === "string" && raw.trim()) {
      const id = raw.trim();
      const name = resolveIdentName?.(id) || id;
      return (
        <span className="market-diff-text" title={name !== id ? id : undefined}>
          {name}
        </span>
      );
    }
    if (textSummary && typeof raw === "string") {
      const focused =
        side === "base"
          ? textSummary.changedBase
          : side === "local"
            ? textSummary.changedBefore
            : textSummary.changedAfter;
      if (focused !== undefined) {
        const toneClass = side === "local" ? " is-before" : side === "upstream" ? " is-after" : "";
        return <pre className={`market-text-diff-box${toneClass}`}>{expanded ? raw : focused}</pre>;
      }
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

  const regionHint = formatTextDiffRegionHint(textSummary, {
    expanded,
    canExpand,
    truncated: anyTruncated,
    en,
  });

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
          {isLocalLike && currentChoice === "use-upstream" && (
            <span className="market-diff-kind-tag is-upstream">
              {en ? "Adopting new version" : "已改选采纳新版"}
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

      {(regionHint || canExpand) && (
        <div className="market-text-diff-meta">
          <span>{regionHint}</span>
          {canExpand && (
            <button
              type="button"
              className="market-text-diff-toggle"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded
                ? en ? "Show changes only" : "收起未改内容"
                : anyTruncated
                  ? en ? "Expand loaded preview" : "展开已加载前段"
                  : en ? "Expand full text" : "展开全文"}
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
  const {
    activeUpgrades,
    pendingConflictCount,
    resolvedConflictCount,
    upstreamCount,
    localKeptCount,
    hasMerge,
  } = classifyActiveUpgradeItems(preview.upgrades, options.choices);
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
          {pendingConflictCount > 0 && (
            <span className="market-diff-summary-pill is-conflict" data-summary-pill="pending-conflicts">
              {en ? `${pendingConflictCount} conflict(s) pending` : `${pendingConflictCount} 项冲突待决定`}
            </span>
          )}
          {resolvedConflictCount > 0 && (
            <span className="market-diff-summary-pill is-local" data-summary-pill="resolved-conflicts">
              {en ? `${resolvedConflictCount} conflict(s) resolved` : `${resolvedConflictCount} 项冲突已决定`}
            </span>
          )}
          {upstreamCount > 0 && (
            <span className="market-diff-summary-pill is-upstream" data-summary-pill="upstream">
              {en ? `${upstreamCount} adopting new` : `${upstreamCount} 项将合入新版`}
            </span>
          )}
          {localKeptCount > 0 && (
            <span className="market-diff-summary-pill is-local" data-summary-pill="local-kept">
              {en ? `${localKeptCount} local kept` : `${localKeptCount} 项本机保留`}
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
          const pendingInGroup = conflicts.filter((f) => !(itemChoices?.[f.id] ?? f.defaultChoice)).length;
          const switchedLocalCount = localKept.filter(
            (f) => (itemChoices?.[f.id] ?? f.defaultChoice) === "use-upstream",
          ).length;
          const keptLocalCount = localKept.length - switchedLocalCount;
          const localGroupHeading =
            switchedLocalCount === 0
              ? en ? "Your local edits (kept by default)" : "将保留的你的本机修改"
              : keptLocalCount === 0
                ? en ? "Your local edits (switched to new version)" : "你的本机修改（已改选采纳新版）"
                : en
                  ? `Your local edits (${keptLocalCount} kept, ${switchedLocalCount} adopting new)`
                  : `你的本机修改（保留 ${keptLocalCount} 项，改采纳新版 ${switchedLocalCount} 项）`;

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
                    <span className="market-diff-group-count market-num">
                      {pendingInGroup > 0
                        ? en ? `${pendingInGroup} pending` : `${pendingInGroup} 待决定`
                        : en ? "Resolved" : "已决定"}
                    </span>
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
                    <h4>{localGroupHeading}</h4>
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
