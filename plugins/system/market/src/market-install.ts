import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { forbidden, isVortexError, type MarketCaller, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { object } from '@hikoo-core/ai-scroll-spec';
import { matchCommunityRevocation, readJsonFile, SerialQueue, writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import {
  error, fingerprint, MarketInstallError, pendingReceiptKey, pendingReceiptPath, pendingReceiptState, receiptPath, receiptState, resourceSnapshot, type CatalogRelease,
  type Installations, type MarketAdoptedType, type MarketAdoptedView, type MarketCatalogView, type MarketInstallRequest, type MarketInstallResult,
  type MarketIssue, type MarketPackageType, type MarketPin, type MarketPreview, type MarketPreviewRequest,
  type MarketUnboundChannelAccount, type MarketUninstallRequest, type MarketUninstallResult, type PendingInstallation, type VerifiedMarketPackage,
} from '@hikoo-plugins/system-shared';
import { adoptedResourceMissing, adoptedVersions, forgetAdoptedCopy, forgetPackageTarget, hasAdoptedReceipt, localAdoptedCopies } from './market-adopted.js';
import type { MarketCatalog } from './market-catalog.js';
import { MarketInstallPlan } from './market-install-plan.js';
import { marketHost } from './market-install-plugins.js';
import type { SubscriptionTarget } from './market-install-presets.js';
import { executeMarketSteps } from './market-install-steps.js';
import { dependenciesOf } from './market-resource-adapters.js';
import { marketPolicy } from './market-scope.js';

const CORE = 'vortex.core';
const uninstallRoutes = {
  skill: ['tooling', 'market.skills.delete'],
  mcp: ['tooling', 'market.mcp.delete'],
  group_template: ['groups', 'market.templates.delete'],
  secretary_template: ['groups', 'market.secretaries.delete'],
  provider_preset: ['gateway', 'market.gateways.delete'],
} as const satisfies Record<Exclude<MarketAdoptedType, 'identity_template'>, readonly [string, string]>;
type CatalogReader = Pick<MarketCatalog, 'list' | 'resolve' | 'approvedBase'> & Partial<Pick<MarketCatalog, 'acceptedIndex'>>;
type AdoptedScan = { copies: Awaited<ReturnType<typeof localAdoptedCopies>>; missing: [MarketAdoptedType, string][] };

function safeIssue(cause: unknown, packageId: string, secrets: string[]): MarketIssue {
  const code = isVortexError(cause) && typeof cause.details?.code === 'string' ? cause.details.code
    : cause instanceof MarketInstallError || isVortexError(cause) ? cause.code : 'INSTALL_FAILED';
  let message = cause instanceof Error ? cause.message : '市场操作失败，请重试。';
  for (const secret of secrets) message = message.replaceAll(secret, '[密钥]');
  return { code, message, packageId, retryable: ![
    'INVALID_ARGUMENT', 'LOCAL_RESOURCE_UNSAFE', 'PIN_MISMATCH', 'MARKET_CATALOG_INCOMPATIBLE', 'MARKET_CATALOG_INVALID',
  ].includes(code) };
}

const tier: Record<MarketPackageType, number> = {
  channel: 0, harness_adapter: 0, skill: 1, mcp: 2, provider_preset: 3, identity_template: 4, group_template: 5, secretary_template: 5,
};

function topologicalPackages(packages: VerifiedMarketPackage[]) {
  const remaining = [...packages].sort((a, b) => tier[a.manifest.type] - tier[b.manifest.type]);
  const ordered: VerifiedMarketPackage[] = [], resolved = new Set<string>();
  while (remaining.length) {
    const ready = remaining.findIndex(pkg => dependenciesOf(pkg).every(dep => resolved.has(dep.id)));
    if (ready === -1) throw error('INVALID_PACKAGE_REF', '锁定依赖不能按拓扑排序。');
    const [pkg] = remaining.splice(ready, 1);
    ordered.push(pkg);
    resolved.add(pkg.id);
  }
  return ordered;
}

function readUnboundChannels(raw: unknown): MarketUnboundChannelAccount[] | undefined {
  if (!raw || typeof raw !== 'object' || !('unboundChannels' in raw)) return undefined;
  const list = (raw as { unboundChannels?: unknown }).unboundChannels;
  if (!Array.isArray(list) || !list.length) return undefined;
  const parsed: MarketUnboundChannelAccount[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.pluginId !== 'string' || typeof rec.accountId !== 'string') continue;
    parsed.push({
      pluginId: rec.pluginId,
      accountId: rec.accountId,
      ...(typeof rec.label === 'string' ? { label: rec.label } : {}),
      reassignedToSecretaryId: typeof rec.reassignedToSecretaryId === 'string' ? rec.reassignedToSecretaryId : null,
      ...(rec.chatBindingsOnly === true && { chatBindingsOnly: true }),
    });
  }
  return parsed.length ? parsed : undefined;
}

export class MarketInstaller {
  private readonly receipts: string;
  private readonly pendingReceipts: string;
  private readonly pendingWrites = new SerialQueue();
  private adoptedScan?: { state: Installations; pending: Promise<AdoptedScan> };

  constructor(private readonly home: string, private readonly catalog: CatalogReader,
    private readonly host: PluginHostBridge, private readonly send: typeof fetch = fetch) {
    this.receipts = receiptPath(home);
    this.pendingReceipts = pendingReceiptPath(home);
  }

  private async state() {
    return receiptState(await resourceSnapshot(this.home, this.receipts));
  }

  private async pendingState() {
    return pendingReceiptState(await resourceSnapshot(this.home, this.pendingReceipts));
  }

  private changePendingReceipt(type: MarketAdoptedType, localId: string, value?: PendingInstallation) {
    return this.pendingWrites.run(async () => {
      const state = await this.pendingState(), key = pendingReceiptKey(type, localId);
      if (value) state[key] = value;
      else if (!Object.hasOwn(state, key)) return false;
      else delete state[key];
      try {
        if (Object.keys(state).length) await writeJsonAtomic(this.pendingReceipts, state);
        else await rm(this.pendingReceipts, { force: true });
      } catch {
        throw error('RECEIPT_COMMIT_FAILED', '市场待提交安装记录保存失败，请重新预览后重试。');
      }
      return true;
    });
  }

  private async persistReceipt(state: Installations) {
    this.adoptedScan = undefined;
    try {
      await writeJsonAtomic(this.receipts, state);
    } catch {
      throw error('RECEIPT_COMMIT_FAILED', '市场安装记录保存失败，请重新预览后重试。');
    } finally {
      this.adoptedScan = undefined;
    }
  }

  private scanAdopted(state: Installations): Promise<AdoptedScan> {
    if (this.adoptedScan && isDeepStrictEqual(state, this.adoptedScan.state)) return this.adoptedScan.pending;
    const missing: AdoptedScan['missing'] = [];
    const pending = localAdoptedCopies(state, this.host, (type, id) => missing.push([type, id]))
      .then(copies => ({ copies, missing })).finally(() => {
        if (this.adoptedScan?.pending === pending) this.adoptedScan = undefined;
      });
    this.adoptedScan = { state, pending };
    return pending;
  }

  async adopted(refresh = false, scope?: MarketCaller): Promise<MarketAdoptedView> {
    const root = scope && marketPolicy(scope).root;
    const state = await this.state();
    const { copies: all, missing } = await this.scanAdopted(state);
    // The view reflects the owner's current state even while a receipt write is pending.
    if (missing.length && isDeepStrictEqual(state, await this.state().catch(() => undefined))) {
      for (const [type, id] of missing) forgetAdoptedCopy(state, type, id);
      await this.persistReceipt(state).catch(() => undefined);
    }
    const copies = root ? all.filter(copy => root.includes(copy.type)) : all;
    if (!copies.length) return { copies: [] };
    const catalog = await (this.catalog.acceptedIndex?.(refresh) ?? this.catalog.list(refresh, root)).catch(() => undefined);
    return { copies: adoptedVersions(copies, catalog), ...(!catalog ? { catalogUnavailable: true } : {}) };
  }

  async forget(type: MarketAdoptedType, localId: string, onlyIfMissing = false) {
    const state = await this.state();
    const recorded = forgetAdoptedCopy(state, type, localId);
    if (!recorded && !Object.hasOwn(await this.pendingState(), pendingReceiptKey(type, localId))) return { removed: false };
    // A queued install may have recreated the resource since the owner deleted it.
    if (onlyIfMissing && !await adoptedResourceMissing(this.host, type, localId)) return { removed: false };
    const pending = await this.changePendingReceipt(type, localId);
    if (recorded) await this.persistReceipt(state);
    return { removed: recorded || pending };
  }

  async forgetPlugin(pluginId: string) {
    const state = await this.state();
    if (!forgetPackageTarget(state, 'plugin', pluginId)) return { removed: false };
    const registry = object(await readJsonFile<unknown>(join(this.home, 'registry.json'), {}), 'plugin registry');
    if (Object.hasOwn(registry, pluginId)) return { removed: false };
    await this.persistReceipt(state);
    return { removed: true };
  }

  async previewDelete(id: string) {
    if (!hasAdoptedReceipt(await this.state(), 'secretary_template', id))
      throw error('MARKET_COPY_NOT_ADOPTED', '该条目没有有效的市场采纳记录，请刷新已安装列表。');
    return this.host.callCapability('groups', 'market.secretaries.previewDelete', { id });
  }

  async uninstall({ type, localId, removeBrowsers, confirmedChannels }: MarketUninstallRequest, scope?: MarketCaller): Promise<MarketUninstallResult> {
    if (scope && !marketPolicy(scope).root.includes(type)) throw forbidden('当前市场书签无权卸载该类型的资源。');
    const state = await this.state();
    if (!hasAdoptedReceipt(state, type, localId))
      throw error('MARKET_COPY_NOT_ADOPTED', '该条目没有有效的市场采纳记录，请刷新已安装列表。');

    let alreadyMissing: boolean;
    let unboundChannels: MarketUnboundChannelAccount[] | undefined;
    try {
      if (type === 'identity_template') {
        await this.host.callCapability('groups', 'market.secretaries.assertIdentityUnused', { id: localId });
        alreadyMissing = await this.host.callCapability('hikoo.core', 'identities.remove', {
          identity: localId, ...(removeBrowsers === undefined ? {} : { removeBrowsers }),
        }, { pluginId: CORE }) === false;
      } else {
        const [capability, method] = uninstallRoutes[type];
        const ownerResult = await this.host.callCapability(capability, method, {
          id: localId, ...(type === 'secretary_template' && confirmedChannels && { confirmedChannels }),
        });
        alreadyMissing = ownerResult === false;
        if (type === 'secretary_template' && !alreadyMissing) {
          unboundChannels = readUnboundChannels(ownerResult);
        }
      }
    } catch (cause) {
      if (!isVortexError(cause) || cause.code !== 'NOT_FOUND' ||
        !await adoptedResourceMissing(this.host, type, localId).catch(() => false)) throw cause;
      alreadyMissing = true;
    }

    forgetAdoptedCopy(state, type, localId);
    const receiptPending = await this.changePendingReceipt(type, localId)
      .then(() => this.persistReceipt(state)).then(() => false, () => true);
    return {
      removed: true, type, localId, dataPreserved: type !== 'identity_template' || removeBrowsers !== true || alreadyMissing,
      ...(alreadyMissing ? { alreadyMissing: true } : {}),
      ...(receiptPending ? { receiptPending: true } : {}),
      ...(unboundChannels ? { unboundChannels } : {}),
    };
  }

  async list(refresh?: boolean, scope?: MarketCaller, types?: readonly MarketPackageType[]): Promise<MarketCatalogView> {
    const root = scope && marketPolicy(scope).root;
    if (root && types && (types.length !== 1 || !root.includes(types[0])))
      throw forbidden('当前市场书签无权查看所请求的资源类型。');
    const [all, local] = await Promise.all([
      this.catalog.list(refresh, types ?? root),
      this.state().then(state => this.scanAdopted(state)).catch(() => undefined),
    ]);
    const adoptedStatus = new Map<string, { copies: number; updates: number }>();
    try {
      const copies = adoptedVersions(local?.copies ?? [], all);
      for (const copy of copies) {
        const entry = adoptedStatus.get(copy.base.id) ?? { copies: 0, updates: 0 };
        entry.copies += 1;
        if (copy.update) entry.updates += 1;
        adoptedStatus.set(copy.base.id, entry);
      }
    } catch {
      // Keep remote catalog browsing available even if a sibling plugin cannot be queried.
    }
    const notice = <T extends Pick<CatalogRelease, 'id' | 'version' | 'community'>>(row: T) => {
      const match = row.community && all.revocations && matchCommunityRevocation(all.revocations.revoked_releases,
        all.revocations.revoked_publishers, row.id, row.version, 'any', row.community);
      return { ...row, revocation: match ? { severity: match.severity, reason: match.reason,
        ...('fixed_version' in match && match.fixed_version ? { fixedVersion: match.fixed_version } : {}) } : undefined };
    };
    const annotateItem = <T extends Pick<CatalogRelease, 'id' | 'version' | 'community'>>(row: T) => {
      const base = notice(row);
      const local = adoptedStatus.get(row.id);
      if (!local) return base;
      return {
        ...base,
        local_status: (local.updates > 0 ? 'updatable' : 'installed') as 'installed' | 'updatable',
        local_copies: local.copies,
      };
    };
    const hasCommunityExecutables = all.items.some(row => row.source === 'community' && (row.type === 'channel' || row.type === 'harness_adapter'));
    const show = !hasCommunityExecutables || await marketHost<boolean>(this.host, 'preferences.community');
    if (show && !scope && !types) return { ...all, items: all.items.map(annotateItem), releases: all.releases.map(notice) };
    const items = all.items.filter(item => (!root || root.includes(item.type)) && (!types || types.includes(item.type)) &&
      (show || item.source !== 'community' || item.type !== 'channel' && item.type !== 'harness_adapter'));
    const ids = new Set(items.map(item => item.id));
    const visible = items.map(annotateItem);
    return { ...all, items: visible, releases: all.releases.filter(row => ids.has(row.id)).map(notice),
      rollbacks: all.rollbacks.filter(row => typeof row === 'object' && row !== null && 'id' in row && typeof row.id === 'string' && ids.has(row.id)) };
  }

  private async plan(request: MarketPreviewRequest, scope: MarketCaller | undefined, secrets: string[]) {
    const policy = scope && marketPolicy(scope);
    const pin: MarketPin = { id: request.id, version: request.version, commit: request.commit };
    const { catalog_revision, packages } = await this.catalog.resolve(pin);
    const root = packages.at(-1);
    if (!root || root.id !== pin.id || root.version !== pin.version || root.commit_sha !== pin.commit)
      throw error('PIN_MISMATCH', '市场解析结果与指定封存版本不同。');
    if (policy && (!policy.root.includes(root.manifest.type) || packages.some(pkg => !policy.effects.includes(pkg.manifest.type))))
      throw forbidden('当前市场书签无权采用该资源或其锁定依赖。');

    const usesPreset = packages.some(pkg => pkg.manifest.type === 'provider_preset');
    const [state, pending, adapters, allowCommunity] = await Promise.all([
      this.state(),
      this.pendingState(),
      usesPreset ? this.host.callCapability<{ subscriptionTargets: SubscriptionTarget[] }>('gateway', 'gateways.adapters', {})
        .catch(() => ({ subscriptionTargets: [] })) : { subscriptionTargets: [] },
      packages.some(pkg => pkg.community) && marketHost<boolean>(this.host, 'preferences.community'),
    ]);
    const commit = async (update: (next: Installations) => void) => {
      const next = structuredClone(state);
      update(next);
      await this.persistReceipt(next);
      Object.assign(state, next);
    };
    const plan = new MarketInstallPlan(this.home, this.host, request.options ?? {},
      adapters.subscriptionTargets ?? [], state, this.catalog, commit, allowCommunity, pending,
      (type, id, value) => this.changePendingReceipt(type, id, value));
    await plan.addAll(topologicalPackages(packages), root);
    const target = plan.packages.find(pkg => pkg.id === root.id)!;
    const issues = plan.issues.map(issue => {
      let message = issue.message;
      for (const secret of secrets) message = message.replaceAll(secret, '[密钥]');
      return { ...issue, message };
    });
    const ready = !issues.length && plan.reviews.every(row => row.confirmed) && plan.changes.every(row => row.confirmed);
    const preview: MarketPreview = {
      pin, catalog_revision, target, packages: plan.packages, harnesses: [], reviews: plan.reviews, changes: plan.changes,
      issues, ready, previewId: '', effectiveOptions: plan.displayOptions(), gateways: plan.gateways(), upgrades: plan.upgrades,
      dependencies: plan.dependencyChanges, seatIdentityPlan: plan.seatIdentityPlan,
    };
    const { catalog_revision: _revision, ...review } = preview;
    const choices = Object.fromEntries(Object.entries(request.options?.choices ?? {}).filter(([, fields]) => Object.keys(fields).length));
    preview.previewId = fingerprint([review, scope, plan.revisions, choices]);
    return { preview, plan, prunedReceipts: plan.prunedReceipts };
  }

  private secrets(request: MarketPreviewRequest) {
    return Object.values(request.options?.providers ?? {}).flatMap(row => row.apiKey?.trim() ? [row.apiKey.trim()] : []);
  }

  async preview(request: MarketPreviewRequest, scope?: MarketCaller) {
    const secrets = this.secrets(request);
    return (await this.plan(request, scope, secrets)).preview;
  }

  async install(request: MarketInstallRequest, scope?: MarketCaller): Promise<MarketInstallResult> {
    const secrets = this.secrets(request);
    try {
      const { preview, plan, prunedReceipts } = await this.plan(request, scope, secrets);
      if (!preview.ready) return { ok: false, error: preview.issues[0] ?? {
        code: 'CONFIRMATION_REQUIRED', message: '请完成预览中的待确认项。', retryable: true,
      } };
      if (preview.previewId !== request.previewId) throw error('PREVIEW_CHANGED', '本机资源或安装选择已变化，请重新预览。');
      if (prunedReceipts) await this.persistReceipt(plan.state);
      const result = await executeMarketSteps(plan.steps);
      if (!result.ok) {
        const issue = safeIssue(result.cause, result.failed.packageId, secrets);
        return { ok: false, error: issue, succeeded: result.succeeded, skipped: result.skipped,
          failed: { ...result.failed, status: 'failed', code: issue.code, reason: issue.message } };
      }
      if (result.succeeded.some(step => step.packageId === request.id)) void this.reportInstall(request.id);
      return { ok: true, target: preview.target, packages: preview.packages, succeeded: result.succeeded, skipped: result.skipped };
    } catch (cause) {
      return { ok: false, error: safeIssue(cause, request.id, secrets) };
    }
  }

  private async reportInstall(id: string): Promise<void> {
    const [category, slug, ...rest] = id.split('/');
    if (!category || !slug || rest.length) return;
    try {
      // The user can turn the count off in Settings; an unanswered question counts as off.
      if (await marketHost<boolean>(this.host, 'preferences.installPing').catch(() => false) !== true) return;
      const status = await this.host.callCapability<{ origin?: unknown }>('hikoo.core', 'platform.account.status', {}, { pluginId: CORE });
      const rawOrigin = typeof status?.origin === 'string' ? status.origin.trim() : '';
      if (!rawOrigin) return;
      const base = new URL(rawOrigin);
      if (base.protocol !== 'https:' && base.protocol !== 'http:') return;
      const endpoint = new URL(
        `/api/market/items/${encodeURIComponent(category)}/${encodeURIComponent(slug)}/install-ping`,
        base.origin,
      );
      await this.send(endpoint, { method: 'POST', signal: AbortSignal.timeout(5_000) });
    } catch {
      // Best-effort telemetry: never fail or retry a completed local install.
    }
  }
}
