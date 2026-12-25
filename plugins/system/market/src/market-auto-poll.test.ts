import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { marketCatalogCacheDir, marketStateDir } from '@hikoo-core/ai-scroll-spec';
import { writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { hash, receiptPath } from '@hikoo-plugins/system-shared';
import { MarketAutoPoll, MARKET_POLL_INTERVAL_MS } from './market-auto-poll.js';
import { MarketCatalog } from './market-catalog.js';
import { MarketInstaller } from './market-install.js';
import { temporaryHome } from './testing/home.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test('market polling waits for the latest success and stops scheduling after disposal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  let last = Date.now() - 10;
  const refresh = t.mock.fn(async () => { last = Date.now(); });
  const poller = new MarketAutoPoll({ lastRefreshedAtMs: async () => last, refreshRemote: refresh },
    { debug: () => assert.fail('unexpected refresh failure') }, { intervalMs: 100, startupDelayMs: 15 });
  t.after(() => poller.dispose());
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate(); };
  poller.start();
  await advance(15);
  assert.equal(refresh.mock.callCount(), 0);
  last = Date.now();
  await advance(75);
  assert.equal(refresh.mock.callCount(), 0);
  await advance(25);
  assert.equal(refresh.mock.callCount(), 1);
  poller.dispose();
  await advance(8 * MARKET_POLL_INTERVAL_MS);
  assert.equal(refresh.mock.callCount(), 1);
});

test('automatic and manual adopted refresh share one Git fetch and offline polling preserves the accepted ref', { timeout: 8_000 }, async t => {
  const home = await temporaryHome(t), repo = join(home, 'source');
  const git = (...args: string[]) => execFileSync('git', ['-C', home, '-c', 'user.name=Market test', '-c',
    'user.email=market@invalid.test', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', repo);
  const taxonomy = JSON.stringify({ version: '1.0.0', officialCategories: [], allowedLicenses: ['MIT'] });
  await writeFile(join(repo, 'taxonomy.json'), taxonomy);
  async function commit(revision: number) {
    await writeJsonAtomic(join(repo, 'manifest.json'), {
      schema_version: '1.1', repo: 'hikoohq/market-of-ai', catalog_revision: revision, head_sha: 'a'.repeat(40),
      taxonomy_sha: hash(Buffer.from(taxonomy)).slice(0, 16), item_count: 0, items: [], releases: [], rollbacks: [],
    });
    git('-C', repo, 'add', '.');
    git('-C', repo, 'commit', '-qm', 'Catalog ' + revision);
    return git('-C', repo, 'rev-parse', 'HEAD');
  }
  const initialTip = await commit(1);
  const refreshed: string[] = [];
  let now = 0;
  const catalog = new MarketCatalog(home, repo, undefined, undefined, { now: () => now, onRefreshed: tip => refreshed.push(tip) });
  t.after(() => catalog.dispose());
  await catalog.refreshRemote();
  const nextTip = await commit(2);
  assert.deepEqual(refreshed, [initialTip]);
  await writeJsonAtomic(receiptPath(home), {
    'skills/adopted': { version: '1.0.0', commit: 'a'.repeat(40), content_sha256: 'b'.repeat(64),
      targets: [{ kind: 'skill', id: 'local-copy' }] },
  });
  const bridge = { async callCapability(_capability: string, method: string) {
    assert.equal(method, 'market.skills.exists');
    return { exists: { 'local-copy': true } };
  } } as unknown as PluginHostBridge;
  const installer = new MarketInstaller(home, catalog, bridge);
  const traceFile = join(home, 'git.trace');
  const priorTrace = process.env.GIT_TRACE;
  process.env.GIT_TRACE = traceFile;
  t.after(() => { if (priorTrace === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = priorTrace; });
  const entered = gate(), unblock = gate(), requestEntered = gate(), offline = gate();
  const methods = catalog as unknown as { refresh(): Promise<unknown> };
  const fetch = methods.refresh;
  const fetching = t.mock.method(methods, 'refresh', async () => {
    entered.release();
    await unblock.promise;
    return fetch.call(methods);
  });
  const acceptedIndex = catalog.acceptedIndex.bind(catalog);
  t.mock.method(catalog, 'acceptedIndex', async (refresh?: boolean) => {
    requestEntered.release();
    return acceptedIndex(refresh);
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logger = { debug: t.mock.fn(() => offline.release()) };
  const poller = new MarketAutoPoll(catalog, logger, { now: () => now, startupDelayMs: 10 });
  t.after(() => { unblock.release(); poller.dispose(); });
  now = MARKET_POLL_INTERVAL_MS;
  poller.start();
  t.mock.timers.tick(10);
  await entered.promise;
  const manual = installer.adopted(true);
  await requestEntered.promise;
  unblock.release();
  const adopted = await manual;
  assert.deepEqual(adopted.copies.map(row => row.localId), ['local-copy']);
  assert.equal(adopted.catalogUnavailable, undefined);
  assert.equal(fetching.mock.callCount(), 1);
  assert.equal((await readFile(traceFile, 'utf8')).match(/built-in: git fetch(?=\s)/g)?.length, 1);
  assert.deepEqual(refreshed, [initialTip, nextTip]);
  assert.deepEqual(JSON.parse(await readFile(join(marketStateDir(home), 'catalog-refresh-state.json'), 'utf8')),
    { lastRefreshedAtMs: now, tip: nextTip });

  await rename(repo, join(home, 'offline'));
  now += MARKET_POLL_INTERVAL_MS;
  t.mock.timers.tick(MARKET_POLL_INTERVAL_MS);
  await offline.promise;
  assert.equal(logger.debug.mock.callCount(), 1);
  assert.equal(fetching.mock.callCount(), 2);
  assert.equal((await catalog.acceptedIndex()).catalog_revision, 2);
  assert.equal((await readFile(join(marketCatalogCacheDir(home), 'refs/hikoo/market/accepted'), 'utf8')).trim(), nextTip);
  assert.deepEqual(refreshed, [initialTip, nextTip]);
  poller.dispose();
  t.mock.timers.tick(MARKET_POLL_INTERVAL_MS * 3);
  await setImmediate();
  assert.equal(fetching.mock.callCount(), 2);
});
