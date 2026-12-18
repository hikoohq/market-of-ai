import { useState } from "react";
import {
  relationTypeLabel,
  type MarketBrowseHistoryEntry,
  type MarketRelationEntry,
} from "../market-relations.js";

const INITIAL_VISIBLE_LIMIT = 12;

export interface MarketHistoryBackBarProps {
  previousEntry: MarketBrowseHistoryEntry;
  depth?: number;
  disabled?: boolean;
  en: boolean;
  onBack: () => void;
}

export function MarketHistoryBackBar({
  previousEntry,
  depth = 1,
  disabled = false,
  en,
  onBack,
}: MarketHistoryBackBarProps) {
  const kindLabel = previousEntry.type ? relationTypeLabel(previousEntry.type, en) : undefined;
  const labelText = en
    ? `Back to “${previousEntry.label}”`
    : `返回「${previousEntry.label}」`;
  return (
    <div className="market-history-bar-wrap">
      <nav
        className="market-history-bar"
        aria-label={en ? "Previous market package" : "返回上一个市场包"}
      >
        <button
          type="button"
          className="market-history-back-btn"
          data-action="market-history-back"
          disabled={disabled}
          title={kindLabel ? `${labelText} · ${kindLabel}` : labelText}
          onClick={onBack}
        >
          <span className="market-history-back-arrow" aria-hidden="true">←</span>
          <span className="market-history-back-label">{labelText}</span>
          {kindLabel && <span className="market-history-back-kind">{kindLabel}</span>}
        </button>
        {depth > 1 && (
          <span className="market-history-depth market-num">
            {en ? `${depth} steps` : `可回退 ${depth} 步`}
          </span>
        )}
      </nav>
    </div>
  );
}

export interface MarketPackageRelationsProps {
  dependencies: readonly MarketRelationEntry[];
  referencedBy: readonly MarketRelationEntry[];
  disabled?: boolean;
  en: boolean;
  onJump: (entry: MarketRelationEntry) => void;
}

function RelationChipGroup({
  entries,
  dataAttr,
  ariaLabel,
  disabled,
  en,
  onJump,
}: {
  entries: readonly MarketRelationEntry[];
  dataAttr: "dep" | "ref";
  ariaLabel: string;
  disabled: boolean;
  en: boolean;
  onJump: (entry: MarketRelationEntry) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded || entries.length <= INITIAL_VISIBLE_LIMIT
    ? entries
    : entries.slice(0, INITIAL_VISIBLE_LIMIT);
  const hiddenCount = entries.length - visible.length;

  return (
    <div className="market-relations-list-wrap">
      <ul className="market-relations-list" aria-label={ariaLabel}>
        {visible.map((entry) => {
          const kind = relationTypeLabel(entry.type, en);
          const tooltip = `${kind} · ${entry.name} · v${entry.version}`;
          return (
            <li key={entry.id} className="market-relations-item">
              <button
                type="button"
                className="market-relation-chip"
                data-market-dep-jump={dataAttr === "dep" ? entry.id : undefined}
                data-market-ref-jump={dataAttr === "ref" ? entry.id : undefined}
                disabled={disabled}
                title={tooltip}
                onClick={() => onJump(entry)}
              >
                <span className="market-relation-kind">{kind}</span>
                <span className="market-relation-name">{entry.name}</span>
                <span className="market-relation-ver market-num">v{entry.version}</span>
                <span className="market-relation-arrow" aria-hidden="true">↗</span>
              </button>
            </li>
          );
        })}
      </ul>
      {entries.length > INITIAL_VISIBLE_LIMIT && (
        <button
          type="button"
          className="market-relations-more"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? (en ? "Show fewer" : "收起列表")
            : (en ? `Show ${hiddenCount} more` : `展开其余 ${hiddenCount} 项`)}
        </button>
      )}
    </div>
  );
}

export function MarketPackageRelations({
  dependencies,
  referencedBy,
  disabled = false,
  en,
  onJump,
}: MarketPackageRelationsProps) {
  if (dependencies.length === 0 && referencedBy.length === 0) return null;

  return (
    <section
      className="market-section-card market-relations-card"
      data-market-relations="root"
      aria-label={en ? "Related market packages" : "关联市场资源包"}
    >
      {dependencies.length > 0 && (
        <div className="market-relations-group" data-market-relations="dependencies">
          <div className="market-relations-head">
            <h3>
              {en ? "Included dependencies" : "包含的依赖资源包"}
              <span className="market-relations-count market-num">{dependencies.length}</span>
            </h3>
            <span className="market-relations-hint">
              {en ? "Click to open package details" : "点击可直达对应资源包详情"}
            </span>
          </div>
          <RelationChipGroup
            entries={dependencies}
            dataAttr="dep"
            ariaLabel={en ? "Included dependency packages" : "包含的依赖资源包"}
            disabled={disabled}
            en={en}
            onJump={onJump}
          />
        </div>
      )}
      {dependencies.length > 0 && referencedBy.length > 0 && (
        <hr className="market-relations-divider" />
      )}
      {referencedBy.length > 0 && (
        <div className="market-relations-group" data-market-relations="referenced-by">
          <div className="market-relations-head">
            <h3>
              {en ? "Referenced by templates" : "被以下模板引用"}
              <span className="market-relations-count market-num">{referencedBy.length}</span>
            </h3>
            <span className="market-relations-hint">
              {en ? "Click to open template details" : "点击可直达对应模板详情"}
            </span>
          </div>
          <RelationChipGroup
            entries={referencedBy}
            dataAttr="ref"
            ariaLabel={en ? "Referencing market templates" : "引用此资源的市场模板"}
            disabled={disabled}
            en={en}
            onJump={onJump}
          />
        </div>
      )}
    </section>
  );
}
