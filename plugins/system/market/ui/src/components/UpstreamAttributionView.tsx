import type { MouseEvent } from "react";
import { upstreamRecipeNote, type UpstreamAttribution } from "../upstream-attribution.js";

function ExternalArrowIcon() {
  return (
    <svg
      className="market-upstream-arrow"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5 8.5 3.5" />
      <path d="M4.25 3.5H8.5V7.75" />
    </svg>
  );
}

function handleExternalClick(
  event: MouseEvent<HTMLAnchorElement>,
  url: string,
  openExternal?: (url: string) => Promise<void>,
) {
  event.stopPropagation();
  if (openExternal) {
    event.preventDefault();
    void openExternal(url).catch(() => undefined);
  }
}

export function UpstreamCardAttribution({
  attribution,
  en,
  openExternal,
}: {
  attribution: UpstreamAttribution;
  en: boolean;
  openExternal?: (url: string) => Promise<void>;
}) {
  const linkLabel = attribution.repoLabel ?? (en ? "Upstream" : "上游仓库");
  return (
    <div className="market-upstream-row">
      <span className="market-upstream-primary" title={attribution.primaryLabel}>
        {attribution.primaryLabel}
      </span>
      {attribution.repoUrl && (
        <a
          className="market-upstream-link"
          href={attribution.repoUrl}
          target="_blank"
          rel="noreferrer"
          title={attribution.repoUrl}
          aria-label={en ? `Open upstream ${linkLabel}` : `打开上游 ${linkLabel}`}
          onClick={(e) => handleExternalClick(e, attribution.repoUrl!, openExternal)}
        >
          <span className="market-upstream-link-text">{linkLabel}</span>
          <ExternalArrowIcon />
        </a>
      )}
    </div>
  );
}

export function UpstreamDetailCard({
  attribution,
  summary,
  en,
  openExternal,
}: {
  attribution: UpstreamAttribution;
  summary?: string;
  en: boolean;
  openExternal?: (url: string) => Promise<void>;
}) {
  const linkLabel = attribution.repoLabel ?? (en ? "Upstream repository" : "上游仓库");
  const cleanSummary = summary?.trim();
  return (
    <section className="market-upstream-card" aria-label={en ? "Upstream source" : "上游来源"}>
      <div className="market-upstream-card-head">
        <strong className="market-upstream-card-primary">{attribution.primaryLabel}</strong>
        {attribution.repoUrl && (
          <a
            className="market-upstream-link market-upstream-link--pill"
            href={attribution.repoUrl}
            target="_blank"
            rel="noreferrer"
            title={attribution.repoUrl}
            onClick={(e) => handleExternalClick(e, attribution.repoUrl!, openExternal)}
          >
            <span className="market-upstream-link-text">{linkLabel}</span>
            <ExternalArrowIcon />
          </a>
        )}
      </div>
      <div className="market-upstream-card-anchor">
        <code className="market-upstream-code">{attribution.anchorText}</code>
        {attribution.kind === "skill" && attribution.pinnedUrl && (
          <a
            className="market-upstream-pinned-link"
            href={attribution.pinnedUrl}
            target="_blank"
            rel="noreferrer"
            title={attribution.pinnedUrl}
            onClick={(e) => handleExternalClick(e, attribution.pinnedUrl!, openExternal)}
          >
            <span>{en ? "Pinned commit" : "查看固定提交"}</span>
            <ExternalArrowIcon />
          </a>
        )}
      </div>
      {cleanSummary && <p className="market-upstream-summary">{cleanSummary}</p>}
      <p className="market-upstream-note">{upstreamRecipeNote(en)}</p>
    </section>
  );
}
