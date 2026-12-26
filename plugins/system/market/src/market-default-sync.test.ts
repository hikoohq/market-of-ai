import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { unavailable, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { marketCatalogCacheDir, marketStateDir } from '@hikoo-core/ai-scroll-spec';
import { verifyCommunityRevocations, writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import {
  currentMarketRepo, fingerprint, hash, localSlug, lockedPin, pendingReceiptPath, receiptPath, receiptState, resourceSnapshot,
  type MarketInstallResult, type MarketPreview, type MarketPreviewRequest, type VerifiedMarketPackage,
} from '@hikoo-plugins/system-shared';
import { DEFAULT_MARKET_PACKAGES, resolveDefaultMarketPackages, type DefaultMarketPackageSpec } from './default-packages.js';
import { MarketCatalog } from './market-catalog.js';
import { MarketDefaultSync, type DefaultPackagesSyncState, type MarketDefaultSyncOptions } from './market-default-sync.js';
import { MarketInstaller } from './market-install.js';
import { marketPlugin } from './plugin.js';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';
import { temporaryHome } from './testing/home.js';
import { ownerRpc } from './testing/owners.js';

const [browser, playwright, desktop] = DEFAULT_MARKET_PACKAGES;
const commit = 'a'.repeat(40);
const taxonomy = { version: '1.0.0', officialCategories: [], allowedLicenses: ['MIT'] };
const stateFile = (home: string) => join(home, 'market', 'default-packages-state.json');
const skillText = (version: string) => '---\nname: fixture\ndescription: Example skill\n---\nRelease ' + version + '\n';
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const caller = { callerKind: 'host', callerId: 'host' } as const;
const readState = async (home: string): Promise<DefaultPackagesSyncState> => JSON.parse(await readFile(stateFile(home), 'utf8'));
const receipts = async (home: string) => receiptState(await resourceSnapshot(home, receiptPath(home)));

function release(spec: DefaultMarketPackageSpec, version = '1.0.0', localCommit = commit) {
  const slug = localSlug(spec.id);
  const common = { id: spec.id, version, name: slug, type: spec.type, market_group: 'tooling' };
  if (spec.type === 'skill') {
    return fixtureRelease(localCommit, { ...common, entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': skillText(version) });
  }
  const mcp = { specVersion: '1', id: slug, name: slug, type: 'stdio', command: 'fixture-mcp', args: [version] };
  return fixtureRelease(localCommit, { ...common, entrypoints: { mcp: 'mcp.json' } }, { 'mcp.json': JSON.stringify(mcp) });
}

function catalogView(releases: VerifiedMarketPackage[]): Awaited<ReturnType<MarketCatalog['list']>> {
  const items = releases.map(row => ({
    ...row.manifest, ...lockedPin(row), path: row.path, dependency_lock: row.dependency_lock, source: 'official' as const,
  }));
  return { schema_version: '1.1', repo: currentMarketRepo(), catalog_revision: 1, head_sha: commit,
    taxonomy_sha: hash(JSON.stringify(taxonomy)).slice(0, 16), taxonomy, items, item_count: items.length, releases, rollbacks: [] };
}

function toolFile(home: string, spec: DefaultMarketPackageSpec, localId = localSlug(spec.id)) {
  return spec.type === 'skill' ? join(home, 'skills', localId, 'SKILL.md') : join(home, 'mcp', localId + '.json');
}

function toolingHost(home: string): PluginHostBridge {
  const capability = { name: 'tooling', version: 1 };
  return {
    listCapabilities: () => [capability],
    listCapabilityProviders: name => name === 'tooling' ? [{ pluginId: 'hikoo.hand-of-ai', capability }] : [],
    onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(name: string, method: string, params?: Record<string, unknown>) {
      if (method === 'preferences.installPing') return false as T;
      assert.equal(name, 'tooling');
      if (method === 'market.skills.export' || method === 'market.skills.apply') return await ownerRpc(home, method, params) as T;
      assert.ok(method === 'market.mcps.export' || method === 'market.mcps.apply', method);
      const { id, document, expectedRevision } = params as { id: string; document?: unknown; expectedRevision?: string | null };
      const path = join(home, 'mcp', id + '.json');
      const snapshot = await resourceSnapshot(home, path);
      const current = snapshot?.kind === 'file' ? JSON.parse(snapshot.bytes.toString('utf8')) : null;
      const revision = current && fingerprint(current);
      if (method === 'market.mcps.export') return { exists: current !== null, document: current, revision, excludedFields: [] } as T;
      assert.equal(expectedRevision, revision);
      await writeJsonAtomic(path, document);
      return { revision: fingerprint(document) } as T;
    },
  };
}

async function setup(t: TestContext, all = DEFAULT_MARKET_PACKAGES.map(spec => release(spec)), options: MarketDefaultSyncOptions = {}) {
  const home = await temporaryHome(t);
  const host = toolingHost(home);
  const view = catalogView(all);
  const catalog = { ...fixtureCatalog(1, ...all.map(pkg => [pkg])), list: async (_refresh?: boolean) => view };
  const installer = new MarketInstaller(home, catalog, host);
  const sync = new MarketDefaultSync(home, catalog, installer, host, { packages: DEFAULT_MARKET_PACKAGES, ...options });
  t.after(() => sync.dispose());
  return { home, host, view, catalog, installer, sync };
}

async function manualInstall(installer: MarketInstaller, pkg: VerifiedMarketPackage, localId?: string) {
  const request = { ...pin(pkg), ...(localId ? { options: { localIds: { [pkg.id]: localId } } } : {}) };
  const preview = await installer.preview(request);
  assert.equal(preview.ready, true, JSON.stringify(preview.issues));
  const result = await installer.install({ ...request, previewId: preview.previewId });
  assert.equal(result.ok, true, JSON.stringify(result));
}

function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

test('validates list overrides, keeps the first entry per ID and allows an empty list', () => {
  const raw = JSON.stringify([{ id: browser.id, type: 'skill' }, { ...browser, autoUpdate: false }]);
  assert.deepEqual(resolveDefaultMarketPackages(undefined, raw), [browser]);
  assert.deepEqual(resolveDefaultMarketPackages([{ ...browser, autoUpdate: false }, browser], raw), [{ ...browser, autoUpdate: false }]);
  assert.deepEqual(resolveDefaultMarketPackages(undefined, ' [] '), []);
  assert.deepEqual(resolveDefaultMarketPackages([], 'malformed'), []);
  for (const malformed of ['{', JSON.stringify([{ id: playwright.id, type: 'skill' }]), JSON.stringify([{ ...browser, extra: true }])]) {
    const warnings: string[] = [];
    assert.deepEqual(resolveDefaultMarketPackages(undefined, malformed, message => warnings.push(message)), DEFAULT_MARKET_PACKAGES);
    assert.equal(warnings.length, 1);
  }
});

test('cold sync installs the default skills and MCP with matching previews and receipts', async t => {
  const { home, installer, sync } = await setup(t);
  const preview = t.mock.method(installer, 'preview');
  const install = t.mock.method(installer, 'install');
  await sync.sync();
  const recorded = await receipts(home);
  for (const spec of DEFAULT_MARKET_PACKAGES) {
    const pkg = release(spec);
    const request = preview.mock.calls.find(call => call.arguments[0].id === spec.id);
    assert.deepEqual(request?.arguments[0], pin(pkg));
    const planned = await request?.result;
    assert.ok(planned);
    const applied = install.mock.calls.find(call => call.arguments[0].id === spec.id);
    assert.deepEqual(applied?.arguments[0], { ...pin(pkg), previewId: planned.previewId });
    const slug = localSlug(spec.id);
    const instance = (spec.type === 'skill' ? recorded.skillInstances : recorded.mcpInstances)[slug];
    assert.equal(instance.marketId, spec.id);
    assert.equal(instance.base.version, pkg.version);
    assert.equal(instance.base.commit, pkg.commit_sha);
    assert.equal(instance.base.content_sha256, pkg.content_sha256);
  }
  assert.equal(await readFile(toolFile(home, browser), 'utf8'), skillText('1.0.0'));
  assert.equal(await readFile(toolFile(home, desktop), 'utf8'), skillText('1.0.0'));
  assert.deepEqual(JSON.parse(await readFile(toolFile(home, playwright), 'utf8')).args, ['1.0.0']);
  const state = await readState(home);
  assert.deepEqual(new Set(state.seededIds), new Set(DEFAULT_MARKET_PACKAGES.map(spec => spec.id)));
  assert.deepEqual(state.dismissedIds, []);
  assert.ok(Number.isFinite(Date.parse(state.lastRunAt ?? '')));
});

test('fills a catalog gap after installing the available default packages', async t => {
  const { home, view, sync } = await setup(t);
  const latest = view.items;
  view.items = latest.filter(row => row.id !== desktop.id);
  view.item_count = view.items.length;
  await sync.sync();
  assert.deepEqual(new Set((await readState(home)).seededIds), new Set([browser.id, playwright.id]));
  await assert.rejects(readFile(toolFile(home, desktop)), { code: 'ENOENT' });

  view.items = latest;
  view.item_count = latest.length;
  await sync.sync({ refresh: false });
  assert.equal(await readFile(toolFile(home, desktop), 'utf8'), skillText('1.0.0'));
});

test('preserves a manually created same-name skill', async t => {
  const { home, sync } = await setup(t, [release(browser)], { packages: [browser] });
  const local = toolFile(home, browser);
  await mkdir(dirname(local), { recursive: true });
  await writeFile(local, 'Personal skill');
  await sync.sync();
  assert.deepEqual((await readState(home)).seededIds, []);
  assert.equal(await readFile(local, 'utf8'), 'Personal skill');
  await assert.rejects(readFile(receiptPath(home)), { code: 'ENOENT' });
});

test('BULL-06 default sync resumes an exact pending MCP receipt while preserving locally changed content', async t => {
  const pkg = release(playwright), next = release(playwright, '2.0.0', 'b'.repeat(40));
  const { home, host, view, installer, sync } = await setup(t, [pkg, next], { packages: [playwright] });
  const [originalItem, newItem] = view.items;
  view.items = [originalItem];
  const hostCall = host.callCapability;
  let applies = 0;
  t.mock.method(host, 'callCapability', async (name: string, method: string, params?: Record<string, unknown>) => {
    const result = await hostCall(name, method, params);
    if (method === 'market.mcps.apply' && ++applies === 1) await mkdir(receiptPath(home), { recursive: true });
    return result;
  });
  const install = t.mock.method(installer, 'install');
  const file = toolFile(home, playwright), pendingPath = pendingReceiptPath(home);
  await sync.sync();
  const failed = await install.mock.calls[0].result;
  assert.ok(failed);
  assert.equal(!failed.ok && failed.error.code, 'RECEIPT_COMMIT_FAILED');
  await rmdir(receiptPath(home));
  const candidate = await readFile(file), pending = await readFile(pendingPath);
  assert.deepEqual((await readState(home)).seededIds, []);

  view.items = [newItem];
  await sync.sync();
  view.items = [originalItem];
  const changed = { ...JSON.parse(candidate.toString()), args: ['local change'] };
  await writeJsonAtomic(file, changed);
  await sync.sync();
  assert.equal(install.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), changed);
  assert.deepEqual(await readFile(pendingPath), pending);
  await assert.rejects(readFile(receiptPath(home)), { code: 'ENOENT' });

  await writeFile(file, candidate);
  await sync.sync();
  assert.equal(install.mock.callCount(), 2);
  assert.equal(applies, 1);
  assert.equal((await receipts(home)).mcpInstances[localSlug(playwright.id)].marketId, playwright.id);
  assert.deepEqual((await readState(home)).seededIds, [playwright.id]);
  await assert.rejects(readFile(pendingPath), { code: 'ENOENT' });
});

test('remembers direct deletion and forget with or without files, and allows a later manual reinstall', async t => {
  const { home, catalog, host, installer, sync } = await setup(t);
  await sync.sync();
  await rm(dirname(toolFile(home, browser)), { recursive: true });
  assert.deepEqual(await installer.forget('mcp', localSlug(playwright.id)), { removed: true });
  await rm(toolFile(home, playwright));
  assert.deepEqual(await installer.forget('skill', localSlug(desktop.id)), { removed: true });
  await sync.sync();
  assert.deepEqual(new Set((await readState(home)).dismissedIds), new Set([browser.id, playwright.id, desktop.id]));
  assert.equal(await readFile(toolFile(home, desktop), 'utf8'), skillText('1.0.0'));
  assert.equal((await receipts(home)).skillInstances[localSlug(desktop.id)], undefined);

  const restarted = new MarketDefaultSync(home, catalog, installer, host, { packages: DEFAULT_MARKET_PACKAGES });
  t.after(() => restarted.dispose());
  await restarted.sync();
  for (const spec of [browser, playwright]) await assert.rejects(readFile(toolFile(home, spec)), { code: 'ENOENT' });
  await manualInstall(installer, release(browser));
  await restarted.onManualInstall([browser.id]);
  assert.deepEqual(new Set((await readState(home)).dismissedIds), new Set([playwright.id, desktop.id]));
  await rm(dirname(toolFile(home, browser)), { recursive: true });
  await restarted.sync();
  assert.ok((await readState(home)).dismissedIds.includes(browser.id));
});

test('upgrades a clean custom copy while preserving a conflicting MCP, local skill edits and a pinned version', async t => {
  const pinned = { id: 'skills/pinned', type: 'skill', autoUpdate: false } as const;
  const packages = [...DEFAULT_MARKET_PACKAGES, pinned];
  const initial = packages.map(spec => release(spec));
  const latest = packages.map(spec => release(spec, '2.0.0', 'b'.repeat(40)));
  const { home, view, installer, sync } = await setup(t, [...initial, ...latest], { packages });
  const items = view.items;
  view.items = items.slice(0, initial.length);
  view.item_count = view.items.length;
  await manualInstall(installer, initial[0], 'custom-browser');
  await sync.sync();
  const mcpFile = toolFile(home, playwright);
  const mcp = { ...JSON.parse(await readFile(mcpFile, 'utf8')), args: ['custom'] };
  await writeJsonAtomic(mcpFile, mcp);
  const extraFile = join(dirname(toolFile(home, desktop)), 'notes.md');
  await writeFile(extraFile, 'Local notes');
  view.items = items.slice(initial.length);
  view.item_count = view.items.length;

  await sync.sync();
  const recorded = await receipts(home);
  assert.equal(recorded.skillInstances['custom-browser'].base.version, '2.0.0');
  assert.equal(await readFile(toolFile(home, browser, 'custom-browser'), 'utf8'), skillText('2.0.0'));
  await assert.rejects(readFile(toolFile(home, browser)), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(mcpFile, 'utf8')), mcp);
  assert.equal(recorded.mcpInstances[localSlug(playwright.id)].base.version, '1.0.0');
  assert.equal(await readFile(extraFile, 'utf8'), 'Local notes');
  assert.equal(await readFile(toolFile(home, desktop), 'utf8'), skillText('1.0.0'));
  assert.equal(await readFile(toolFile(home, pinned), 'utf8'), skillText('1.0.0'));
});

test('records a tombstone for a deleted historical copy on the first sync', async t => {
  const pkg = release(browser);
  const { home, installer, sync } = await setup(t, [pkg], { packages: [browser] });
  await manualInstall(installer, pkg);
  const file = toolFile(home, browser);
  await rm(dirname(file), { recursive: true });
  await assert.rejects(readFile(stateFile(home)), { code: 'ENOENT' });
  await sync.sync();
  assert.deepEqual((await readState(home)).dismissedIds, [browser.id]);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.equal((await receipts(home)).skillInstances[localSlug(browser.id)].base.commit, pkg.commit_sha);
});

test('retains valid tombstones when optional state data is invalid', async t => {
  const { home, sync } = await setup(t, [release(browser)], { packages: [browser] });
  await writeJsonAtomic(stateFile(home), {
    specVersion: '1', seededIds: [browser.id, 'invalid'], dismissedIds: [browser.id, browser.id, 1], lastRunAt: 'invalid',
  });
  await sync.sync();
  const state = await readState(home);
  assert.deepEqual(state.seededIds, [browser.id]);
  assert.deepEqual(state.dismissedIds, [browser.id]);
  assert.ok(Number.isFinite(Date.parse(state.lastRunAt ?? '')));
  await assert.rejects(readFile(toolFile(home, browser)), { code: 'ENOENT' });
});

test('warns and preserves corrupt state instead of installing or replacing it', async t => {
  const warn = t.mock.fn();
  const { home, sync } = await setup(t, [release(browser)], {
    packages: [browser], logger: { debug() {}, warn },
  });
  await mkdir(dirname(stateFile(home)), { recursive: true });
  for (const corrupt of ['{', JSON.stringify({ specVersion: '1', seededIds: [browser.id], dismissedIds: null })]) {
    await writeFile(stateFile(home), corrupt);
    await sync.sync();
    assert.equal(await readFile(stateFile(home), 'utf8'), corrupt);
    await assert.rejects(readFile(receiptPath(home)), { code: 'ENOENT' });
  }
  assert.ok(warn.mock.callCount() > 0);
  await assert.rejects(readFile(toolFile(home, browser)), { code: 'ENOENT' });
});

test('limits catalog retries, deduplicates in-flight calls and recovers on a coalesced refresh', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { home, catalog, view, sync } = await setup(t, [release(browser)], { packages: [browser] });
  let offline = true;
  let blocked: ReturnType<typeof gate> | undefined;
  const list = t.mock.method(catalog, 'list', async (_refresh?: boolean) => {
    if (offline) throw new Error('Offline');
    await blocked?.ready;
    return view;
  });
  const first = sync.sync();
  assert.equal(sync.sync(), first);
  await first;
  await assert.rejects(readFile(stateFile(home)), { code: 'ENOENT' });
  for (const [index, delay] of [30_000, 60_000, 120_000, 240_000, 480_000].entries()) {
    t.mock.timers.tick(delay - 1);
    assert.equal(list.mock.callCount(), index + 1);
    t.mock.timers.tick(1);
    assert.equal(list.mock.callCount(), index + 2);
    await sync.sync();
  }
  const exhausted = list.mock.callCount();
  assert.ok(list.mock.calls.slice(1).every(call => call.arguments[0] === false));
  t.mock.timers.tick(900_000);
  assert.equal(list.mock.callCount(), exhausted);
  offline = false;

  blocked = gate();
  const current = sync.sync();
  sync.onCatalogRefreshed();
  sync.onCatalogRefreshed();
  assert.equal(list.mock.callCount(), exhausted + 1);
  blocked.release();
  await current;
  await sync.sync();
  assert.deepEqual(list.mock.calls.slice(exhausted).map(call => call.arguments[0]), [true, false]);
  assert.equal(await readFile(toolFile(home, browser), 'utf8'), skillText('1.0.0'));
});

test('keeps deletion undecided when tooling fails and cancels the pending retry on dispose', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { home, catalog, host, sync } = await setup(t, [release(browser)], { packages: [browser] });
  await sync.sync();
  await rm(dirname(toolFile(home, browser)), { recursive: true });
  const callCapability = host.callCapability.bind(host);
  let offline = true;
  t.mock.method(host, 'callCapability', async (name: string, method: string, params?: Record<string, unknown>) => {
    if (offline && method === 'market.skills.export') throw unavailable('Tooling IPC unavailable');
    return callCapability(name, method, params);
  });
  await sync.sync();
  assert.deepEqual((await readState(home)).dismissedIds, []);
  offline = false;
  const list = t.mock.method(catalog, 'list');
  await sync.dispose();
  t.mock.timers.tick(30_000);
  await sync.sync();
  assert.equal(list.mock.callCount(), 0);
  assert.deepEqual((await readState(home)).dismissedIds, []);
});

test('retries a structured UNAVAILABLE preview after backoff', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { home, catalog, host, sync } = await setup(t, [release(browser)], { packages: [browser] });
  const callCapability = host.callCapability.bind(host);
  let exports = 0;
  t.mock.method(host, 'callCapability', async (name: string, method: string, params?: Record<string, unknown>) => {
    if (method === 'market.skills.export' && ++exports === 2) throw unavailable('Tooling offline');
    return callCapability(name, method, params);
  });
  const list = t.mock.method(catalog, 'list');
  await sync.sync();
  await assert.rejects(readFile(receiptPath(home)), { code: 'ENOENT' });
  t.mock.timers.tick(30_000);
  assert.equal(list.mock.callCount(), 2);
  await sync.sync();
  assert.equal(await readFile(toolFile(home, browser), 'utf8'), skillText('1.0.0'));
});

test('a preview requiring user selection or conflict resolution does not retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { home, catalog, installer, sync } = await setup(t, [release(browser)], { packages: [browser] });
  const list = t.mock.method(catalog, 'list');
  let codes: string[] = [];
  const preview = installer.preview.bind(installer);
  t.mock.method(installer, 'preview', async (request: MarketPreviewRequest) => ({
    ...await preview(request), ready: false,
    issues: codes.map(code => ({ code, message: 'Fixture preview issue', packageId: request.id, retryable: true })),
  }));
  for (codes of [['WORKSPACE_REQUIRED'], ['MARKET_CHOICE_REQUIRED', 'UNAVAILABLE']]) {
    const before = list.mock.callCount();
    await sync.sync();
    t.mock.timers.tick(30_000);
    assert.equal(list.mock.callCount(), before + 1);
  }
  await assert.rejects(readFile(receiptPath(home)), { code: 'ENOENT' });
});

test('disposal during preview returns before the preview and prevents subsequent writes', async t => {
  const { home, installer, sync } = await setup(t);
  const entered = gate(), resume = gate();
  const preview = installer.preview.bind(installer);
  t.mock.method(installer, 'preview', async (request: Parameters<MarketInstaller['preview']>[0]) => {
    entered.release();
    await resume.ready;
    return preview(request);
  });
  const install = t.mock.method(installer, 'install');
  const current = sync.sync();
  await entered.ready;
  await sync.dispose();
  resume.release();
  await current;
  assert.equal(install.mock.callCount(), 0);
  await assert.rejects(readFile(stateFile(home)), { code: 'ENOENT' });
  await assert.rejects(readFile(receiptPath(home)), { code: 'ENOENT' });
});

test('disposal returns while the catalog is still loading', async t => {
  const { home, catalog, installer, view, sync } = await setup(t, [release(browser)], { packages: [browser] });
  const resume = gate();
  t.mock.method(catalog, 'list', async () => { await resume.ready; return view; });
  const preview = t.mock.method(installer, 'preview');
  const current = sync.sync();
  await sync.dispose();
  resume.release();
  await current;
  assert.equal(preview.mock.callCount(), 0);
  await assert.rejects(readFile(stateFile(home)), { code: 'ENOENT' });
});

test('blocks withdrawn, critical and yanked releases while adopting an advisory release', async t => {
  const advisory = { id: 'skills/advisory', type: 'skill', autoUpdate: true } as const;
  const packages = [...DEFAULT_MARKET_PACKAGES, advisory];
  const { home, view, installer, sync } = await setup(t, packages.map(spec => release(spec)), { packages });
  view.rollbacks = [{ id: browser.id, from_version: '1.0.0', to_version: '0.9.0', reason: 'Withdrawn', revision: 1 }];
  const when = new Date().toISOString();
  const notice = { version: '1.0.0', plugin_id: 'community.fixture.tool', target: 'any', archive_sha256: 'a'.repeat(64),
    reason: 'Fixture notice', issued_at: when };
  view.revocations = { schema_version: '1', catalog_revision: 1, sha256: 'a'.repeat(64), generated_at: when, revoked_publishers: [],
    revoked_releases: [{ ...notice, id: playwright.id, severity: 'critical' }, { ...notice, id: desktop.id, severity: 'yank' },
      { ...notice, id: advisory.id, severity: 'advisory' }] };
  const preview = t.mock.method(installer, 'preview');
  await sync.sync();
  assert.deepEqual(preview.mock.calls.map(call => call.arguments[0].id), [advisory.id]);
  assert.deepEqual((await readState(home)).seededIds, [advisory.id]);
  assert.equal(await readFile(toolFile(home, advisory), 'utf8'), skillText('1.0.0'));
});

test('a real Git MarketCatalog verifies the signed revocation report and rejects a bad package digest', async t => {
  const home = await temporaryHome(t);
  const repo = join(home, 'repo');
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Market fixture', '-c', 'user.email=market@invalid.test',
    '-c', 'commit.gpgSign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  const snapshot = (message: string, parent?: string) => {
    git('add', '-A');
    const tree = git('write-tree');
    const head = git('commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message);
    git('update-ref', 'HEAD', head);
    return head;
  };
  const packages = [release(browser), release(desktop)];
  for (const pkg of packages) {
    await mkdir(join(repo, pkg.path), { recursive: true });
    for (const file of pkg.files) await writeFile(join(repo, pkg.path, file.path), file.bytes);
  }
  const head = snapshot('Seal the skill files');
  for (const pkg of packages) pkg.commit_sha = head;
  packages[1].content_sha256 = '0'.repeat(64);

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const authority = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const report = { schema_version: '1' as const, catalog_revision: 1, generated_at: new Date().toISOString(),
    revoked_releases: [], revoked_publishers: [] };
  const payload = Buffer.from(JSON.stringify(report));
  const signature = sign(null, payload, privateKey);
  await writeFile(join(repo, 'revocations.json'), payload);
  await writeFile(join(repo, 'revocations.json.sig'), signature);
  await writeFile(join(repo, 'taxonomy.json'), JSON.stringify(taxonomy));
  const view = catalogView(packages);
  await writeJsonAtomic(join(repo, 'manifest.json'), { ...view, head_sha: head, releases: packages.map(row => ({
    ...lockedPin(row), path: row.path, dependency_lock: row.dependency_lock, source: row.source,
  })), revocations: { ...report, sha256: hash(payload) } });
  const index = snapshot('Publish the signed catalog', head);

  const verify = t.mock.fn((document: Parameters<typeof verifyCommunityRevocations>[0]) => {
    const result = verifyCommunityRevocations(document, authority);
    assert.deepEqual(result.report, report);
    return Promise.resolve();
  });
  const catalog = new MarketCatalog(home, repo, verify);
  const host = toolingHost(home);
  const warnings: unknown[] = [];
  const sync = new MarketDefaultSync(home, catalog, new MarketInstaller(home, catalog, host), host, {
    packages: [browser, desktop],
    logger: { ...logger, warn: (_message, meta) => warnings.push(meta?.reason) },
  });
  t.after(() => sync.dispose());
  await sync.sync();
  assert.equal(verify.mock.calls[0].arguments[0].catalogHeadSha, index);
  assert.equal((await receipts(home)).skillInstances[localSlug(browser.id)].base.content_sha256, packages[0].content_sha256);
  assert.equal(await readFile(toolFile(home, browser), 'utf8'), skillText('1.0.0'));
  assert.match(String(warnings[0]), /摘要不匹配/);
  await assert.rejects(readFile(toolFile(home, desktop)), { code: 'ENOENT' });

  signature[0] ^= 1;
  await writeFile(join(repo, 'revocations.json.sig'), signature);
  snapshot('Damage the catalog signature', index);
  await assert.rejects(catalog.list(true), /Invalid Marketplace revocation signature/);
});

function setTestDefaults(t: TestContext, packages: readonly DefaultMarketPackageSpec[]) {
  const previous = process.env.HIKOO_MARKET_DEFAULT_PACKAGES;
  process.env.HIKOO_MARKET_DEFAULT_PACKAGES = JSON.stringify(packages);
  t.after(() => {
    if (previous === undefined) delete process.env.HIKOO_MARKET_DEFAULT_PACKAGES;
    else process.env.HIKOO_MARKET_DEFAULT_PACKAGES = previous;
  });
}

async function activate(t: TestContext, home: string, host: PluginHostBridge) {
  const instance = await marketPlugin.activate({ pluginId: marketPlugin.manifest.id, homeDir: home, dataDir: home,
    configDir: home, cacheDir: home, host, logger });
  t.after(() => instance.dispose?.());
  assert.ok(instance.methods);
  return { ...instance, methods: instance.methods };
}

async function rpcInstall(instance: Awaited<ReturnType<typeof activate>>, request: MarketPreviewRequest) {
  const preview = await instance.methods['market.preview']({ ...request }, caller) as MarketPreview;
  assert.equal(preview.ready, true, JSON.stringify(preview.issues));
  return await instance.methods['market.install']({ ...request, previewId: preview.previewId }, caller) as MarketInstallResult;
}

for (const mode of ['poll', 'manual', 'packed'] as const) {
  const name = mode === 'packed' ? 'startup sync reads a packed accepted ref without a refresh timestamp'
    : 'cold default sync defers catalog fetch to the ' + mode + ' refresh';
  test(name, { timeout: 8000 }, async t => {
    setTestDefaults(t, [browser]);
    const home = await temporaryHome(t), repo = join(home, 'catalog-source');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Market fixture', '-c', 'user.email=market@invalid.test',
      '-c', 'commit.gpgSign=false', ...args], { cwd: repo, stdio: 'pipe' });
    await mkdir(repo);
    git('init', '-q');
    await writeFile(join(repo, 'taxonomy.json'), JSON.stringify(taxonomy));
    await writeJsonAtomic(join(repo, 'manifest.json'), catalogView([]));
    git('add', '.');
    git('commit', '-qm', 'First accepted catalog');
    const source = process.env.HIKOO_MARKET_REPO;
    process.env.HIKOO_MARKET_REPO = repo;
    t.after(() => { if (source === undefined) delete process.env.HIKOO_MARKET_REPO; else process.env.HIKOO_MARKET_REPO = source; });

    if (mode === 'packed') {
      const initial = new MarketCatalog(home, repo);
      await initial.refreshRemote();
      await initial.dispose();
      git('-C', marketCatalogCacheDir(home), 'pack-refs', '--all');
      await rm(join(marketStateDir(home), 'catalog-refresh-state.json'));
      await assert.rejects(readFile(join(marketCatalogCacheDir(home), 'refs/hikoo/market/accepted')), { code: 'ENOENT' });
    }
    const fetched = gate();
    const catalog = MarketCatalog.prototype as unknown as { refresh(): Promise<unknown> };
    const originalRefresh = catalog.refresh;
    const fetch = t.mock.method(catalog, 'refresh', async function (this: typeof catalog) {
      try { return await originalRefresh.call(this); }
      finally { fetched.release(); }
    });
    const runs: Promise<void>[] = [];
    const sync = MarketDefaultSync.prototype.sync;
    t.mock.method(MarketDefaultSync.prototype, 'sync', function (this: MarketDefaultSync, options?: Parameters<typeof sync>[0]) {
      const run = sync.call(this, options);
      runs.push(run);
      return run;
    });
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const instance = await activate(t, home, toolingHost(home));
    t.mock.timers.tick(0);
    await runs[0];
    assert.equal(fetch.mock.callCount(), 0);
    if (mode === 'packed') {
      assert.equal((await readState(home)).lastRunAt, new Date().toISOString());
      return;
    }
    if (mode === 'manual') {
      await instance.methods['market.list']({ refresh: true }, caller);
    } else {
      t.mock.timers.tick(14_999);
      assert.equal(fetch.mock.callCount(), 0);
      t.mock.timers.tick(1);
    }
    await fetched.ready;
    await runs.at(-1);
    assert.equal(fetch.mock.callCount(), 1);
  });
}

test('the activated plugin starts asynchronously, syncs after refresh and clears a tombstone through market.install', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  setTestDefaults(t, [browser]);
  const pkg = release(browser);
  const { home, host, catalog } = await setup(t, [pkg]);
  const list = t.mock.method(MarketCatalog.prototype, 'list', catalog.list);
  t.mock.method(MarketCatalog.prototype, 'listLocal', function (this: MarketCatalog) { return this.list(false); });
  t.mock.method(MarketCatalog.prototype, 'resolve', catalog.resolve);
  const runs: Promise<void>[] = [];
  const sync = MarketDefaultSync.prototype.sync;
  t.mock.method(MarketDefaultSync.prototype, 'sync', function (this: MarketDefaultSync, options?: { refresh?: boolean }) {
    const run = sync.call(this, options);
    runs.push(run);
    return run;
  });
  const instance = await activate(t, home, host);
  assert.equal(list.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await runs[0];
  assert.equal(await readFile(toolFile(home, browser), 'utf8'), skillText('1.0.0'));
  await rm(dirname(toolFile(home, browser)), { recursive: true });

  await instance.methods['market.list']({ refresh: true }, caller);
  await runs[1];
  assert.deepEqual(list.mock.calls.map(call => call.arguments[0]), [false, true, false]);
  assert.deepEqual((await readState(home)).dismissedIds, [browser.id]);
  assert.equal((await rpcInstall(instance, pin(pkg))).ok, true);
  assert.deepEqual((await readState(home)).dismissedIds, []);
  assert.equal(await readFile(toolFile(home, browser), 'utf8'), skillText('1.0.0'));
});

test('plugin disposal drains an entered install and its seed before reactivation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  setTestDefaults(t, [browser]);
  const first = release(browser), second = release(desktop);
  const { home, host, catalog } = await setup(t, [first, second]);
  t.mock.method(MarketCatalog.prototype, 'list', catalog.list);
  t.mock.method(MarketCatalog.prototype, 'listLocal', function (this: MarketCatalog) { return this.list(false); });
  t.mock.method(MarketCatalog.prototype, 'resolve', catalog.resolve);
  const entered = gate(), resume = gate();
  const callCapability = host.callCapability.bind(host);
  t.mock.method(host, 'callCapability', async (name: string, method: string, params?: Record<string, unknown>) => {
    if (method === 'market.skills.apply' && params?.id === localSlug(browser.id)) {
      entered.release();
      await resume.ready;
    }
    return callCapability(name, method, params);
  });
  const old = await activate(t, home, host);
  t.mock.timers.tick(1);
  await entered.ready;
  let closed = false;
  const closing = Promise.resolve(old.dispose?.()).then(() => { closed = true; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(closed, false);
  } finally {
    resume.release();
    await closing;
  }
  assert.deepEqual((await readState(home)).seededIds, [browser.id]);

  const next = await activate(t, home, host);
  assert.equal((await rpcInstall(next, pin(second))).ok, true);
  const { skillInstances } = await receipts(home);
  for (const spec of [browser, desktop]) {
    assert.equal(skillInstances[localSlug(spec.id)].marketId, spec.id);
    assert.equal(await readFile(toolFile(home, spec), 'utf8'), skillText('1.0.0'));
  }
});

test('manual RPC preserves a reused tombstone and clears only the adopted step of a partial install', async t => {
  setTestDefaults(t, [browser, desktop]);
  const home = await temporaryHome(t);
  const host = toolingHost(home);
  host.listCapabilityProviders = () => [];
  const dep = release(browser), root = release(desktop);
  root.manifest.dependencies.skills = [dep.id];
  root.dependency_lock = [lockedPin(dep)];
  t.mock.method(MarketCatalog.prototype, 'resolve', fixtureCatalog(1, [dep], [dep, root]).resolve);
  const callCapability = host.callCapability.bind(host);
  t.mock.method(host, 'callCapability', async (name: string, method: string, params?: Record<string, unknown>) => {
    if (method === 'market.skills.apply' && params?.id === localSlug(desktop.id)) throw unavailable('Root write failed');
    return callCapability(name, method, params);
  });
  await writeJsonAtomic(stateFile(home), { specVersion: '1', seededIds: [browser.id, desktop.id],
    dismissedIds: [browser.id, desktop.id] });
  const local = toolFile(home, browser);
  await mkdir(dirname(local), { recursive: true });
  await writeFile(local, 'Personal skill');

  const instance = await activate(t, home, host);
  const reuse = await rpcInstall(instance, { ...pin(dep), options: { keepExisting: [dep.id] } });
  assert.equal(reuse.ok, true);
  assert.ok(reuse.skipped?.some(step => step.packageId === dep.id && step.action === 'reuse'));
  assert.deepEqual(new Set((await readState(home)).dismissedIds), new Set([dep.id, root.id]));
  assert.equal(await readFile(local, 'utf8'), 'Personal skill');

  await rm(dirname(local), { recursive: true });
  const proposed = await instance.methods['market.preview']({ ...pin(root) }, caller) as MarketPreview;
  assert.equal(proposed.ready, true);
  assert.deepEqual(proposed.reviews, []);
  const partial = await rpcInstall(instance, pin(root));
  assert.ok(!partial.ok);
  assert.equal(partial.failed?.packageId, root.id);
  assert.deepEqual(partial.succeeded?.map(step => step.packageId), [dep.id]);
  assert.deepEqual((await readState(home)).dismissedIds, [root.id]);
  assert.equal((await receipts(home)).skillInstances[localSlug(dep.id)].marketId, dep.id);
  assert.equal(await readFile(local, 'utf8'), skillText(dep.version));
});
