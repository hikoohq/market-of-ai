import { isValidHikooId, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { compareVersion, pinSchema, releaseKey, withdrawn, type CatalogIndex } from '@hikoo-plugins/system-shared';
import type { MarketAdoptedCopy, MarketAdoptedType, MarketResourceRef } from '@hikoo-plugins/system-shared';
import type { IdentityInstanceReceipt } from '@hikoo-plugins/system-shared';
import type { Installations } from '@hikoo-plugins/system-shared';
import { checkMarketResourcesExist, marketResourceKind } from './market-resource-adapters.js';
import { templatePaths, templateReceiptKey, templateTargets, templateTypes } from '@hikoo-plugins/system-shared';

const paths: Record<MarketAdoptedType, string> = {
  skill: 'skills', mcp: 'mcps', identity_template: 'identity-templates', ...templatePaths,
};

type Copy = MarketAdoptedCopy & { digest: string };

function adoptedTarget(state: Installations, type: MarketAdoptedType, localId: string) {
  const instances = type === 'skill' ? state.skillInstances : type === 'mcp' ? state.mcpInstances
    : type === 'identity_template' ? state.identityInstances : state.templateInstances;
  const template = type === 'group_template' || type === 'secretary_template' || type === 'provider_preset';
  const key = template ? templateReceiptKey(type, localId) : localId;
  const kind = template ? templateTargets[type] : marketResourceKind(type);
  return { instances, template, key, kind };
}

function receiptPin(type: MarketAdoptedType, marketId: unknown, base: IdentityInstanceReceipt['base'] | undefined) {
  if (typeof marketId !== 'string' || !marketId.startsWith(paths[type] + '/') ||
    typeof base?.content_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(base.content_sha256)) return;
  const pin = pinSchema.safeParse({ id: marketId, version: base.version, commit: base.commit });
  return pin.success ? pin.data : undefined;
}

export function hasAdoptedReceipt(state: Installations, type: MarketAdoptedType, localId: string): boolean {
  const { instances, template, key, kind } = adoptedTarget(state, type, localId);
  if (Object.hasOwn(instances, key)) {
    const row = instances[key];
    return row?.localId === localId && (!template || ('resourceType' in row && row.resourceType === type)) &&
      !!receiptPin(type, row.marketId, row.base);
  }
  const matches = Object.entries(state.packages).filter(([id, record]) =>
    Array.isArray(record?.targets) && record.targets.some(target => target?.kind === kind && target.id === localId) &&
    receiptPin(type, id, record));
  return matches.length === 1;
}

export function forgetAdoptedCopy(state: Installations, type: MarketAdoptedType, localId: string): boolean {
  const { instances, key, kind } = adoptedTarget(state, type, localId);
  const removed = Object.hasOwn(instances, key);
  if (removed) delete instances[key];
  return forgetPackageTarget(state, kind, localId) || removed;
}

export function forgetPackageTarget(state: Installations, kind: MarketResourceRef['kind'], id: string): boolean {
  let removed = false;
  for (const [marketId, record] of Object.entries(state.packages)) {
    const targets = record?.targets;
    if (!Array.isArray(targets) || !targets.some(target => target?.kind === kind && target.id === id)) continue;
    const retained = targets.filter(target => target?.kind !== kind || target.id !== id);
    if (retained.length) record.targets = retained;
    else delete state.packages[marketId];
    removed = true;
  }
  return removed;
}

export function pruneMissingPresets(state: Installations, gateways: ReadonlyArray<{ id: string }>): boolean {
  let pruned = false;
  for (const row of Object.values(state.templateInstances)) {
    if (row?.resourceType === 'provider_preset' && isValidHikooId(row.localId) && !gateways.some(gateway => gateway.id === row.localId))
      pruned = forgetAdoptedCopy(state, 'provider_preset', row.localId) || pruned;
  }
  return pruned;
}

const listGateways = (host: PluginHostBridge) => host.callCapability<{ gateways: Array<{ id: string }> }>('gateway', 'gateways.list', {})
  .then(result => result.gateways);

export async function adoptedResourceMissing(host: PluginHostBridge, type: MarketAdoptedType, id: string): Promise<boolean> {
  if (type === 'provider_preset') return (await listGateways(host).catch(() => undefined))?.some(gateway => gateway.id === id) === false;
  return (await checkMarketResourcesExist(host, type, [id]))[id] === false;
}

export async function localAdoptedCopies(state: Installations, host: PluginHostBridge,
  onMissing?: (type: MarketAdoptedType, localId: string) => void): Promise<Copy[]> {
  const byType = new Map<MarketAdoptedType, Copy[]>();
  function read(type: MarketAdoptedType, row: IdentityInstanceReceipt, key: string) {
    if (!row || !isValidHikooId(row.localId)) return;
    const template = type === 'group_template' || type === 'secretary_template' || type === 'provider_preset';
    if (key !== (template ? templateReceiptKey(type, row.localId) : row.localId)) return;
    const base = receiptPin(type, row.marketId, row.base);
    if (!base) return;
    const copies = byType.get(type) ?? [];
    copies.push({ type, localId: row.localId, base, digest: row.base.content_sha256 });
    byType.set(type, copies);
  }
  for (const [key, row] of Object.entries(state.skillInstances)) read('skill', row, key);
  for (const [key, row] of Object.entries(state.mcpInstances)) read('mcp', row, key);
  for (const [key, row] of Object.entries(state.identityInstances)) read('identity_template', row, key);
  for (const [key, row] of Object.entries(state.templateInstances)) {
    if (!row || !templateTypes.includes(row.resourceType)) continue;
    read(row.resourceType, row, key);
  }
  const groups = await Promise.all([...byType].map(async ([type, copies]) => {
    const ids = copies.map(copy => copy.localId);
    const exists = type === 'provider_preset'
      ? await listGateways(host).then(gateways => {
        const present = new Set(gateways.map(({ id }) => id));
        return Object.fromEntries(ids.map(id => [id, present.has(id)]));
      }).catch(() => undefined)
      : await checkMarketResourcesExist(host, type, ids);
    return copies.filter(copy => {
      const present = exists?.[copy.localId];
      if (present === false) onMissing?.(type, copy.localId);
      return present === true;
    });
  }));
  return groups.flat()
    .sort((a, b) => a.type.localeCompare(b.type) || a.localId.localeCompare(b.localId));
}

export function adoptedVersions(copies: Copy[], catalog?: Pick<CatalogIndex, 'items' | 'releases' | 'rollbacks'>): MarketAdoptedCopy[] {
  const active = new Map(catalog?.items.map(row => [row.id, row]));
  const releases = new Map(catalog?.releases.map(row => [releaseKey(row), row]));
  return copies.map(({ digest, ...copy }) => {
    const target = active.get(copy.base.id);
    if (target?.type !== copy.type) return copy;
    const named = { ...copy, name: target.name };
    const base = releases.get(releaseKey(copy.base));
    if (copy.type === 'provider_preset' || base?.commit_sha !== copy.base.commit || base.content_sha256 !== digest ||
      compareVersion(target.version, copy.base.version) <= 0 || withdrawn(target, catalog?.rollbacks ?? [])) return named;
    const update = { id: target.id, version: target.version, commit: target.commit_sha };
    return { ...named, update };
  });
}
