import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fromJsonRpcError, isVortexError, toJsonRpcError } from '@hikoo-core/ai-law-contracts';
import {
  checkSuccessor, fullCommit, hash, lockedPin, mcpReceipt, packageDigest, readIndex, skillReceipt, version,
  type CatalogRelease, type MarketInstallResult, type MarketPin, type VerifiedMarketPackage,
} from '@hikoo-plugins/system-shared';
import { compareVersion } from '@hikoo-plugins/system-shared/browser';
import { MarketCatalog } from './market-catalog.js';
import { marketPlugin } from './plugin.js';
import { fixtureRelease } from './testing/catalog.js';
import { temporaryHome } from './testing/home.js';

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const future = { label: 'Added by a newer publisher' };
const authorCommit = 'a'.repeat(40);
const taxonomy = { version: '1.0.0', officialCategories: [], allowedLicenses: ['MIT'], future };
const taxonomyBytes = json(taxonomy);
const catalogBase = { schema_version: '1.1', repo: 'hikoohq/market-of-ai', catalog_revision: 1, head_sha: authorCommit,
  taxonomy_sha: hash(taxonomyBytes).slice(0, 16), item_count: 0, items: [], releases: [], rollbacks: [] };

test('the browser entry compares prerelease identifiers numerically while the catalog keeps its version format', () => {
  assert.ok(compareVersion('1.1.0-rc.10', '1.1.0-rc.2') > 0);
  assert.ok(compareVersion('1.1.0', '1.1.0-rc.10') > 0);
  assert.equal(compareVersion('v1.1.0+desktop', '1.1.0'), 0);
  assert.equal(version.safeParse('1.1.0+desktop').success, false);
  assert.equal(version.safeParse('1.1.0-rc.02').success, false);
});

async function fixture(t: TestContext) {
  const dir = await temporaryHome(t), repo = join(dir, 'repo');
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Market test',
    '-c', 'user.email=market@invalid.test', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', repo);
  const commit = (message: string) => {
    git('-C', repo, 'add', '.');
    git('-C', repo, 'commit', '-qm', message);
    return git('-C', repo, 'rev-parse', 'HEAD');
  };
  async function writePackage(pkg: VerifiedMarketPackage) {
    for (const file of pkg.files) {
      const path = join(repo, pkg.id, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.bytes);
    }
  }

  const fork = (id: string) => ({ id, version: '1.0.0', commit: authorCommit, owner_github: 'example', future });
  const mcpDoc = { specVersion: '1', id: 'example-mcp', name: 'Example', type: 'http', url: 'https://example.com/mcp' };
  const mcpSource = { origin: 'remote', reference: mcpDoc.url, future };
  const mcpFork = fork('mcps/original-mcp');
  const mcpManifest = { id: 'mcps/example-mcp', type: 'mcp', name: 'Example MCP', market_group: 'gear',
    entrypoints: { mcp: 'mcp.json' }, upstream: mcpSource, forked_from: mcpFork };
  const mcp = fixtureRelease(authorCommit, mcpManifest, { 'mcp.json': JSON.stringify(mcpDoc) });
  const archived = fixtureRelease(authorCommit, { ...mcpManifest, version: '1.1.0' }, { 'mcp.json': JSON.stringify(mcpDoc) });
  await writePackage(archived);
  const archivedCommit = commit('Seal the version to be rolled back');

  const skillText = '---\nname: example-skill\ndescription: Review notes\n---\n';
  const skillFiles = [{ path: 'SKILL.md', mode: 0o644, bytes: Buffer.from(skillText) }];
  const skillSource = { repository: 'example/skills', path: 'notes', commit: authorCommit, future,
    subtree_sha256: packageDigest([{ ...skillFiles[0], mode: '100644' }], []) };
  const skillFork = fork('skills/original-skill');
  const skill = fixtureRelease(authorCommit, { id: 'skills/example-skill', type: 'skill', name: 'Example Skill', market_group: 'gear',
    dependencies: { mcps: [mcp.id] }, entrypoints: { skill: 'payload/SKILL.md' }, upstream: skillSource, forked_from: skillFork,
  }, { 'readme.md': '# Example Skill\n', 'payload/SKILL.md': skillText });
  await writePackage(mcp);
  await writePackage(skill);
  await writeFile(join(repo, 'taxonomy.json'), taxonomyBytes);
  const head = commit('Seal active packages and taxonomy');

  const seal = (pkg: VerifiedMarketPackage, commit_sha: string, dependency_lock: CatalogRelease['dependency_lock'] = []) => ({
    ...lockedPin(pkg), commit_sha, content_sha256: packageDigest(pkg.files, dependency_lock.map(lockedPin)),
    path: pkg.id, source: 'official' as const, dependency_lock, future,
  });
  const mcpRow = { ...seal(mcp, head), upstream: mcpSource, forked_from: mcpFork, communityMaterial: future };
  const skillRow = { ...seal(skill, head, [{ ...lockedPin(mcpRow), future }]), upstream: skillSource, forked_from: skillFork };
  const items = [{ ...mcp.manifest, ...mcpRow }, { ...skill.manifest, ...skillRow }];
  const index = { ...catalogBase, catalog_revision: 2, head_sha: head, item_count: items.length, items, future,
    releases: [mcpRow, skillRow, { ...seal(archived, archivedCommit), upstream: mcpSource, forked_from: mcpFork }],
    rollbacks: [{ id: mcp.id, from_version: archived.version, to_version: mcp.version, reason: 'Fixture rollback', revision: 2, future }],
  };
  const publish = async (raw: unknown) => {
    await writeFile(join(repo, 'manifest.json'), json(raw));
    commit('Publish a catalog snapshot');
  };
  const read = (raw: unknown = index) => readIndex(json(raw), taxonomyBytes);
  return { dir, repo, index, publish, read, skillRow, mcpRow, skillFiles, mcpDoc };
}

test('unknown fields survive catalog refresh, package verification and installation receipts', async t => {
  const { dir, repo, index, publish, read, skillRow, mcpRow, skillFiles, mcpDoc } = await fixture(t);
  const first = read();
  assert.deepEqual(first, { ...index, taxonomy });
  checkSuccessor(first, read());
  await publish(index);
  const catalog = new MarketCatalog(join(dir, 'client'), repo);
  assert.deepEqual(await catalog.list(), first);

  const next = { ...index, catalog_revision: index.catalog_revision + 1, future: { label: 'New revision' } };
  await publish(next);
  assert.deepEqual(await catalog.list(true), read(next));
  const resolved = await catalog.resolve({ id: skillRow.id, version: skillRow.version, commit: skillRow.commit_sha });
  assert.deepEqual(resolved.packages.map(pkg => pkg.id), [mcpRow.id, skillRow.id]);
  const [mcp, skill] = resolved.packages;
  assert.equal(mcp.communityMaterial, undefined);
  assert.deepEqual(skill.manifest.forked_from, skillRow.forked_from);
  assert.deepEqual(mcp.manifest.forked_from, mcpRow.forked_from);
  assert.deepEqual(skill.dependency_lock, skillRow.dependency_lock);
  const receipt = skillReceipt(skill, 'example-skill', { kind: 'directory', files: skillFiles, directories: [] });
  assert.deepEqual(receipt.base.upstream, skillRow.upstream);
  assert.deepEqual(receipt.forkedFrom, skillRow.forked_from);
  assert.deepEqual(mcpReceipt(mcp, 'example-mcp', mcpDoc).base.upstream, mcpRow.upstream);

  const [row, ...rest] = index.releases;
  const { future: _omitted, ...withoutFuture } = row;
  for (const changed of [{ ...row, future: { label: 'Rewritten' } }, withoutFuture]) {
    assert.throws(() => checkSuccessor(first, read({ ...next, releases: [changed, ...rest] })), /封存发行被移除或改写/);
  }
  const rollbacks = index.rollbacks.map(event => ({ ...event, future: { label: 'Rewritten' } }));
  assert.throws(() => checkSuccessor(first, read({ ...next, rollbacks })), /回退声明被移除或改写/);
});

test('the checked-in catalog supports a later revision that adds release metadata', async t => {
  const catalogRoot = new URL('../../../../', import.meta.url);
  const [indexBytes, workingTaxonomy] = await Promise.all(['manifest.json', 'taxonomy.json']
    .map(file => readFile(new URL(file, catalogRoot))));
  const source = JSON.parse(indexBytes.toString('utf8'));
  let baselineTaxonomy = workingTaxonomy;
  if (hash(workingTaxonomy).slice(0, 16) !== source.taxonomy_sha) {
    const cwd = fileURLToPath(catalogRoot);
    const head = fullCommit.parse(source.head_sha);
    try {
      baselineTaxonomy = execFileSync('git', ['show', `${head}:taxonomy.json`], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd, encoding: 'utf8' }).trim() === 'true';
      if (!shallow) throw error;
      const commit = spawnSync('git', ['cat-file', '-e', `${head}^{commit}`], { cwd, stdio: 'ignore' });
      if (commit.status === null || commit.status === 0) throw error;
      t.skip('The shallow checkout does not include the catalog baseline commit');
      return;
    }
  }
  const live = readIndex(indexBytes, baselineTaxonomy);
  assert.equal(typeof live.mirror_base_url, 'string');
  assert.equal(live.mirror_base_url, source.mirror_base_url);
  assert.equal(typeof live.generated_at, 'string');
  assert.equal(live.generated_at, source.generated_at);
  const scenario = live.releases.find(row => row.scenario_spec !== undefined);
  assert.ok(scenario);
  assert.deepEqual(scenario.scenario_spec, source.releases.find((row: CatalogRelease) => row.id === scenario.id && row.version === scenario.version).scenario_spec);
  checkSuccessor(live, readIndex(indexBytes, baselineTaxonomy));

  const added = { id: 'skills/forward-compat-fixture', path: 'skills/forward-compat-fixture', version: '1.0.0',
    commit_sha: live.head_sha, content_sha256: hash('example'), dependency_lock: [], future };
  const next = readIndex(json({ ...source, catalog_revision: live.catalog_revision + 1, releases: [...source.releases, added] }), baselineTaxonomy);
  checkSuccessor(live, next);
  assert.deepEqual(next.releases.at(-1)?.future, future);
});

test('transitive pins accept forward fields on a new lock and still check the sealed digest', () => {
  const skill = (name: string, dependsOn?: string, dependency_lock: CatalogRelease['dependency_lock'] = []) => {
    const id = 'skills/' + name;
    const release = { id, path: id, version: '1.0.0', commit_sha: authorCommit, content_sha256: hash(id), source: 'official', dependency_lock };
    const item = { ...release, type: 'skill', market_group: 'gear', name, summary: '', owner_github: 'official',
      entrypoints: { skill: 'SKILL.md' }, dependencies: dependsOn ? { skills: [dependsOn] } : {} };
    return { release, item };
  };
  const c = skill('fixture-c');
  const b = skill('fixture-b', c.release.id, [lockedPin(c.release)]);
  const previous = { ...catalogBase, items: [b.item, c.item], releases: [b.release, c.release] };
  const prior = readIndex(json({ ...previous, item_count: previous.items.length }), taxonomyBytes);
  const next = (digest: string) => {
    const a = skill('fixture-a', b.release.id, [lockedPin(b.release), { ...lockedPin(c.release), content_sha256: digest, future }]);
    const items = [...previous.items, a.item];
    return readIndex(json({ ...previous, catalog_revision: 2, items, item_count: items.length, releases: [...previous.releases, a.release] }), taxonomyBytes);
  };
  const changed = next(c.release.content_sha256);
  checkSuccessor(prior, changed);
  assert.deepEqual(changed.releases.at(-1)?.dependency_lock.find(pin => pin.id === c.release.id)?.future, future);
  assert.throws(() => next(hash('A different package digest')), /dependency_lock 与封存发行不符/);
});

const errors = {
  incompatible: { code: 'MARKET_CATALOG_INCOMPATIBLE', category: 'FAILED_PRECONDITION', ref: 'MK-2480', guide: /升级 Hikoo 客户端/, retryable: false },
  invalid: { code: 'MARKET_CATALOG_INVALID', category: 'FAILED_PRECONDITION', ref: 'MK-2490', guide: /刷新或升级 Hikoo 客户端/, retryable: false },
  fetch: { code: 'MARKET_CATALOG_FETCH_FAILED', category: 'UNAVAILABLE', ref: 'MK-2470', guide: /检查网络连接或目录源/, retryable: true },
  pin: { code: 'PIN_MISMATCH', category: 'FAILED_PRECONDITION', ref: 'MK-2038', guide: undefined, retryable: false },
};
type CatalogError = typeof errors[keyof typeof errors];

function assertPublicMessage(message: string, expected: CatalogError, reason: RegExp, localPath?: string) {
  assert.match(message, reason);
  assert.match(message, /。$/);
  if (expected.guide) assert.match(message, expected.guide);
  if (expected.code === 'PIN_MISMATCH') assert.doesNotMatch(message, /升级/);
  if (localPath) assert.ok(!message.includes(localPath), message);
  assert.doesNotMatch(message, /\b(?:Command failed|git (?:fetch|cat-file|ls-tree|rev-parse))\b/);
}

function catalogError(expected: CatalogError, reason: RegExp, localPath?: string) {
  return (cause: unknown) => {
    assert.ok(isVortexError(cause));
    const wire = toJsonRpcError(cause);
    assert.ok(wire.data && typeof wire.data === 'object');
    assert.equal(wire.data.ref, expected.ref);
    const roundTrip = fromJsonRpcError(JSON.parse(JSON.stringify(wire)));
    for (const error of [cause, roundTrip]) {
      assert.equal(error.code, expected.category);
      assert.equal(error.details?.code, expected.code);
      assert.equal(error.details?.userFacing, true);
      assert.equal(error.cause, undefined);
      assertPublicMessage(error.message, expected, reason, localPath);
    }
    return true;
  };
}

test('readIndex exposes public errors for malformed inputs and conflicting active metadata', () => {
  const id = 'mcps/fixture-source';
  const upstream = { origin: 'remote', reference: 'https://example.com/mcp', future };
  const release = { id, path: id, version: '1.0.0', commit_sha: authorCommit, content_sha256: hash(id), source: 'official', dependency_lock: [], upstream };
  const item = { ...release, type: 'mcp', market_group: 'gear', name: 'Fixture MCP', summary: '', owner_github: 'official', entrypoints: { mcp: 'mcp.json' } };
  const index = { ...catalogBase, item_count: 1, items: [item], releases: [release] };
  const invalidOrigin = { ...release, upstream: { ...upstream, origin: 'unsupported' } };
  const mismatched = { ...item, upstream: { ...upstream, future: { label: 'Changed only in the active item' } } };
  for (const [bytes, expected, reason] of [
    [json({ ...index, releases: [invalidOrigin] }), errors.incompatible, /upstream/],
    [Buffer.from('{'), errors.incompatible, /格式无法解析/],
    [Buffer.from([0x22, 0xff, 0x22]), errors.incompatible, /格式无法解析/],
    [json({ ...index, items: [mismatched] }), errors.invalid, /活动条目与封存发行不符/],
  ] as const) {
    assert.throws(() => readIndex(bytes, taxonomyBytes), catalogError(expected, reason));
  }
});

test('catalog RPCs expose diagnostic codes and preserve the accepted revision on a failed refresh', async t => {
  const { dir, repo, index, mcpRow, publish } = await fixture(t);
  const previousSource = process.env.HIKOO_MARKET_REPO;
  process.env.HIKOO_MARKET_REPO = repo;
  t.after(() => {
    if (previousSource === undefined) delete process.env.HIKOO_MARKET_REPO;
    else process.env.HIKOO_MARKET_REPO = previousSource;
  });
  const home = join(dir, 'client');
  const instance = await marketPlugin.activate({ pluginId: marketPlugin.manifest.id,
    homeDir: home, dataDir: home, configDir: home, cacheDir: home,
    host: {
      listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
      async callCapability() { assert.fail('Unexpected host call'); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  t.after(() => instance.dispose?.());
  const methods = instance.methods;
  assert.ok(methods);
  const install = methods['market.install'];
  const caller = { callerKind: 'host', callerId: 'host' } as const;
  const refresh = async () => methods['market.list']({ refresh: true }, caller);
  const preview = async (pin: MarketPin) => methods['market.preview']({ ...pin }, caller);
  const uncached = { id: mcpRow.id, version: '3.0.0', commit: mcpRow.commit_sha };
  async function assertInstallIssue(pin: MarketPin, expected: CatalogError, reason: RegExp) {
    const result = await install({ ...pin, previewId: '0'.repeat(64) }, caller) as MarketInstallResult;
    assert.ok(!result.ok);
    assert.equal(result.error.code, expected.code);
    assert.equal(result.error.retryable, expected.retryable);
    assertPublicMessage(result.error.message, expected, reason, dir);
  }

  await publish({ ...index, schema_version: '2.0' });
  await assert.rejects(refresh, catalogError(errors.incompatible, /schema_version/, dir));
  await assertInstallIssue(uncached, errors.incompatible, /schema_version/);

  await publish(index);
  await refresh();
  const wrongPin = { id: mcpRow.id, version: mcpRow.version, commit: 'b'.repeat(40) };
  await assert.rejects(() => preview(wrongPin), catalogError(errors.pin, /commit/, dir));
  await assertInstallIssue(wrongPin, errors.pin, /commit/);

  await publish({ ...index, future: { label: 'Changed without a new revision' } });
  const changedRevision = /同一 Market 目录修订的内容发生变化/;
  await assert.rejects(refresh, catalogError(errors.invalid, changedRevision, dir));
  await assertInstallIssue(uncached, errors.invalid, changedRevision);
  const stillAccepted = await methods['market.list']({}, caller) as { future: unknown };
  assert.deepEqual(stillAccepted.future, future);

  const next = { ...index, catalog_revision: index.catalog_revision + 1 };
  const taxonomyFile = join(repo, 'taxonomy.json');
  await unlink(taxonomyFile);
  await publish(next);
  const missingTaxonomy = /缺少必需的 taxonomy\.json/;
  await assert.rejects(refresh, catalogError(errors.invalid, missingTaxonomy, dir));
  await assertInstallIssue(uncached, errors.invalid, missingTaxonomy);

  await writeFile(taxonomyFile, taxonomyBytes);
  const missing = { ...mcpRow, version: '2.0.0', commit_sha: 'c'.repeat(40) };
  const [active, ...otherItems] = index.items;
  await publish({ ...next, items: [{ ...active, ...missing }, ...otherItems], releases: [...index.releases, missing] });
  const missingPin = { id: missing.id, version: missing.version, commit: missing.commit_sha };
  const missingObject = /封存包对象缺失或不可读/;
  await assert.rejects(() => preview(missingPin), catalogError(errors.invalid, missingObject, dir));
  await assertInstallIssue(missingPin, errors.invalid, missingObject);

  await rename(repo, join(dir, 'unavailable-repo'));
  await assert.rejects(refresh, catalogError(errors.fetch, /市场目录拉取失败/, dir));
  await assertInstallIssue(uncached, errors.fetch, /市场目录拉取失败/);
});
