import { hasIdentityNamePlaceholder, resolveIdentityNameTemplate } from "@hikoo-core/ai-law-contracts";
import type { MarketPreview } from "@hikoo-plugins/system-shared/browser";

export { filterMarketItems, marketFilters, marketPin, marketTypeLabels } from "@hikoo-core/ai-weaver-ui/react";

function resolveRecordIdentityName(
  rec: Record<string, unknown>,
  identityNames: ReadonlyMap<string, string>,
  seatIdentityNames: ReadonlyMap<string, string>,
  fallbackIdentityName?: string,
): { identityName: string | undefined; fallbacks: Array<string | undefined> } {
  const rawIdentity = typeof rec.identity === "string" ? rec.identity.trim() : "";
  const rawHarness = typeof rec.harness === "string" ? rec.harness.trim() : "";
  const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
  const hintObj =
    rec.identityHint && typeof rec.identityHint === "object" && !Array.isArray(rec.identityHint)
      ? (rec.identityHint as Record<string, unknown>)
      : null;
  const hintName = typeof hintObj?.name === "string" ? hintObj.name.trim() : "";
  const identityName =
    (rawIdentity ? identityNames.get(rawIdentity) : undefined) ||
    hintName ||
    (rawId ? seatIdentityNames.get(rawId) : undefined) ||
    fallbackIdentityName;
  return {
    identityName: identityName || undefined,
    fallbacks: [rawIdentity || undefined, rawHarness || undefined, rawId || undefined],
  };
}

function replacePlaceholdersDeep(
  value: unknown,
  identityNames: ReadonlyMap<string, string>,
  seatIdentityNames: ReadonlyMap<string, string>,
  fallbackIdentityName?: string,
  extraFallbacks: readonly (string | undefined)[] = [],
): unknown {
  if (typeof value === "string") {
    return hasIdentityNamePlaceholder(value)
      ? resolveIdentityNameTemplate(value, fallbackIdentityName, extraFallbacks)
      : value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const sanitized = replacePlaceholdersDeep(
        item,
        identityNames,
        seatIdentityNames,
        fallbackIdentityName,
        extraFallbacks,
      );
      if (sanitized !== item) changed = true;
      return sanitized;
    });
    return changed ? next : value;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const { identityName, fallbacks } = resolveRecordIdentityName(
      rec,
      identityNames,
      seatIdentityNames,
      fallbackIdentityName,
    );
    const mergedFallbacks = [...fallbacks, ...extraFallbacks];
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      const sanitized = replacePlaceholdersDeep(v, identityNames, seatIdentityNames, identityName, mergedFallbacks);
      if (sanitized !== v) changed = true;
      out[k] = sanitized;
    }
    return changed ? out : value;
  }
  return value;
}

/**
 * Replaces `{identity}` name template placeholders inside preview write-diff fields (and collapsible
 * group/secretary prose/orgChart blocks) so raw `{identity}` tokens never leak in `<details>` chips
 * or JSON `<pre>` blocks. Keeps `groupSource.members[].name/overrideName` intact for dynamic-name badges.
 */
export function sanitizeMarketPreviewPlaceholders<
  T extends Pick<MarketPreview, "packages" | "changes"> & { target?: MarketPreview["target"] },
>(preview: T): T {
  const identityNames = new Map<string, string>();
  const seatIdentityByPkg = new Map<string, Map<string, string>>();
  const secretaryIdentityByPkg = new Map<string, string>();

  const registerPkg = (pkg: MarketPreview["packages"][number]) => {
    const pkgName = pkg.name?.trim();
    if (pkg.type === "identity_template" && pkgName) {
      identityNames.set(pkg.id, pkgName);
      identityNames.set(pkg.id.replace(/^identity-templates\//, ""), pkgName);
      if (pkg.targets?.length === 1 && pkg.targets[0]?.id) {
        identityNames.set(pkg.targets[0].id, pkgName);
      }
    }
  };
  for (const pkg of preview.packages ?? []) registerPkg(pkg);
  if (preview.target) registerPkg(preview.target);

  const sanitizePkg = (pkg: MarketPreview["packages"][number]) => {
    const seatMap = seatIdentityByPkg.get(pkg.id) ?? new Map<string, string>();
    if (pkg.groupSource?.members) {
      for (const m of pkg.groupSource.members) {
        const resolved =
          (m.identity ? identityNames.get(m.identity) : undefined) ||
          m.identityHint?.name?.trim() ||
          "";
        if (resolved) seatMap.set(m.id, resolved);
      }
      seatIdentityByPkg.set(pkg.id, seatMap);
    }
    if (pkg.secretarySource) {
      const secIdent =
        (pkg.secretarySource.identity ? identityNames.get(pkg.secretarySource.identity) : undefined) ||
        pkg.secretarySource.identityHint?.name?.trim() ||
        "";
      if (secIdent) secretaryIdentityByPkg.set(pkg.id, secIdent);
    }

    let nextPkg = pkg;
    if (pkg.groupSource) {
      const nextMembers = pkg.groupSource.members.map((m) =>
        m.instructions && hasIdentityNamePlaceholder(m.instructions)
          ? {
              ...m,
              instructions: resolveIdentityNameTemplate(
                m.instructions,
                seatMap.get(m.id),
                [m.identity, m.harness, m.id],
              ),
            }
          : m,
      );
      const nextOrgChart = pkg.groupSource.orgChart
        ? replacePlaceholdersDeep(pkg.groupSource.orgChart, identityNames, seatMap)
        : pkg.groupSource.orgChart;
      const membersChanged = nextMembers.some((m, i) => m !== pkg.groupSource!.members[i]);
      if (membersChanged || nextOrgChart !== pkg.groupSource.orgChart) {
        nextPkg = {
          ...nextPkg,
          groupSource: {
            ...pkg.groupSource,
            ...(membersChanged ? { members: nextMembers } : {}),
            ...(nextOrgChart !== pkg.groupSource.orgChart ? { orgChart: nextOrgChart } : {}),
          },
        };
      }
    }
    if (pkg.secretarySource) {
      const secIdent = secretaryIdentityByPkg.get(pkg.id);
      const secFallbacks = [pkg.secretarySource.identity, pkg.secretarySource.identityHint?.harness];
      const nextSoul =
        pkg.secretarySource.soul && hasIdentityNamePlaceholder(pkg.secretarySource.soul)
          ? resolveIdentityNameTemplate(pkg.secretarySource.soul, secIdent, secFallbacks)
          : pkg.secretarySource.soul;
      const nextMemory =
        pkg.secretarySource.memory && hasIdentityNamePlaceholder(pkg.secretarySource.memory)
          ? resolveIdentityNameTemplate(pkg.secretarySource.memory, secIdent, secFallbacks)
          : pkg.secretarySource.memory;
      if (nextSoul !== pkg.secretarySource.soul || nextMemory !== pkg.secretarySource.memory) {
        nextPkg = {
          ...nextPkg,
          secretarySource: {
            ...pkg.secretarySource,
            soul: nextSoul,
            memory: nextMemory,
          },
        };
      }
    }
    return nextPkg;
  };

  const nextPackages = (preview.packages ?? []).map(sanitizePkg);
  const nextTarget = preview.target
    ? nextPackages.find((p) => p.id === preview.target!.id) ?? sanitizePkg(preview.target)
    : undefined;

  const nextChanges = (preview.changes ?? []).map((change) => {
    const seatMap = seatIdentityByPkg.get(change.packageId) ?? new Map<string, string>();
    const defaultIdent = secretaryIdentityByPkg.get(change.packageId);
    let fieldsChanged = false;
    const nextFields = change.fields.map((field) => {
      const nextBefore = replacePlaceholdersDeep(field.before, identityNames, seatMap, defaultIdent);
      const nextAfter = replacePlaceholdersDeep(field.after, identityNames, seatMap, defaultIdent);
      if (nextBefore !== field.before || nextAfter !== field.after) {
        fieldsChanged = true;
        return {
          ...field,
          ...(nextBefore !== field.before ? { before: nextBefore } : {}),
          ...(nextAfter !== field.after ? { after: nextAfter } : {}),
        };
      }
      return field;
    });
    return fieldsChanged ? { ...change, fields: nextFields } : change;
  });

  const pkgsChanged = nextPackages.some((p, i) => p !== preview.packages[i]);
  const targetChanged = Boolean(preview.target && nextTarget !== preview.target);
  const changesChanged = nextChanges.some((c, i) => c !== preview.changes[i]);
  if (!pkgsChanged && !targetChanged && !changesChanged) return preview;
  return {
    ...preview,
    ...(pkgsChanged ? { packages: nextPackages } : {}),
    ...(targetChanged ? { target: nextTarget } : {}),
    ...(changesChanged ? { changes: nextChanges } : {}),
  };
}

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
