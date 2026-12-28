export { filterMarketItems, marketFilters, marketPin, marketTypeLabels } from "@hikoo-core/ai-weaver-ui/react";

export const MARKET_PUBLICATION_SLUG_OPTS = { minLength: 3, allowTrailingHyphen: false } as const;

export type IdentityPublicationOmittedReason = "missing" | "local-only" | "conflict";

export interface IdentityPublicationOmittedTool {
  kind: "skill" | "mcp" | "combination";
  id: string;
  reason: IdentityPublicationOmittedReason;
}

export interface IdentityPublicationToolsView {
  included: ReadonlyArray<{ kind: "skill" | "mcp"; id: string }>;
  omitted: readonly IdentityPublicationOmittedTool[];
  catalogUnavailable: boolean;
  visible: boolean;
}

export function summarizeIdentityPublicationTools(draft: {
  form?: { tools?: ReadonlyArray<{ kind: "skill" | "mcp"; id: string }> };
  omittedTools?: readonly IdentityPublicationOmittedTool[];
  toolCatalogUnavailable?: boolean;
}): IdentityPublicationToolsView {
  const included = draft.form?.tools ?? [];
  const omitted = draft.omittedTools ?? [];
  const catalogUnavailable = draft.toolCatalogUnavailable === true;
  return {
    included,
    omitted,
    catalogUnavailable,
    visible: included.length > 0 || omitted.length > 0 || catalogUnavailable,
  };
}

export function formatOmittedToolKind(kind: IdentityPublicationOmittedTool["kind"], en: boolean): string {
  if (kind === "mcp") return "MCP";
  if (kind === "skill") return "Skill";
  return en ? "Combination" : "工具组合";
}

export function formatOmittedToolReason(reason: IdentityPublicationOmittedReason, en: boolean): string {
  switch (reason) {
    case "missing":
      return en ? "Missing locally" : "本机缺失";
    case "conflict":
      return en ? "Mount conflict" : "挂载冲突";
    case "local-only":
    default:
      return en ? "Local-only or unmapped" : "未公开或无法唯一映射";
  }
}
