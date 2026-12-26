import { join } from 'node:path';
import type { PluginHostBridge, PluginLogger } from '@hikoo-core/ai-law-contracts';
import { marketStateDir } from '@hikoo-core/ai-scroll-spec';
import { writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import {
  compareVersion, localSlug, packageId, pendingReceiptKey, pendingReceiptPath, pendingReceiptState, receiptPath, receiptState,
  resourceSnapshot, withdrawn, type MarketPreviewRequest,
} from '@hikoo-plugins/system-shared';
import { resolveDefaultMarketPackages, type DefaultMarketPackageSpec } from './default-packages.js';
import type { MarketCatalog } from './market-catalog.js';
import type { MarketInstaller } from './market-install.js';
import { exportMarketResource } from './market-resource-adapters.js';

export interface DefaultPackagesSyncState {
  specVersion: '1';
  seededIds: string[];
  dismissedIds: string[];
  lastRunAt?: string;
}

export interface MarketDefaultSyncOptions {
  readonly packages?: readonly DefaultMarketPackageSpec[];
  readonly logger?: Pick<PluginLogger, 'debug' | 'warn'>;
  readonly serialize?: <T>(work: () => Promise<T>) => Promise<T>;
}

type Catalog = Awaited<ReturnType<MarketCatalog['list']>>;
type LocalCatalog = () => Promise<Catalog | undefined>;

const BASE_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_DELAY_MS = 15 * 60_000;
const MAX_RETRIES = 5;

const stateIds = z.array(z.unknown()).transform(ids =>
  [...new Set(ids.filter((id): id is string => packageId.safeParse(id).success))]);
const stateSchema = z.object({
  specVersion: z.literal('1'),
  seededIds: stateIds,
  dismissedIds: stateIds,
  lastRunAt: z.iso.datetime().optional().catch(undefined),
});

function isRevokedOrWithdrawn(item: Catalog['items'][number], catalog: Catalog) {
  return withdrawn(item, catalog.rollbacks) || Boolean(catalog.revocations?.revoked_releases.some(row =>
    row.id === item.id && row.version === item.version && row.severity !== 'advisory'));
}

export class MarketDefaultSync {
  private readonly packages: readonly DefaultMarketPackageSpec[];
  private readonly specIds: ReadonlySet<string>;
  private readonly statePath: string;
  private readonly serialize: NonNullable<MarketDefaultSyncOptions['serialize']>;
  private readonly activeWrites = new Set<Promise<void>>();
  private disposed = false;
  private inFlight?: Promise<void>;
  private rerunAfterCurrent = false;
  private timer?: ReturnType<typeof setTimeout>;
  private retryAttempt = 0;

  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'list'>,
    private readonly installer: Pick<MarketInstaller, 'preview' | 'install'>, private readonly host: PluginHostBridge,
    private readonly options: MarketDefaultSyncOptions = {}) {
    this.packages = resolveDefaultMarketPackages(options.packages, undefined, message => options.logger?.warn(message));
    this.specIds = new Set(this.packages.map(spec => spec.id));
    this.statePath = join(marketStateDir(home), 'default-packages-state.json');
    this.serialize = options.serialize ?? (work => work());
  }

  start(readLocal: LocalCatalog): void {
    if (!this.disposed && this.packages.length && !this.timer && !this.inFlight) this.schedule(0, readLocal);
  }

  onCatalogRefreshed(): void {
    if (this.disposed) return;
    this.clearTimer();
    if (this.inFlight) this.rerunAfterCurrent = true;
    else void this.sync({ refresh: false });
  }

  // The market.install handler already holds the shared RPC queue.
  async onManualInstall(packageIds: readonly string[]): Promise<void> {
    const ids = new Set(packageIds.filter(id => this.specIds.has(id)));
    if (this.disposed || !ids.size) return;
    try {
      const state = await this.readState();
      state.seededIds = [...new Set([...state.seededIds, ...ids])];
      state.dismissedIds = state.dismissedIds.filter(id => !ids.has(id));
      await this.saveState(state);
    } catch (cause) {
      this.warn('手动采用的默认市场包状态未能保存。', cause);
    }
  }

  sync({ refresh = true, readLocal }: { refresh?: boolean; readLocal?: LocalCatalog } = {}): Promise<void> {
    if (this.disposed || !this.packages.length) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    this.clearTimer();
    this.inFlight = this.run(readLocal ?? (() => this.catalog.list(refresh))).finally(() => {
      this.inFlight = undefined;
      if (this.rerunAfterCurrent && !this.disposed) {
        this.rerunAfterCurrent = false;
        void this.sync({ refresh: false });
      }
    });
    return this.inFlight;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.rerunAfterCurrent = false;
    this.clearTimer();
    await Promise.all([...this.activeWrites]);
  }

  private clearTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delay: number, readLocal?: LocalCatalog) {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sync({ refresh: false, readLocal });
    }, delay).unref();
  }

  private scheduleRetry() {
    if (this.disposed || this.timer || this.retryAttempt >= MAX_RETRIES) return;
    const delay = Math.min(BASE_RETRY_DELAY_MS * 2 ** this.retryAttempt, MAX_RETRY_DELAY_MS);
    this.retryAttempt += 1;
    this.schedule(delay);
  }

  private warn(message: string, cause: unknown, packageId?: string) {
    const reason = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : undefined;
    this.options.logger?.warn(message, { packageId, reason });
  }

  private async readState(): Promise<DefaultPackagesSyncState> {
    const snapshot = await resourceSnapshot(this.home, this.statePath);
    if (!snapshot) return { specVersion: '1', seededIds: [], dismissedIds: [] };
    if (snapshot.kind !== 'file') throw new Error('默认市场包状态路径必须是普通文件。');
    try {
      return stateSchema.parse(JSON.parse(snapshot.bytes.toString('utf8')));
    } catch (cause) {
      throw new Error('默认市场包状态无法读取，已保留原文件。', { cause });
    }
  }

  private async trackWrite<T>(work: () => Promise<T>): Promise<T> {
    const result = Promise.resolve().then(work);
    const settled = result.then(() => undefined, () => undefined);
    this.activeWrites.add(settled);
    try {
      return await result;
    } finally {
      this.activeWrites.delete(settled);
    }
  }

  private async saveState(state: DefaultPackagesSyncState) {
    if (!this.disposed) await this.trackWrite(() => writeJsonAtomic(this.statePath, state));
  }

  private async run(readCatalog: LocalCatalog): Promise<void> {
    let hasRetryableFailure = false;
    try {
      const catalog = await readCatalog();
      if (!catalog) return;
      for (const spec of this.packages) {
        if (this.disposed) break;
        const retry = await this.serialize(async () => {
          if (this.disposed) return false;
          const state = await this.readState();
          try {
            return await this.reconcile(spec, catalog, state);
          } catch (cause) {
            this.warn('默认市场包同步失败。', cause, spec.id);
            return true;
          }
        });
        hasRetryableFailure ||= retry;
      }
      if (!this.disposed) {
        await this.serialize(async () => {
          const state = await this.readState();
          state.lastRunAt = new Date().toISOString();
          await this.saveState(state);
        });
      }
    } catch (cause) {
      if (!this.disposed) {
        this.warn('默认市场包同步未完成。', cause);
        hasRetryableFailure = true;
      }
    }
    if (hasRetryableFailure) this.scheduleRetry();
    else this.retryAttempt = 0;
  }

  private async reconcile(spec: DefaultMarketPackageSpec, catalog: Catalog, state: DefaultPackagesSyncState): Promise<boolean> {
    if (this.disposed || state.dismissedIds.includes(spec.id)) return false;

    const installations = receiptState(await resourceSnapshot(this.home, receiptPath(this.home)));
    const instances = spec.type === 'skill' ? installations.skillInstances : installations.mcpInstances;
    const copies = Object.values(instances).filter(copy => copy?.marketId === spec.id);
    const slug = localSlug(spec.id);
    const localIds = new Set([slug, ...copies.map(copy => copy.localId)]);
    const exports = new Map(await Promise.all([...localIds].map(async localId => {
      const { exists } = await exportMarketResource(this.host, spec.type, localId);
      return [localId, exists] as const;
    })));

    const liveCopies = copies.filter(copy => exports.get(copy.localId) === true);
    const wasSeeded = state.seededIds.includes(spec.id);
    const upgrading = liveCopies.length > 0;
    const recovering = !upgrading && exports.get(slug) === true;
    if (!upgrading) {
      if (wasSeeded || copies.length > 0) {
        state.dismissedIds.push(spec.id);
        await this.saveState(state);
        return false;
      }
    } else {
      if (!wasSeeded) {
        state.seededIds.push(spec.id);
        await this.saveState(state);
      }
      if (!spec.autoUpdate) return false;
    }

    const item = catalog.items.find(row => row.id === spec.id);
    if (!item) return false;
    if (item.type !== spec.type || isRevokedOrWithdrawn(item, catalog)) {
      this.options.logger?.warn('已跳过类型不符、已吊销或已撤回的默认市场包。', { packageId: spec.id });
      return false;
    }

    const request: MarketPreviewRequest = { id: item.id, version: item.version, commit: item.commit_sha };
    if (recovering) {
      const pending = pendingReceiptState(await resourceSnapshot(this.home, pendingReceiptPath(this.home)));
      const row = pending[pendingReceiptKey(spec.type, slug)];
      if (row?.resourceType !== spec.type || row.localId !== slug || row.marketId !== item.id ||
        row.base?.version !== item.version || row.base.commit !== item.commit_sha || row.base.content_sha256 !== item.content_sha256) {
        this.options.logger?.debug('已跳过本地同名资源。', { packageId: spec.id });
        return false;
      }
      request.options = { localIds: { [spec.id]: slug } };
    } else if (upgrading) {
      const copy = liveCopies.find(row => row.localId === slug) ?? (liveCopies.length === 1 ? liveCopies[0] : undefined);
      if (!copy || compareVersion(item.version, copy.base.version) <= 0) return false;
      if (copy.localId !== slug || liveCopies.length > 1) request.options = { localIds: { [spec.id]: copy.localId } };
    }

    if (this.disposed) return false;
    const preview = await this.installer.preview(request);
    if (!preview.ready) {
      const retry = preview.issues.length > 0 && preview.issues.every(issue => issue.code === 'UNAVAILABLE');
      if (retry) this.warn('默认市场包预览暂不可用。', preview.issues[0].message, spec.id);
      return retry;
    }
    const upgrades = preview.upgrades ?? [];
    const target = upgrades.find(row => row.packageId === spec.id);
    // A ready recovery plan has verified the pending content and can commit without applying any resource changes.
    const canRecover = recovering && target?.localId === slug && target.status === 'fast-forward' &&
      preview.changes.every(change => change.action === 'reuse');
    const canApply = target !== undefined
      && preview.packages.every(pkg => pkg.type === 'skill' || pkg.type === 'mcp')
      && (upgrading
        ? upgrades.every(row => (row.status === 'fast-forward' || row.status === 'up-to-date')
          && row.fields.every(field => field.kind === 'upstream'))
        : recovering ? canRecover : target.status === 'install');
    if (!canApply || this.disposed) return false;

    const result = await this.trackWrite(async () => {
      const installed = await this.installer.install({ ...request, previewId: preview.previewId });
      if (installed.ok && !upgrading) {
        state.seededIds.push(spec.id);
        await writeJsonAtomic(this.statePath, state);
      }
      return installed;
    });
    if (result.ok) return false;
    this.warn('默认市场包安装失败。', result.error.message, spec.id);
    return result.error.retryable;
  }
}
