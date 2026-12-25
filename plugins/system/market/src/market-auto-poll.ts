import type { PluginLogger } from '@hikoo-core/ai-law-contracts';
import type { MarketCatalog } from './market-catalog.js';

export const MARKET_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;

export class MarketAutoPoll {
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private readonly intervalMs: number;
  private readonly startupDelayMs: number;
  private readonly now: () => number;

  constructor(private readonly catalog: Pick<MarketCatalog, 'lastRefreshedAtMs' | 'refreshRemote'>,
    private readonly logger: Pick<PluginLogger, 'debug'>,
    { intervalMs = MARKET_POLL_INTERVAL_MS, startupDelayMs = 15_000, now = Date.now }:
      { intervalMs?: number; startupDelayMs?: number; now?: () => number } = {}) {
    this.intervalMs = intervalMs;
    this.startupDelayMs = startupDelayMs;
    this.now = now;
  }

  start(): void {
    this.schedule(this.startupDelayMs);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delay: number): void {
    if (this.disposed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
    }, delay).unref();
  }

  private async poll(): Promise<void> {
    let delay = this.intervalMs;
    try {
      const last = await this.catalog.lastRefreshedAtMs();
      if (this.disposed) return;
      const remaining = last === undefined ? 0 : last + this.intervalMs - this.now();
      if (remaining > 0) delay = Math.min(delay, remaining);
      else await this.catalog.refreshRemote();
    } catch (error) {
      if (!this.disposed) this.logger.debug('后台市场目录刷新未完成。', { reason: String(error) });
    } finally {
      this.schedule(delay);
    }
  }
}
