import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { marketPackageCacheDir } from '@hikoo-core/ai-scroll-spec';
import { temporaryHome } from './testing/home.js';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MarketCatalog } from './market-catalog.js';
import { hash, lockedPin, packageDigest } from '@hikoo-plugins/system-shared';
import { fixtureRelease } from './testing/catalog.js';

function git(dir: string, ...args: string[]) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Market test', '-c', 'user.email=market@invalid.test',
    '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function commit(dir: string, message: string) {
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}
async function traceGit(t: TestContext, dir: string) {
  const file = join(dir, 'git.trace');
  const previous = process.env.GIT_TRACE;
  process.env.GIT_TRACE = file;
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previous;
  });
  await writeFile(file, '');
  return async () => {
    const trace = await readFile(file, 'utf8');
    await writeFile(file, '');
    return [...trace.matchAll(/built-in: git (cat-file|fetch|ls-tree)(?=\s|$)/g)].map(match => match[1]);
  };
}
type TestPin = { id: string; version: string; commit_sha: string; content_sha256: string };

test('remote catalog Git fetch uses the host proxy over inherited proxy settings', async t => {
  const dir = await temporaryHome(t);
  const original = { https_proxy: process.env.https_proxy, no_proxy: process.env.no_proxy,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  async function proxy() {
    const requests: string[] = [];
    const server = createServer();
    server.on('connect', (request, socket) => {
      requests.push(request.url ?? '');
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    return { requests, url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port };
  }
  const [ambient, host] = await Promise.all([proxy(), proxy()]);
  process.env.https_proxy = ambient.url;
  process.env.no_proxy = 'localhost';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = join(dir, 'gitconfig');
  const source = 'https://github.com/hikoohq/market-of-ai.git';
  const market = new MarketCatalog(dir, source, undefined,
    async () => ({ url: host.url, mode: 'proxy', nodeId: null }));
  const networkError = { code: 'UNAVAILABLE', details: { code: 'MARKET_CATALOG_FETCH_FAILED', userFacing: true } };
  await assert.rejects(market.list(true), networkError);
  assert.deepEqual(host.requests, ['github.com:443']);
  assert.deepEqual(ambient.requests, []);
  await assert.rejects(new MarketCatalog(join(dir, 'fallback'), source).list(true), networkError);
  assert.deepEqual(ambient.requests, ['github.com:443']);
  assert.equal(process.env.https_proxy, ambient.url);
  let mirror: string | undefined = 'https://mirror.example/market-of-ai';
  const options = { logger: console, mirrorUrl: async () => mirror };
  const configured = new MarketCatalog(dir, source, undefined,
    async () => ({ url: host.url, mode: 'proxy', nodeId: null }), options);
  await assert.rejects(configured.refreshRemote(), networkError);
  mirror = undefined;
  await assert.rejects(configured.refreshRemote(), networkError);
  assert.deepEqual(host.requests, ['github.com:443', 'mirror.example:443', 'github.com:443']);
});

test('catalog startup gives a Chinese installation hint when Git is missing', async t => {
  const dir = await temporaryHome(t);
  const previous = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; });
  await assert.rejects(new MarketCatalog(dir, dir).list(true), {
    code: 'FAILED_PRECONDITION', message: /请.*安装 Git/, details: { code: 'GIT_NOT_INSTALLED', userFacing: true },
  });
});

test('the local Git source preserves provenance and repairs a tampered package cache', async t => {
  const dir = await temporaryHome(t), repo = join(dir, 'repo');
  git(dir, 'init', '-q', repo);
  const previous = process.env.HIKOO_MARKET_REPO;
  process.env.HIKOO_MARKET_REPO = repo;
  t.after(() => {
    if (previous === undefined) delete process.env.HIKOO_MARKET_REPO;
    else process.env.HIKOO_MARKET_REPO = previous;
  });
  const taxonomyFile = join(repo, 'taxonomy.json');
  await writeJsonAtomic(taxonomyFile, { version: '1.0.0', officialCategories: [], allowedLicenses: ['Apache-2.0'] });
  const skillText = '---\nname: demo-notes\ndescription: Review notes\n---\n';
  const upstream = { repository: 'example/skills', path: 'notes', commit: 'b'.repeat(40), author: '  Notes Team  ',
    subtree_sha256: packageDigest([{ path: 'SKILL.md', mode: '100644', bytes: Buffer.from(skillText) }], []) };
  const legacy = { repo: 'hikoohq/market-of-ai', maintainer: 'hikoohq', commit_sha: 'c'.repeat(40) };
  const skill = fixtureRelease(upstream.commit, { id: 'skills/demo-notes', name: 'Notes', type: 'skill', market_group: 'gear', upstream,
    entrypoints: { skill: 'payload/SKILL.md', readme: 'readme.md' } }, { 'payload/SKILL.md': skillText, 'readme.md': '# Notes\n' });
  const preset = fixtureRelease(legacy.commit_sha, { id: 'provider-presets/demo-provider', name: 'Demo Provider', type: 'provider_preset',
    market_group: 'infra', upstream: legacy, entrypoints: { preset: 'provider.json' } }, { 'provider.json': '{}' });
  const packages = [skill, preset];
  for (const pkg of packages) {
    for (const file of pkg.files) {
      const path = join(repo, pkg.id, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.bytes);
    }
  }
  const head = commit(repo, 'Seal Skill and provider packages');
  const sealed = (pkg: typeof skill) => ({ ...lockedPin(pkg), commit_sha: head, dependency_lock: [], path: pkg.id, source: 'official' });
  const releases = [{ ...sealed(skill), upstream }, sealed(preset)];
  const items = packages.map((pkg, index) => ({ ...releases[index], ...pkg.manifest }));
  const index = { schema_version: '1.1', repo: 'hikoohq/market-of-ai', catalog_revision: 1, head_sha: head,
    taxonomy_sha: hash(await readFile(taxonomyFile)).slice(0, 16), item_count: items.length, releases, rollbacks: [], items };
  const indexFile = join(repo, 'manifest.json');
  await writeJsonAtomic(indexFile, index);
  commit(repo, 'Publish the catalog');

  const home = join(dir, 'home');
  const catalog = new MarketCatalog(home);
  const listed = (await catalog.list()).items;
  assert.deepEqual(listed.find(row => row.id === skill.id)?.upstream, upstream);
  assert.deepEqual(listed.find(row => row.id === preset.id)?.upstream, legacy);
  const resolved = await catalog.resolve({ id: skill.id, version: skill.version, commit: head });
  assert.deepEqual(resolved.packages[0]?.upstream, upstream);

  const commands = await traceGit(t, dir);
  const pin = { id: preset.id, version: preset.version, commit: head };
  const results = await Promise.all(Array.from({ length: 4 }, () => catalog.resolve(pin)));
  const pkg = results[0].packages[0];
  assert.ok(results.every(result => result.packages[0].content_sha256 === preset.content_sha256));
  const cold = await commands();
  assert.equal(cold.filter(command => command === 'ls-tree').length, 1);
  assert.ok(!cold.includes('fetch'), cold.join(', '));
  assert.deepEqual((await catalog.acceptedPackage(pin.id))?.pkg, pkg);
  assert.deepEqual(await commands(), []);

  const reopen = async () => {
    const reader = new MarketCatalog(home, repo);
    await reader.acceptedIndex();
    assert.ok(!(await commands()).includes('fetch'));
    return reader;
  };
  const diskReader = await reopen();
  assert.deepEqual((await diskReader.resolve(pin)).packages[0], pkg);
  assert.deepEqual(await commands(), []);

  const file = join(marketPackageCacheDir(home), preset.content_sha256 + '.hpk');
  const sealedFrame = await readFile(file);
  const altered = Buffer.from(sealedFrame);
  altered[altered.length - 1] ^= 1;
  await writeFile(file, altered);
  const repairingReader = await reopen();
  assert.deepEqual((await repairingReader.resolve(pin)).packages[0], pkg);
  const repair = await commands();
  assert.ok(repair.includes('ls-tree') && !repair.includes('fetch'));
  assert.deepEqual(await readFile(file), sealedFrame);

  await writeJsonAtomic(indexFile, { ...index, repo: 'example/different-market' });
  commit(repo, 'Read a different catalog identity');
  await assert.rejects(catalog.list(true), /受信任的官方市场仓库/);
});

test('cards use their sealed payload and a secretary keeps the identity name at its locked version', async t => {
  const dir = await temporaryHome(t), repo = join(dir, 'repo');
  git(dir, 'init', '-q', repo);
  const jsonFile = (name: string, data: unknown) => writeJsonAtomic(join(repo, name), data);
  const taxonomy = { version: '1.0.0', officialCategories: [], allowedLicenses: ['MIT'] };
  await jsonFile('taxonomy.json', taxonomy);
  const identityId = 'identity-templates/fixture-editor', secretaryId = 'secretary-templates/fixture-coordinator';
  const root = { name: 'Fixture', summary: '把变更交给它安排复验。', market_group: 'people', owner_github: 'official', source: 'official' };
  const identity = { ...root, id: identityId, version: '1.0.0', type: 'identity_template', dependencies: {},
    entrypoints: { identity: 'identity.json' }, compat: { target_id: 'codex-cli' } };
  const secretary = { ...root, id: secretaryId, version: '1.0.0', type: 'secretary_template',
    dependencies: { identity_templates: [identityId] }, entrypoints: { secretary: 'secretary.json' } };
  await jsonFile(identityId + '/manifest.json', identity);
  await jsonFile(identityId + '/identity.json', { name: '旧版审校员', harness: 'codex-cli', model: 'sealed-model',
    reasoningEffort: 'high', systemPrompt: 'Review changes' });
  await jsonFile(secretaryId + '/manifest.json', secretary);
  await jsonFile(secretaryId + '/secretary.json', { name: '事务总管', identity: 'fixture-editor',
    soul: '## **事务总管**\n\n先问清目标，再核对事实。\n\n- 先确认范围',
    memory: '- 先确认范围\n- 保留复核记录',
  });
  const first = commit(repo, 'Seal the old identity and its secretary');
  async function seal(item: typeof identity | typeof secretary, entry: string, commit_sha: string, dependency_lock: TestPin[]) {
    const files = await Promise.all(['manifest.json', entry].map(async path => ({
      path, mode: '100644', bytes: await readFile(join(repo, item.id, path)),
    })));
    return { id: item.id, version: item.version, commit_sha, content_sha256: packageDigest(files, dependency_lock),
      path: item.id, dependency_lock };
  }
  const base = await seal(identity, 'identity.json', first, []);
  const locked = await seal(secretary, 'secretary.json', first, [lockedPin(base)]);
  const current = { ...identity, version: '1.0.1' };
  await jsonFile(identityId + '/manifest.json', current);
  await jsonFile(identityId + '/identity.json', { name: '当前身份', harness: 'codex-cli', model: 'new-model', tools: [] });
  const head = commit(repo, 'Publish the renamed identity');
  const latest = await seal(current, 'identity.json', head, []);
  const assessments = ['scenario', 'judge'].map(type => {
    const id = type + 's/fixture-eval';
    return { ...root, ...base, id, path: id, type, entrypoints: { [type]: 'payload.txt' } };
  });
  const index = { schema_version: '1.1', repo: 'hikoohq/market-of-ai', catalog_revision: 2,
    head_sha: head, taxonomy_sha: hash(await readFile(join(repo, 'taxonomy.json'))).slice(0, 16), item_count: 4,
    releases: [base, latest, locked, ...assessments], rollbacks: [],
    items: [...assessments, { ...latest, ...current }, { ...locked, ...secretary,
      card_profile: { identity_name: '忽略索引上的派生资料', soul_summary: '索引声明的摘要' } }] };
  const home = join(dir, 'home');
  const catalog = new MarketCatalog(home, repo);
  const oldItems = [...assessments, { ...base, ...identity }, { ...locked, ...secretary }];
  await jsonFile('manifest.json', { ...index, catalog_revision: 1, head_sha: first,
    releases: [base, locked, ...assessments], items: oldItems });
  commit(repo, 'Write the initial catalog');
  assert.equal((await catalog.acceptedIndex()).catalog_revision, 1);

  await jsonFile('manifest.json', index);
  commit(repo, 'Write the catalog');
  const commands = await traceGit(t, dir);
  const latestPin = { id: identityId, version: current.version, commit: head };
  assert.equal((await catalog.resolve(latestPin)).catalog_revision, 2);
  assert.equal((await commands()).filter(command => command === 'fetch').length, 1);
  const view = await catalog.list();
  const pin = { id: secretaryId, version: secretary.version, commit: first };
  assert.deepEqual(view.items.map(row => row.id), [identityId, secretaryId]);
  for (const { id } of assessments) await assert.rejects(catalog.resolve({ ...pin, id }), /Market 完整资源 ID/);
  const resolved = await catalog.resolve(pin);
  assert.deepEqual(resolved.packages.map(pkg => pkg.content_sha256), [base.content_sha256, locked.content_sha256]);
  await assert.rejects(catalog.resolve({ ...pin, commit: head }), /commit/);
  assert.deepEqual(view.items.find(row => row.id === secretaryId)?.card_profile, {
    kind: 'secretary_template', identity_id: identityId, identity_name: '旧版审校员', has_soul: true, has_memory_template: true,
    soul_title: '事务总管', soul_summary: '先问清目标，再核对事实。', guidelines: ['先确认范围', '保留复核记录'],
  });
  const card = view.items.find(row => row.id === identityId)?.card_profile;
  assert.equal(card?.kind, 'identity_template');
  assert.equal(card.model, 'new-model');

  await jsonFile('manifest.json', { ...index, catalog_revision: 3, items: oldItems,
    rollbacks: [{ id: identityId, from_version: current.version, to_version: identity.version, revision: 3, reason: '退回稳定版' }] });
  commit(repo, 'Withdraw the new version');
  await new MarketCatalog(home, repo).acceptedIndex(true);
  await commands();
  await assert.rejects(catalog.resolve(latestPin), /已撤回/);
  assert.equal((await catalog.identityBase({ ...latestPin, content_sha256: latest.content_sha256 })).version, current.version);
  assert.ok(!(await commands()).includes('fetch'));
});

test('market catalog projects template avatars and only secretary templates inherit identity avatars', async t => {
  const dir = await temporaryHome(t), repo = join(dir, 'repo');
  git(dir, 'init', '-q', repo);
  const jsonFile = (name: string, data: unknown) => writeJsonAtomic(join(repo, name), data);
  const avatarDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const ownAvatarUri = 'https://example.com/custom-secretary.png';
  await jsonFile('taxonomy.json', { version: '1.0.0', officialCategories: [], allowedLicenses: ['MIT'] });
  const identityId = 'identity-templates/neko';
  const inheritedSecId = 'secretary-templates/neko-secretary';
  const customSecId = 'secretary-templates/custom-secretary';
  const cover = `https://market.example.test/api/market/avatars/${'a'.repeat(64)}.webp`;
  const root = { summary: '猫猫配置', market_group: 'people', owner_github: 'official', source: 'official' };
  const identityManifest = { ...root, id: identityId, type: 'identity_template', name: '猫猫', version: '1.0.0',
    dependencies: {}, entrypoints: { identity: 'identity.json' }, compat: { target_id: 'codex-cli' } };
  const inheritedManifest = { ...root, id: inheritedSecId, type: 'secretary_template', name: '秘书（猫猫）', version: '1.0.0',
    dependencies: { identity_templates: [identityId] }, entrypoints: { secretary: 'secretary.json' } };
  const customManifest = { ...root, id: customSecId, type: 'secretary_template', name: '定制秘书', version: '1.0.0',
    dependencies: { identity_templates: [identityId] }, entrypoints: { secretary: 'secretary.json' } };
  const groupManifests = ['group-templates/with-cover', 'group-templates/without-cover'].map(id => ({
    ...root, id, type: 'group_template', name: '项目组', version: '1.0.0',
    dependencies: { identity_templates: [identityId] }, entrypoints: { group: 'group.json' },
  }));
  await jsonFile(identityId + '/manifest.json', identityManifest);
  await jsonFile(identityId + '/identity.json', { name: '猫猫', harness: 'codex-cli', model: 'locked-model', avatar: avatarDataUri, tools: [] });
  await jsonFile(inheritedSecId + '/manifest.json', inheritedManifest);
  await jsonFile(inheritedSecId + '/secretary.json', { name: '秘书{identity}', identity: 'neko', soul: '严谨', memory: '' });
  await jsonFile(customSecId + '/manifest.json', customManifest);
  await jsonFile(customSecId + '/secretary.json', { name: '定制秘书', identity: 'neko', avatar: ownAvatarUri, soul: '严谨', memory: '' });
  for (const group of groupManifests) {
    await jsonFile(group.id + '/manifest.json', group);
    const covered = group.id.endsWith('/with-cover');
    const members = [{ id: 'lead', name: 'Lead', identity: 'neko' }, ...(covered
      ? [' Hint-A ', 'hint-b', 'hint-a', 'LOCKED-MODEL', 'hint-c', 'hint-d'].map((model, index) =>
        ({ id: 'seat-' + index, name: 'Seat', identity: identityId, identityHint: { model } })) : [])];
    await jsonFile(group.id + '/group.json', { name: group.name, leadMemberId: 'lead', members, ...(covered ? { avatar: cover } : {}) });
  }
  const first = commit(repo, 'Add avatar fixtures');
  const seal = async (item: { id: string; version: string }, entry: string, commit_sha: string, dependency_lock: TestPin[]) => {
    const files = await Promise.all(['manifest.json', entry].map(async path => ({
      path, mode: '100644', bytes: await readFile(join(repo, item.id, path)),
    })));
    return { id: item.id, version: item.version, commit_sha, content_sha256: packageDigest(files, dependency_lock),
      path: item.id, dependency_lock };
  };
  const idRel = await seal(identityManifest, 'identity.json', first, []);
  const inhRel = await seal(inheritedManifest, 'secretary.json', first, [lockedPin(idRel)]);
  const cusRel = await seal(customManifest, 'secretary.json', first, [lockedPin(idRel)]);
  const groupReleases = await Promise.all(groupManifests.map(group => seal(group, 'group.json', first, [lockedPin(idRel)])));
  const items = [{ ...idRel, ...identityManifest }, { ...inhRel, ...inheritedManifest }, { ...cusRel, ...customManifest },
    ...groupReleases.map((release, index) => ({ ...release, ...groupManifests[index] }))];
  await jsonFile('manifest.json', {
    schema_version: '1.1', repo: 'hikoohq/market-of-ai', catalog_revision: 1, head_sha: first,
    taxonomy_sha: hash(await readFile(join(repo, 'taxonomy.json'))).slice(0, 16), item_count: items.length,
    releases: [idRel, inhRel, cusRel, ...groupReleases], rollbacks: [], items,
  });
  commit(repo, 'Write catalog');
  await jsonFile(identityId + '/identity.json', { name: 'Edited', harness: 'codex-cli', model: 'unsealed-model', tools: [] });
  const catalog = new MarketCatalog(join(dir, 'home'), repo);
  await catalog.acceptedIndex();
  const trace = await traceGit(t, dir);
  const view = await catalog.list();
  const fullCold = (await trace()).filter(command => command === 'ls-tree').length;
  const idProfile = view.items.find(row => row.id === identityId)?.card_profile;
  assert.equal(idProfile?.kind, 'identity_template');
  assert.equal(idProfile.avatar, avatarDataUri);
  const inhProfile = view.items.find(row => row.id === inheritedSecId)?.card_profile;
  assert.equal(inhProfile?.kind, 'secretary_template');
  assert.equal(inhProfile.identity_name, '猫猫');
  assert.equal(inhProfile.avatar, avatarDataUri);
  const cusProfile = view.items.find(row => row.id === customSecId)?.card_profile;
  assert.equal(cusProfile?.kind, 'secretary_template');
  assert.equal(cusProfile.avatar, ownAvatarUri);
  const coveredGroup = view.items.find(row => row.id === 'group-templates/with-cover')?.card_profile;
  const bareGroup = view.items.find(row => row.id === 'group-templates/without-cover')?.card_profile;
  assert.equal(coveredGroup?.kind, 'group_template');
  assert.equal(coveredGroup.avatar, cover);
  assert.deepEqual(coveredGroup.model_summary, ['locked-model', 'Hint-A', 'hint-b', '+2']);
  assert.equal(bareGroup?.kind, 'group_template');
  assert.equal(Object.hasOwn(bareGroup, 'avatar'), false);
  assert.deepEqual(bareGroup.model_summary, ['locked-model']);

  const scoped = new MarketCatalog(join(dir, 'scoped-home'), repo);
  await scoped.acceptedIndex();
  await trace();
  const secretaries = await scoped.list(false, ['secretary_template']);
  const scopedCold = (await trace()).filter(command => command === 'ls-tree').length;
  t.diagnostic(`cold Git package unpack count, full catalog vs secretary bookmark: ${fullCold}/${scopedCold}`);
  assert.equal(fullCold, 5);
  assert.equal(scopedCold, 3);
  assert.deepEqual(secretaries.items, view.items.filter(row => row.type === 'secretary_template'));
  assert.deepEqual(await scoped.list(), view);
  assert.equal((await trace()).filter(command => command === 'ls-tree').length, 2);
  await scoped.list(false, ['secretary_template']);
  assert.deepEqual(await trace(), []);
});
