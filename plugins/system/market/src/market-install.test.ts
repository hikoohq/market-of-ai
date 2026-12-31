import { strict as assert } from 'node:assert';
import { mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { conflict, isVortexError, toJsonRpcError, unavailable, type PluginHostBridge, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { readCatalog, writeResource, type Document } from '@hikoo-core/ai-scroll-spec';
import { hash, lockedPin, mcpDocument, pendingReceiptPath, receiptPath, templateReceiptKey, workspaceMarker, type MarketInstallOptions, type MarketInstallResult, type MarketPreview,
  type MarketPreviewRequest, type MarketProtocol, type VerifiedMarketPackage } from '@hikoo-plugins/system-shared';
import { MarketCatalog } from './market-catalog.js';
import { MarketInstaller } from './market-install.js';
import { marketCallerAccess, marketReadAccess } from './market-scope.js';
import { marketPlugin } from './plugin.js';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';

import { identityOptions, ownerRpc } from './testing/owners.js';

const commit = 'a'.repeat(40);

test('Skill upgrade previews show readable three-way text and distinguish equal-size attachments', async t => {
  const home = await temporaryHome(t);
  const body = '---\nname: notes\ndescription: Notes\n---\n' + '笔记'.repeat(2100);
  const skill = (version: string, suffix: string) => fixtureRelease(commit, { id: 'skills/notes', name: 'Notes', version,
    type: 'skill', market_group: 'gear', entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': body + suffix, 'a.bin': suffix });
  const old = skill('1.0.0', 'a'), next = skill('1.1.0', 'b');
  const installer = new MarketInstaller(home, fixtureCatalog(1, [old], [next]), {
    callCapability: (_: string, method: string, params: unknown) => ownerRpc(home, method, params),
  } as PluginHostBridge);
  assert.ok((await installer.install({ ...pin(old), previewId: (await installer.preview(pin(old))).previewId })).ok);
  const preview = await installer.preview(pin(next));
  const [text, attachment] = preview.upgrades![0].fields;
  assert.deepEqual([text.base, text.local, text.upstream], [body + 'a', body + 'a', body + 'b']);
  assert.notEqual(attachment.local, attachment.upstream);
  assert.deepEqual(preview.changes[0].fields[0], { path: text.path, before: text.local, after: text.upstream });
});

test('reinstalling a missing Skill requires review of the affected combinations or an alternate ID', async t => {
  const home = await temporaryHome(t);
  const pkg = fixtureRelease(commit, { id: 'skills/notes', name: 'Notes', type: 'skill', market_group: 'gear',
    entrypoints: { skill: 'payload/SKILL.md' } }, { 'payload/SKILL.md': '---\nname: notes\ndescription: Notes\n---\nNotes\n' });
  const danglingCombinations = [{ id: 'kit', name: 'Kit' }];
  let applied: unknown;
  const host = { async callCapability(_: string, method: string, p: Document) {
    if (method === 'market.skills.apply' && p.id === 'notes-2') assert.equal((p.metadata as Document | undefined)?.targetId, undefined);
    if (method === 'market.skills.apply') applied = p.confirmedCombinationIds;
    const result = await ownerRpc(home, method, p);
    return method === 'market.skills.export' && p.id === 'notes' && !(result as Document).exists
      ? { ...result as Document, danglingCombinations } : result;
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [pkg]), host);
  const pending = await installer.preview(pin(pkg));
  assert.equal(pending.ready, false);
  const { confirmationId } = pending.reviews[0];
  assert.partialDeepStrictEqual(pending.changes[0], { danglingCombinations, confirmationId, suggestedLocalId: 'notes-2' });
  assert.ok((await installer.preview({ ...pin(pkg), options: { localIds: { 'skills/notes': 'notes-2' } } })).ready);
  const request = { ...pin(pkg), options: { confirmations: [confirmationId] } };
  const preview = await installer.preview(request);
  assert.ok(preview.ready && (await installer.install({ ...request, previewId: preview.previewId })).ok);
  assert.deepEqual(applied, ['kit']);
  const copy = { ...pin(pkg), options: { localIds: { [pkg.id]: 'notes-2' } } };
  assert.ok((await installer.install({ ...copy, previewId: (await installer.preview(copy)).previewId })).ok);
  const saved = (await readCatalog(home, ['skill'])).resources.find(row => row.id === 'notes-2');
  const copyTarget = saved?.kind === 'skill' && saved.targetId;
  assert.equal(copyTarget, 'notes-2');
});
const groupsCaller = { callerKind: 'plugin', callerId: 'hikoo.as-ai-has-written', callerPrivileges: ['groups'] } satisfies RpcCallContext;

test('market.preview exposes the pin mismatch reference and the invalid argument category', async t => {
  const home = await temporaryHome(t);
  const skill = fixtureRelease(commit, { id: 'skills/notes', name: 'Notes', type: 'skill',
    market_group: 'tooling', entrypoints: { skill: 'SKILL.md' } });
  let packages: VerifiedMarketPackage[] = [];
  t.mock.method(MarketCatalog.prototype, 'resolve', async () => ({ catalog_revision: 1, packages }));
  const instance = await marketPlugin.activate({
    pluginId: marketPlugin.manifest.id, homeDir: home, dataDir: home, configDir: home, cacheDir: home,
    host: {
      listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
      async callCapability() { assert.fail('Unexpected host call'); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  t.after(() => instance.dispose?.());
  const preview = instance.methods?.['market.preview'];
  assert.ok(preview);
  const caller = { callerKind: 'host', callerId: 'host' } as const;

  await assert.rejects(async () => preview({ ...pin(skill) }, caller), (error: unknown) => {
    assert.ok(isVortexError(error));
    assert.equal(error.code, 'FAILED_PRECONDITION');
    assert.equal(error.details?.code, 'PIN_MISMATCH');
    const { data } = toJsonRpcError(error);
    assert.equal(typeof data === 'object' && data.ref, 'MK-2038');
    return true;
  });

  packages = [skill];
  await assert.rejects(async () => preview({ ...pin(skill), options: { rejectDependencies: [skill.id] } }, caller), {
    code: 'INVALID_ARGUMENT', details: undefined,
  });
});

test('market read and install admit privileged groups plugins and preserve caller scope checks', () => {
  const hand = { page: 'hand', document: 'trusted-document' } as const;
  const skill = { page: 'skill', document: hand.document } as const;
  const cases: [RpcCallContext | undefined, boolean][] = [
    [groupsCaller, true],
    [{ callerKind: 'host', callerId: 'host' }, true],
    [{ callerKind: 'ui', callerId: 'hikoo.market' }, true],
    [{ callerKind: 'ui', callerId: 'hikoo.hand-of-ai', marketCaller: skill }, true],
    [{ callerKind: 'ui', callerId: 'hikoo.hand-of-ai', marketCaller: hand }, false],
    [{ ...groupsCaller, marketCaller: skill }, false],
    [{ callerKind: 'plugin', callerId: groupsCaller.callerId }, false],
    [{ callerKind: 'plugin', callerId: 'hikoo.hand-of-ai', callerPrivileges: ['tooling'] }, false],
    [{ callerKind: 'member', callerId: 'worker' }, false],
    [{ callerKind: 'cli', callerId: 'cli' }, false],
    [{ callerKind: 'ui', callerId: 'hikoo.hand-of-ai' }, false],
    [undefined, false],
  ];
  for (const [caller, allowed] of cases) {
    assert.deepEqual([marketCallerAccess(caller), marketReadAccess(caller)], [allowed, allowed], JSON.stringify(caller));
  }
});

test('groups plugin RPC installs a skill only with the reviewed market preview', async t => {
  const home = await temporaryHome(t);
  const content = '---\nname: notes\ndescription: Take notes.\n---\n';
  const skill = fixtureRelease(commit, { id: 'skills/notes', name: 'Notes', type: 'skill',
    market_group: 'tooling', entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': content });
  t.mock.method(MarketCatalog.prototype, 'resolve', fixtureCatalog(1, [skill]).resolve);
  const instance = await marketPlugin.activate({
    pluginId: marketPlugin.manifest.id, homeDir: home, dataDir: home, configDir: home, cacheDir: home,
    host: {
      listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
      async callCapability<T>(_capability: string, method: string, params?: unknown) {
        return await ownerRpc(home, method, params) as T;
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  t.after(() => instance.dispose?.());
  const preview = instance.methods!['market.preview'], install = instance.methods!['market.install'];
  const request = { ...pin(skill) }, wrongPreview = { ...request, previewId: '0'.repeat(64) };
  const unprivileged = { callerKind: 'plugin', callerId: groupsCaller.callerId } as const;
  await assert.rejects(async () => preview(request, unprivileged), { code: 'FORBIDDEN' });
  await assert.rejects(async () => install(wrongPreview, unprivileged), { code: 'FORBIDDEN' });

  const review = await preview(request, groupsCaller) as MarketPreview;
  assert.equal(review.ready, true, JSON.stringify(review.issues));
  const rejected = await install(wrongPreview, groupsCaller) as MarketInstallResult;
  assert.equal(!rejected.ok && rejected.error.code, 'PREVIEW_CHANGED');
  const skillFile = join(home, 'skills', 'notes', 'SKILL.md');
  await assert.rejects(readFile(skillFile), { code: 'ENOENT' });
  const adopted = await install({ ...request, previewId: review.previewId }, groupsCaller) as MarketInstallResult;
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.equal(await readFile(skillFile, 'utf8'), content);
});

test('market preview uses the selected historical release for upstream attribution and the Skill summary', async t => {
  const home = await temporaryHome(t);
  const upstream = { repository: 'example/skills', path: 'notes', commit: 'b'.repeat(40), subtree_sha256: 'c'.repeat(64), author: 'Notes Team' };
  const fields = { id: 'skills/notes', name: 'Notes', type: 'skill', market_group: 'gear', entrypoints: { skill: 'SKILL.md' } };
  const payload = { 'SKILL.md': '---\nname: notes\ndescription: Review notes\n---\n' };
  const summary = 'Desktop access is limited by default in the Seatbelt sandbox.';
  const older = { ...fixtureRelease(commit, { ...fields, summary }, payload), upstream };
  const latest = { ...fixtureRelease('d'.repeat(40), { ...fields, version: '1.0.1', summary: 'Updated usage notes.' }, payload),
    upstream: { ...upstream, author: 'New Team' } };
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_provider: string, method: string, params?: unknown) {
      assert.equal(method, 'market.skills.export');
      return await ownerRpc(home, method, params) as T;
    },
  };
  const installer = new MarketInstaller(home, fixtureCatalog(2, [latest], [older]), host);
  const preview = await installer.preview(pin(older));
  const selected = preview.packages[0];
  assert.ok(selected);
  assert.deepEqual(selected.upstream, upstream);
  assert.equal(selected.summary, summary);
  assert.equal(selected.skillSource?.description, summary);
});

test('single-category scopes reject unrelated roots and locked executable dependencies', async t => {
  const home = await temporaryHome(t);
  const channel = fixtureRelease(commit, { id: 'channels/telegram', name: 'Telegram', type: 'channel',
    market_group: 'infra', entrypoints: { plugin: 'plugin.tar.gz' } });
  const secretary = fixtureRelease(commit, { id: 'secretary-templates/coordinator', name: 'Coordinator', type: 'secretary_template',
    market_group: 'people', entrypoints: { secretary: 'secretary.json' } });
  secretary.dependency_lock = [lockedPin(channel)];
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability() { assert.fail('Throne must not be consulted for this closure'); },
  };
  const installer = new MarketInstaller(home, fixtureCatalog(4, [channel, secretary]), host);
  const scope = { page: 'secretary', document: 'trusted-document' } as const;
  await assert.rejects(installer.list(false, scope, ['secretary_template', 'channel']), { code: 'FORBIDDEN' });
  await assert.rejects(installer.preview(pin(secretary), scope), { code: 'FORBIDDEN' });
  await assert.rejects(new MarketInstaller(home, fixtureCatalog(4, [channel]), host).preview(pin(channel), scope), { code: 'FORBIDDEN' });
  const adopted = await installer.install({ ...pin(secretary), previewId: 'outside-this-scope' }, scope);
  assert.equal(adopted.ok ? 'unexpected successful install' : adopted.error.code, 'FORBIDDEN');
  await assert.rejects(readFile(join(home, 'market', 'installations.json')), { code: 'ENOENT' });
});

async function setupIdentityGroupFixture(t: TestContext, afterApply?: (home: string, method: string) => Promise<void>) {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1', id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', entryPath: join(home, 'codex-bin'),
  });
  const identityDoc: Document = {
    specVersion: '1', name: 'Chief Secretary', description: 'Coordinates work.', harness: 'codex-cli',
    categories: ['协作'], tags: ['Secretary'], systemPrompt: 'Coordinate the team.',
  };
  const identityRel = fixtureRelease(commit, {
    id: 'identity-templates/chief-secretary', version: '1.0.0', type: 'identity_template', market_group: 'people',
    name: 'Chief Secretary', summary: 'Chief secretary identity', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' },
  }, { 'identity.json': JSON.stringify(identityDoc) });
  const groupDoc: Document = {
    name: '纯调度分权协作组', description: 'Dispatch team',
    leadMemberId: 'lead', members: [
      { id: 'lead', name: 'Lead', role: 'lead', identity: 'chief-secretary', identityHint: { name: 'Chief Secretary' } },
      { id: 'worker', name: 'Worker', harness: 'unconfigured-cli' },
    ],
  };
  const groupRel = fixtureRelease(commit, {
    id: 'group-templates/dispatch-lead-delivery-team', version: '1.0.0', type: 'group_template', market_group: 'teams',
    name: '纯调度分权协作组', summary: 'Dispatch team',
    entrypoints: { group: 'group.json' },
  }, { 'group.json': JSON.stringify(groupDoc) });
  groupRel.manifest.dependencies.identity_templates = [identityRel.id];
  groupRel.dependency_lock = [lockedPin(identityRel)];

  const savedGroups: Record<string, Document> = {};
  const savedHarnessRecommendations: Record<string, Record<string, string> | undefined> = {};
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') return { gateways: [] } as T;
      if (method === 'market.templates.apply') {
        const input = params as { id: string; document: Document; recommendedMemberHarnesses?: Record<string, string> };
        savedGroups[input.id] = input.document;
        savedHarnessRecommendations[input.id] = input.recommendedMemberHarnesses;
      }
      const result = await ownerRpc(home, method, params);
      if (method.endsWith('.apply')) await afterApply?.(home, method);
      return result as T;
    },
  };
  const catalog = fixtureCatalog(5, [identityRel], [identityRel, groupRel]);
  const installer = new MarketInstaller(home, catalog, host);
  const identity = { ...pin(identityRel), options: identityOptions(identityRel.id) };
  return { home, identityRel, installer, savedGroups, savedHarnessRecommendations, identity, group: pin(groupRel) };
}

test('W4-17 first skill and MCP installs resume the reviewed receipt without rewriting resources', async t => {
  const skill = fixtureRelease(commit, { id: 'skills/notes', name: 'Notes', type: 'skill',
    market_group: 'tooling', entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': '---\nname: notes\ndescription: Take notes.\n---\n' });
  const mcp = fixtureRelease(commit, { id: 'mcps/search', name: 'Search', type: 'mcp',
    market_group: 'tooling', entrypoints: { mcp: 'mcp.json' } }, { 'mcp.json': JSON.stringify({ type: 'stdio', command: 'search-server', args: [] }) });
  for (const [pkg, type, id] of [[skill, 'skill', 'notes'], [mcp, 'mcp', 'search']] as const) await t.test(type, async t => {
    const home = await temporaryHome(t), receipts = receiptPath(home), pending = pendingReceiptPath(home);
    let applies = 0;
    const host = { async callCapability<T>(_: string, method: string, params: unknown) {
      const result = await ownerRpc(home, method, params);
      if (method.endsWith('.apply') && ++applies === 1) await mkdir(receipts, { recursive: true });
      return result as T;
    } } as PluginHostBridge;
    const installer = () => new MarketInstaller(home, fixtureCatalog(1, [pkg]), host);
    const request = { ...pin(pkg) }, first = installer();
    const before = await first.preview(request);
    assert.equal(before.ready, true, JSON.stringify(before.issues));
    await assert.rejects(readFile(pending), { code: 'ENOENT' });
    const failed = await first.install({ ...request, previewId: before.previewId });
    assert.equal(!failed.ok && failed.error.code, 'RECEIPT_COMMIT_FAILED');
    await rmdir(receipts);
    const retry = installer();
    const reviewed = await retry.preview(request);
    assert.equal(reviewed.ready, true, JSON.stringify(reviewed.changes));
    const saved = await readFile(pending);
    assert.equal(JSON.parse(saved.toString())[`${type}:${id}`].marketId, pkg.id);
    assert.deepEqual(await retry.preview(request), reviewed);
    assert.deepEqual(await readFile(pending), saved);
    await assert.rejects(readFile(receipts), { code: 'ENOENT' });
    assert.equal((await retry.install({ ...request, previewId: reviewed.previewId })).ok, true);
    assert.equal(applies, 1);
    assert.equal(JSON.parse(await readFile(receipts, 'utf8')).packages[pkg.id].targets[0].id, id);
    await assert.rejects(readFile(pending), { code: 'ENOENT' });
  });
});

test('W4-17 failed first identity receipt resumes the anchored template seat without a second copy', async t => {
  let identityWrites = 0;
  const { home, group, installer, identityRel } = await setupIdentityGroupFixture(t, async (home, method) => {
    if (method === 'market.identities.apply' && ++identityWrites === 1) await mkdir(receiptPath(home), { recursive: true });
  });
  const reviewed = await installer.preview(group);
  assert.equal(reviewed.ready, true, JSON.stringify(reviewed.issues));
  const failed = await installer.install({ ...group, previewId: reviewed.previewId });
  assert.equal(!failed.ok && failed.error.code, 'RECEIPT_COMMIT_FAILED');
  await rmdir(receiptPath(home));
  const retry = await installer.preview(group);
  assert.equal(retry.ready, true, JSON.stringify(retry.issues));
  assert.deepEqual(retry.packages.find(pkg => pkg.id === identityRel.id)?.targets.map(ref => ref.id), ['chief-secretary']);
  assert.equal((await installer.install({ ...group, previewId: retry.previewId })).ok, true);
  assert.equal(identityWrites, 1);
  const receipts = JSON.parse(await readFile(receiptPath(home), 'utf8'));
  assert.ok(receipts.identityInstances['chief-secretary'].installedFor);
  assert.deepEqual(Object.keys(receipts.identityInstances), ['chief-secretary']);
  await assert.rejects(readFile(pendingReceiptPath(home)), { code: 'ENOENT' });
});

test('W4-17 a provider receipt retry reuses the approved gateway ID and commits the receipt', async t => {
  const preset = fixtureRelease(commit, { id: 'provider-presets/example', name: 'Example', type: 'provider_preset',
    market_group: 'infra', entrypoints: { preset: 'preset.json' } }, { 'preset.json': JSON.stringify({
    id: 'example', supportedProtocols: ['openai-responses'], defaultAuthMode: 'none', defaultUpstreamUrl: 'https://example.test/v1',
  }) });
  const home = await temporaryHome(t), receipts = receiptPath(home);
  const gateways: Array<{ id: string; document: Document }> = [];
  const host = { async callCapability<T>(_: string, method: string, params: unknown) {
    if (method === 'gateways.adapters') return { subscriptionTargets: [] } as T;
    if (method === 'gateways.list') return { gateways } as T;
    if (method === 'market.gateways.create') {
      gateways.push(params as (typeof gateways)[number]);
      await mkdir(receipts, { recursive: true });
    }
    return {} as T;
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [preset]), host);
  const request = { ...pin(preset), options: { localIds: { [preset.id]: 'custom-gateway' } } };
  const first = await installer.preview(request);
  assert.equal(first.ready, true, JSON.stringify(first.issues));
  const failed = await installer.install({ ...request, previewId: first.previewId });
  assert.equal(!failed.ok && failed.error.code, 'RECEIPT_COMMIT_FAILED');
  await rmdir(receipts);
  const retry = await installer.preview(pin(preset));
  assert.equal(retry.ready, true, JSON.stringify(retry.changes));
  assert.equal(retry.target.targets[0]?.id, 'custom-gateway');
  assert.equal((await installer.install({ ...pin(preset), previewId: retry.previewId })).ok, true);
  assert.equal(gateways.length, 1);
  assert.equal(JSON.parse(await readFile(receipts, 'utf8')).templateInstances[templateReceiptKey('provider_preset', 'custom-gateway')].localId, 'custom-gateway');
  await assert.rejects(readFile(pendingReceiptPath(home)), { code: 'ENOENT' });
});

test('W4-17 mismatched local contents and recreated tools remain collisions after a first receipt failure', async t => {
  const content = '---\nname: notes\ndescription: Take notes.\n---\n';
  const skill = fixtureRelease(commit, { id: 'skills/notes', name: 'Notes', type: 'skill',
    market_group: 'tooling', entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': content });
  const home = await temporaryHome(t), receipts = receiptPath(home), pending = pendingReceiptPath(home);
  const path = join(home, 'skills', 'notes', 'SKILL.md');
  let rejectApply = true;
  const host = { async callCapability<T>(_: string, method: string, params: unknown) {
    if (method === 'market.skills.exists') return { exists: { notes: await readFile(path).then(() => true, () => false) } } as T;
    if (method === 'market.skills.apply' && rejectApply) {
      assert.ok(JSON.parse(await readFile(pending, 'utf8'))['skill:notes']);
      throw new Error('owner rejected the creation');
    }
    const result = await ownerRpc(home, method, params);
    if (method === 'market.skills.apply') await mkdir(receipts, { recursive: true });
    return result as T;
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [skill]), host);
  const request = pin(skill);
  const install = async () => installer.install({ ...request, previewId: (await installer.preview(request)).previewId });
  const rejected = await install();
  assert.equal(!rejected.ok && rejected.error.message, 'owner rejected the creation');
  await assert.rejects(readFile(pending), { code: 'ENOENT' });
  rejectApply = false;
  const failed = await install();
  assert.equal(!failed.ok && failed.error.code, 'RECEIPT_COMMIT_FAILED');
  await rmdir(receipts);
  await writeFile(path, content + 'My own notes');
  const journal = await readFile(pending);
  const collision = async () => (await installer.preview(request)).changes[0]?.collision;
  assert.equal(await collision(), true);
  assert.deepEqual(await readFile(pending), journal);
  assert.deepEqual(await installer.forget('skill', 'notes', true), { removed: false });
  await rm(path);
  assert.deepEqual(await installer.forget('skill', 'notes', true), { removed: true });
  await assert.rejects(readFile(pending), { code: 'ENOENT' });
  await writeFile(path, content);
  assert.equal(await collision(), true);
});

test('BULL-04 a confirmed create conflict leaves the matching local Skill unowned', async t => {
  const content = '---\nname: notes\ndescription: Take notes.\n---\n';
  const pkg = fixtureRelease(commit, { id: 'skills/notes', name: 'Notes', type: 'skill',
    market_group: 'tooling', entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': content });
  for (const outcome of ['conflict before any market write', 'response lost after writing'] as const) await t.test(outcome, async t => {
    const home = await temporaryHome(t), pending = pendingReceiptPath(home), path = join(home, 'skills', 'notes');
    let writes = 0;
    const host = { async callCapability<T>(_: string, method: string, params: unknown) {
      if (method !== 'market.skills.apply') return await ownerRpc(home, method, params) as T;
      assert.ok(JSON.parse(await readFile(pending, 'utf8'))['skill:notes']);
      if (outcome === 'conflict before any market write') {
        await mkdir(path, { recursive: true });
        await writeFile(join(path, 'SKILL.md'), content);
        throw conflict('Skill changed in the tooling library.');
      }
      await ownerRpc(home, method, params);
      writes++;
      throw unavailable('The owner response was lost.');
    } } as PluginHostBridge;
    const installer = () => new MarketInstaller(home, fixtureCatalog(1, [pkg]), host);
    const request = pin(pkg), first = installer();
    const failed = await first.install({ ...request, previewId: (await first.preview(request)).previewId });
    const retry = installer();
    const reviewed = await retry.preview(request);
    if (outcome === 'conflict before any market write') {
      assert.equal(!failed.ok && failed.error.code, 'CONFLICT');
      assert.equal(writes, 0);
      assert.deepEqual([reviewed.ready, reviewed.changes[0]?.collision], [false, true]);
      await assert.rejects(readFile(pending), { code: 'ENOENT' });
      await assert.rejects(readFile(receiptPath(home)), { code: 'ENOENT' });
    } else {
      assert.equal(!failed.ok && failed.error.code, 'UNAVAILABLE');
      assert.equal(reviewed.ready, true, JSON.stringify(reviewed.issues));
      assert.equal((await retry.install({ ...request, previewId: reviewed.previewId })).ok, true);
      assert.equal(writes, 1);
    }
    assert.equal(await readFile(join(path, 'SKILL.md'), 'utf8'), content);
  });
});

for (const profile of ['empty', 'populated', 'unsafe']) {
  test(`preserves the ${profile} browser profile and assigns a fresh identity ID`, async t => {
    const { home, identityRel, installer, savedGroups, group } = await setupIdentityGroupFixture(t);
    const browser = join(home, 'browsers', 'chief-secretary');
    await mkdir(browser + '-2', { recursive: true });
    if (profile === 'unsafe') await writeFile(browser, 'unsafe entry');
    else {
      await mkdir(browser);
      if (profile === 'populated') await writeFile(join(browser, 'Cookies'), 'browser data');
    }

    const explicit = { ...group, options: { localIds: { [identityRel.id]: 'chief-secretary' } } };
    const blocked = await installer.preview(explicit);
    const { code, field, packageId, suggestedLocalId } = blocked.issues[0];
    assert.deepEqual([blocked.ready, code, field, packageId, suggestedLocalId],
      [false, 'LOCAL_ID_BROWSER_PROFILE_EXISTS', 'localId', identityRel.id, 'chief-secretary-3']);
    const rejected = await installer.install({ ...explicit, previewId: blocked.previewId });
    assert.equal(!rejected.ok && rejected.error.code, code);
    await assert.rejects(readFile(join(home, 'market', 'installations.json')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(home, 'identities', 'chief-secretary.json')), { code: 'ENOENT' });

    const preview = await installer.preview(group);
    assert.equal(preview.ready, true, JSON.stringify(preview.issues));
    assert.deepEqual(preview.packages.find(pkg => pkg.id === identityRel.id)?.browserProfile,
      { localId: 'chief-secretary-3', status: 'auto-isolated', collidedLocalId: 'chief-secretary' });
    assert.equal((await installer.install({ ...group, previewId: preview.previewId })).ok, true);
    const members = savedGroups['dispatch-lead-delivery-team']?.members as Array<{ identity?: string }>;
    assert.equal(members[0].identity, 'chief-secretary-3');
    if (profile === 'unsafe') assert.equal(await readFile(browser, 'utf8'), 'unsafe entry');
    else if (profile === 'populated') assert.equal(await readFile(join(browser, 'Cookies'), 'utf8'), 'browser data');
    else assert.deepEqual(await readdir(browser), []);
  });
}

test('a group defaults to the canonical identity and honors an explicit same-origin copy', async t => {
  const { group, identity, identityRel, installer, savedGroups, savedHarnessRecommendations } = await setupIdentityGroupFixture(t);
  for (const id of ['chief-other', 'chief-copy', 'chief-secretary']) {
    const request = { ...identity, options: { ...identity.options, localIds: { [identityRel.id]: id } } };
    const preview = await installer.preview(request);
    assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
    if (id !== 'chief-secretary') assert.equal((await installer.preview(group)).packages[0].targets[0]?.id, 'chief-other');
  }
  const defaultPreview = await installer.preview(group);
  assert.equal(defaultPreview.changes.find(row => row.packageId === identityRel.id)?.target.id, 'chief-secretary');
  const request = { ...group, options: { localIds: { [identityRel.id]: 'chief-copy' } } };
  const preview = await installer.preview(request);
  assert.equal(preview.ready, true, JSON.stringify(preview.issues));
  assert.equal(preview.changes.find(row => row.packageId === identityRel.id)?.action, 'reuse');
  assert.equal(preview.packages.find(pkg => pkg.id === identityRel.id)?.targets[0]?.id, 'chief-copy');
  assert.deepEqual(preview.reviews, []);
  assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
  const members = savedGroups['dispatch-lead-delivery-team'].members as Document[];
  assert.equal(members[0]?.identity, 'chief-copy');
  assert.deepEqual(members[0]?.identityHint, { name: 'Chief Secretary' });
  assert.deepEqual(savedHarnessRecommendations['dispatch-lead-delivery-team'], { worker: 'unconfigured-cli' });
});

test('keeping an explicit custom identity changes the group binding and preserves the custom file', async t => {
  const { home, identity, identityRel, installer, group, savedGroups } = await setupIdentityGroupFixture(t);
  for (const request of [identity, group]) {
    const initial = await installer.preview(request);
    assert.equal((await installer.install({ ...request, previewId: initial.previewId })).ok, true);
  }
  const existing = { name: 'My Chief Secretary', harness: 'codex-cli' };
  await writeResource(home, 'identity', 'local-author', existing);
  const file = join(home, 'identities', 'local-author.json');
  const before = await readFile(file);
  const selected = { ...group, options: { localIds: { [identityRel.id]: 'local-author' } } };
  const preview = await installer.preview(selected);
  const collision = preview.changes.find(row => row.packageId === identityRel.id);
  assert.deepEqual([preview.ready, collision?.target.id, collision?.canKeepExisting], [false, 'local-author', true]);
  const request = { ...selected, options: { ...selected.options, keepExisting: [identityRel.id] } };
  const keep = await installer.preview(request);
  assert.equal(keep.ready, true, JSON.stringify(keep.issues));
  assert.equal((await installer.install({ ...request, previewId: keep.previewId })).ok, true);
  assert.deepEqual(await readFile(file), before);
  assert.equal((savedGroups['dispatch-lead-delivery-team'].members as Document[])[0]?.identity, 'local-author');
});

test('keepExisting retains a custom identity, omits its tool subtree and advances the parent', async t => {
  const { home, identityRel: identityV1, installer: installerV1, identity } = await setupIdentityGroupFixture(t);
  const v1Preview = await installerV1.preview(identity);
  assert.equal(v1Preview.ready, true, JSON.stringify(v1Preview.issues));
  assert.equal((await installerV1.install({ ...identity, previewId: v1Preview.previewId })).ok, true);
  await writeResource(home, 'identity', 'my-chief', { name: 'My Chief', harness: 'codex-cli' });

  const commitV2 = 'b'.repeat(40);
  const identityDocV2: Document = {
    specVersion: '1', name: 'Chief Secretary', description: 'Coordinates work v2.', harness: 'codex-cli',
    categories: ['协作'], tags: ['Secretary'], systemPrompt: 'Coordinate the team v2.',
  };
  const identityV2 = fixtureRelease(commitV2, {
    id: 'identity-templates/chief-secretary', version: '2.0.0', type: 'identity_template', market_group: 'people',
    name: 'Chief Secretary', summary: 'Chief secretary identity v2', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' },
  }, { 'identity.json': JSON.stringify(identityDocV2) });
  const skill = fixtureRelease(commitV2, { id: 'skills/notes', name: 'Notes', type: 'skill', market_group: 'tooling',
    entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': '---\nname: notes\ndescription: Take notes.\n---\n' });
  identityV2.manifest.dependencies.skills = [skill.id];
  identityV2.dependency_lock = [lockedPin(skill)];
  const groupDocV2: Document = {
    name: '纯调度分权协作组 v2', description: 'Dispatch team v2',
    leadMemberId: 'lead', members: [{ id: 'lead', name: 'Lead', role: 'lead', identity: 'chief-secretary' }],
  };
  const groupV2 = fixtureRelease(commitV2, {
    id: 'group-templates/dispatch-lead-delivery-team', version: '2.0.0', type: 'group_template', market_group: 'teams',
    name: '纯调度分权协作组 v2', summary: 'Dispatch team v2',
    entrypoints: { group: 'group.json' },
  }, { 'group.json': JSON.stringify(groupDocV2) });
  groupV2.manifest.dependencies.identity_templates = [identityV2.id];
  groupV2.dependency_lock = [lockedPin(identityV2), lockedPin(skill)];

  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') return { gateways: [] } as T;
      return await ownerRpc(home, method, params) as T;
    },
  };
  const installerV2 = new MarketInstaller(home, fixtureCatalog(6, [identityV1], [skill, identityV2, groupV2]), host);

  const keepOpts: MarketInstallOptions = { identityBindings: { [identityV2.id]: { mode: 'install-new' } },
    localIds: { [identityV2.id]: 'my-chief' }, keepExisting: [identityV2.id] };
  const keepPreview = await installerV2.preview({ ...pin(groupV2), options: keepOpts });
  assert.equal(keepPreview.ready, true, JSON.stringify(keepPreview.issues));
  assert.deepEqual(keepPreview.packages.map(pkg => pkg.id), [identityV2.id, groupV2.id]);
  const keptChange = keepPreview.changes.find(c => c.packageId === identityV2.id);
  assert.equal(keptChange?.action, 'reuse');
  const keepInstall = await installerV2.install({ ...pin(groupV2), options: keepOpts, previewId: keepPreview.previewId });
  assert.equal(keepInstall.ok, true);

  const receipts = JSON.parse(await readFile(join(home, 'market', 'installations.json'), 'utf8'));
  assert.equal(receipts.packages[identityV2.id]?.version, '1.0.0');
  assert.equal(receipts.identityInstances['chief-secretary']?.base?.version, '1.0.0');
  assert.equal(receipts.packages[groupV2.id]?.version, '2.0.0');
  assert.equal(receipts.identityInstances['my-chief'], undefined);
  assert.equal(receipts.templateInstances[templateReceiptKey('group_template', 'dispatch-lead-delivery-team')]?.bindings[identityV2.id], 'my-chief');
  await assert.rejects(readFile(join(home, 'skills', 'notes', 'SKILL.md')), { code: 'ENOENT' });

  // Re-previewing v1 stays clean (no IDENTITY_MERGE_REQUIRED) and re-previewing v2 with keepExisting also stays clean.
  const rePreviewV1 = await installerV2.preview(pin(identityV1));
  assert.equal(rePreviewV1.ready, true, JSON.stringify(rePreviewV1.issues));
  const rePreviewV2Keep = await installerV2.preview({ ...pin(groupV2), options: keepOpts });
  assert.equal(rePreviewV2Keep.ready, true, JSON.stringify(rePreviewV2Keep.issues));
});

test('model compatibility accepts bridged groups and distinguishes empty and unknown ingress intersections', async t => {
  const home = await temporaryHome(t);
  const identity = fixtureRelease(commit, { id: 'identity-templates/lead', type: 'identity_template', name: 'Lead',
    market_group: 'people', compat: { target_id: 'codex-cli' }, entrypoints: { identity: 'identity.json' } },
  { 'identity.json': JSON.stringify({ name: 'Lead', harness: 'codex-cli' }) });
  const gateway = { id: 'multi', name: 'Multi', protocol: 'openai-chat', authMode: 'none', configConfirmed: true,
    endpoints: { 'openai-responses': { upstreamUrl: 'https://fixture.invalid' } } };
  const group = { id: 'group', name: 'Group', entryKind: 'group', routes: [], virtualModels: [{ id: 'test-model', routes: [{ gatewayId: gateway.id }] }] };
  const calls: string[] = [];
  let supportedModelProtocols: MarketProtocol[] | undefined = ['anthropic-messages'];
  const host = { async callCapability(_: string, method: string, params: unknown) {
    if (method === 'harnesses.list') return { harnesses: [{ id: 'codex-cli', name: 'Codex', targetId: 'codex-cli', available: true }],
      adapters: [{ targetId: 'codex-cli', capabilities: { supportedModelProtocols } }] };
    if (method === 'gateways.list') return { gateways: [gateway, group, { ...gateway, id: 'external', entryKind: 'external' }] };
    if (method === 'harnessAccounts.list') return { accounts: [] };
    if (method === 'market.identities.export') return ownerRpc(home, method, params);
    assert.equal(method, 'gateways.canRunModel');
    const { protocol } = params as { protocol: string };
    calls.push(protocol);
    return { status: protocol === 'anthropic-messages' ? 'supported' : 'unsupported', reasonCode: 'FIXTURE' };
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [identity]), host);
  const options = identityOptions(identity.id);
  options.identities![identity.id] = { supply: { mode: 'gateway', gatewayId: group.id }, modelChoice: { mode: 'explicit', model: 'test-model' } };
  const preview = () => installer.preview({ ...pin(identity), options });
  const bridged = await preview();
  assert.deepEqual([bridged.ready, bridged.upgrades?.[0]?.compatibility?.model?.status, calls.pop()], [true, 'supported', 'anthropic-messages']);
  const groupChoice = bridged.gateways.find(row => row.id === group.id);
  assert.deepEqual([groupChoice?.entryKind, groupChoice && Object.hasOwn(groupChoice, 'protocol')], ['group', false]);
  calls.length = 0;
  options.identities![identity.id].supply = { mode: 'gateway', gatewayId: 'external' };
  const blocked = await preview();
  assert.deepEqual([blocked.ready, blocked.upgrades?.[0]?.compatibility?.model?.reasonCode,
    blocked.upgrades?.[0]?.compatibility?.model?.retainedOldValue], [false, 'GATEWAY_PROTOCOL_MISMATCH', false]);
  supportedModelProtocols = undefined;
  assert.equal((await preview()).upgrades?.[0]?.compatibility?.model?.status, 'unknown');
  assert.deepEqual(calls, []);
});

async function seatFixture(t: TestContext, type: 'group' | 'secretary') {
  const home = await temporaryHome(t);
  const skill = fixtureRelease(commit, { id: 'skills/dispatch-notes', type: 'skill', name: 'Notes', market_group: 'tooling',
    entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': '---\nname: dispatch-notes\ndescription: Notes.\n---\n' });
  function identity(id: string, version: string, model?: string, tools = false) {
    const row = fixtureRelease(commit, { id: 'identity-templates/' + id, type: 'identity_template', name: id, version,
      market_group: 'people', compat: { target_id: 'author-cli' }, entrypoints: { identity: 'identity.json' },
      dependencies: tools ? { skills: [skill.id] } : {} }, { 'identity.json': JSON.stringify({ name: id, model,
      reasoningEffort: model ? 'max' : undefined, gatewayProtocol: 'openai-chat', description: version,
      ...(tools && { tools: [{ kind: 'skill', id: 'dispatch-notes' }] }) }) });
    if (tools) row.dependency_lock = [lockedPin(skill)];
    return row;
  }
  const lead = identity('review-lead', '1.0.0', 'author/opus');
  const nextLead = identity('review-lead', '2.0.0', 'author/new-model');
  const deputy = identity('review-deputy', '1.0.0', 'premium', true);
  const observer = identity('review-observer', '1.0.0', 'reserve');
  const spare = identity('review-spare', '1.0.0', undefined, true);
  const added = identity('review-added', '1.0.0');
  function template(version: string, deps: VerifiedMarketPackage[], maxWaitHours = 2, locked = deps) {
    const ids = deps.map(dep => dep.id.split('/')[1]);
    const chain = { id: 'lead', name: 'Reviewer {identity}', role: 'lead', identity: ids[0], identityHint: { name: 'Original' },
      fallbackIdentities: ids.slice(1), fallbackIdentityHints: { 'review-deputy': { name: 'Deputy' }, 'review-observer': { name: 'Observer' } } };
    const config = { name: 'Review team', description: version, fallback: { mode: 'auto', maxWaitHours } };
    const row = fixtureRelease(commit, { id: `${type}-templates/review-team`, type: `${type}_template`, name: 'Review team', version,
      market_group: 'people', dependencies: { identity_templates: locked.map(dep => dep.id) }, entrypoints: { [type]: `${type}.json` } },
    { [`${type}.json`]: JSON.stringify(type === 'group' ? { ...config, leadMemberId: 'lead', members: [chain] } : { ...chain, ...config }) });
    row.dependency_lock = locked.some(dep => dep.dependency_lock.length) ? [lockedPin(skill), ...locked.map(lockedPin)] : locked.map(lockedPin);
    return row;
  }
  const first = template('1.0.0', [lead, deputy, observer, spare]);
  const next = template('2.0.0', [nextLead, deputy, observer, added, spare], 3);
  const legacy = template('0.9.0', [lead, deputy, observer, spare], 2, [lead]);
  const mixed = { id: 'mixed', name: 'Different engine', harness: 'claude-local', model: 'other/opus', reasoningEffort: 'high' };
  const frugal = { id: 'frugal', name: 'Budget identity', harness: 'claude-local', model: 'replacement' };
  await writeResource(home, 'identity', mixed.id, mixed);
  await writeResource(home, 'identity', frugal.id, frugal);
  const gate = { id: 'local-gateway', name: 'Local gateway', entryKind: 'external', protocol: 'anthropic-messages',
    authMode: 'none', configConfirmed: true, models: [{ id: 'author/opus' }, { id: 'replacement' }, { id: 'no-reasoning' }] };
  const modelChecks: Array<{ modelId: string; protocol: string }> = [];
  const state = { catalogUnavailable: false, dispatchOnly: false };
  const host = { async callCapability(_: string, method: string, params: unknown) {
    if (method === 'identities.catalog' && state.catalogUnavailable) throw new Error('Identity catalog unavailable');
    if (method === 'harnesses.list') return { harnesses: [{ id: 'claude-local', name: 'Claude', targetId: 'claude-code-cli', available: true,
      capabilities: { reasoningEfforts: ['max', 'HIGH'], modelOverride: true, supportedModelProtocols: ['anthropic-messages'],
        dispatchOnly: state.dispatchOnly } }] };
    if (method === 'harnesses.listModels') return { models: [{ id: 'runtime/opus', reasoningEfforts: ['high'] },
      { id: 'replacement', reasoningEfforts: ['low', 'high'] }, { id: 'no-reasoning', reasoningEfforts: [] }] };
    if (method === 'gateways.list') return { gateways: [gate, { ...gate, id: 'unauthorized', authMode: 'api-key' },
      { ...gate, id: 'wrong-protocol', protocol: 'openai-chat' }] };
    if (method === 'gateways.canRunModel') {
      const call = params as { modelId: string; protocol: string };
      modelChecks.push(call);
      return { status: gate.models.some(model => model.id === call.modelId) ? 'supported' : 'unsupported', reasonCode: 'DECLARED' };
    }
    return ownerRpc(home, method, params);
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [lead, legacy], [skill, deputy, observer, spare, lead, first],
    [skill, deputy, observer, spare, added, nextLead, next]), host);
  const read = async (path: string) => JSON.parse(await readFile(join(home, path), 'utf8'));
  return { home, installer, legacy, first, next, lead, deputy, observer, spare, added, modelChecks, read, skill, state };
}

test('a group offers every ready identity and route, validates per-model effort and keeps the selected copy through upgrades', async t => {
  const { installer, first, next, lead, deputy, observer, spare, added, modelChecks, read, skill } = await seatFixture(t, 'group');
  const native = await seatFixture(t, 'group');
  const direct = { ...pin(native.first), options: { identityBindings: { [native.lead.id]: { mode: 'new-bind', harnessId: 'claude-local',
    supply: { mode: 'native' }, modelChoice: { mode: 'explicit', model: 'replacement' } } } } } satisfies MarketPreviewRequest;
  assert.ok((await native.installer.install({ ...direct, previewId: (await native.installer.preview(direct)).previewId })).ok);
  // The fixture owner echoes the initial bindings supplied to Path.
  assert.partialDeepStrictEqual(await native.read('identities/review-lead.json'), { native: true, model: 'replacement' });
  const originalLocal = await read('identities/frugal.json');
  const initial = await installer.preview(pin(first));
  const plan = initial.seatIdentityPlan!;
  const selection = plan.identities.find(row => row.depMarketId === lead.id)!;
  assert.deepEqual(selection.rankedLocalIdentities.map(({ localId, tier, recommendedEffort }) => [localId, tier, recommendedEffort]),
    [['mixed', 'same-model-diff', 'max'], ['frugal', 'other-ready', 'max']]);
  assert.deepEqual(selection.effectiveChoice, { mode: 'pending' });
  assert.deepEqual(selection.defaultNewBind, { routeKey: 'gateway:claude-local:local-gateway', model: 'author/opus',
    reasoningEffort: 'high', effortClamped: true, recommendedEffort: 'max', sameModel: true });
  const gateway = plan.localReadyRoutes.find(route => route.supply.mode === 'gateway')!;
  assert.deepEqual(gateway.models.map(({ id, supportedEfforts }) => [id, supportedEfforts]),
    [['author/opus', ['high']], ['replacement', ['high']], ['no-reasoning', []]]);
  assert.deepEqual(plan.localReadyRoutes.filter(row => row.supply.mode === 'gateway').map(row => row.supply), [{ mode: 'gateway', gatewayId: 'local-gateway' }]);
  const binding = { mode: 'new-bind', harnessId: 'claude-local', supply: { mode: 'gateway', gatewayId: 'local-gateway' },
    modelChoice: { mode: 'explicit', model: 'replacement' } } as const;
  const request = { ...pin(first), options: { identityBindings: { [lead.id]: binding, [deputy.id]: { mode: 'use-existing', localId: 'frugal' },
    [observer.id]: { mode: 'pending' }, [spare.id]: { mode: 'omit' } } } } satisfies MarketPreviewRequest;
  for (const [model, expected] of [['replacement', ['high']], ['no-reasoning', []]] as const) {
    const preview = await installer.preview({ ...request, options: { identityBindings: { ...request.options.identityBindings,
      [lead.id]: { ...binding, modelChoice: { mode: 'explicit', model }, reasoningEffortChoice: 'max' } } } });
    assert.equal(preview.ready, false);
    assert.equal(preview.issues[0]?.code, 'REASONING_EFFORT_UNSUPPORTED');
    assert.deepEqual(preview.upgrades?.find(row => row.packageId === lead.id)?.compatibility?.reasoningEffort?.supportedValues, expected);
  }
  const preview = await installer.preview(request);
  assert.equal(preview.ready, true, JSON.stringify(preview.issues));
  assert.ok(!preview.packages.some(pkg => pkg.id === spare.id || pkg.id === skill.id));
  assert.ok(modelChecks.some(call => call.modelId === 'replacement' && call.protocol === 'anthropic-messages'));
  assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
  const installed = await read('identities/review-lead.json');
  assert.deepEqual([installed.harness, installed.gateway, installed.model, installed.reasoningEffort],
    ['claude-local', 'local-gateway', 'replacement', 'high']);
  const pending = await read('identities/review-observer.json');
  assert.equal(pending.harness, undefined);
  assert.equal(pending.marketRecommendations.model, 'reserve');
  assert.deepEqual((await read('templates/groups/review-team.json')).members[0].fallbackIdentities, ['frugal', 'review-observer']);

  const upstream = await installer.preview(pin(next));
  const upgrade = upstream.seatIdentityPlan!;
  assert.deepEqual(upgrade.identities.find(row => row.depMarketId === lead.id)?.lockedHistorical,
    { localId: 'review-lead', kind: 'adopted-copy' });
  assert.deepEqual(upgrade.identities.find(row => row.depMarketId === deputy.id)?.lockedHistorical,
    { localId: 'frugal', kind: 'reused-existing' });
  assert.equal(upgrade.identities.find(row => row.depMarketId === spare.id)?.upgradeDiff, 'previously-omitted');
  assert.equal(upgrade.identities.find(row => row.depMarketId === added.id)?.upgradeDiff, 'new');
  assert.equal(upstream.upgrades?.find(row => row.packageId === lead.id)?.fields.find(row => row.path === 'model')?.kind, 'conflict');
  const upgradeRequest = { ...pin(next), options: { choices: { [lead.id]: { model: 'keep-local' } }, identityBindings: {
    [lead.id]: upgrade.identities.find(row => row.depMarketId === lead.id)!.effectiveChoice,
    [observer.id]: { mode: 'pending' },
  } } } satisfies MarketPreviewRequest;
  const reviewed = await installer.preview(upgradeRequest);
  assert.equal(reviewed.ready, true, JSON.stringify(reviewed.issues));
  assert.equal((await installer.install({ ...upgradeRequest, previewId: reviewed.previewId })).ok, true);
  const current = await read('identities/review-lead.json');
  assert.deepEqual([current.harness, current.gateway, current.model, current.reasoningEffort, current.description],
    ['claude-local', 'local-gateway', 'replacement', 'high', '2.0.0']);
  assert.deepEqual(await read('identities/frugal.json'), originalLocal);
});

test('switching a template from a locked gateway to native creates a new binding for the same model', async t => {
  const { home, installer, first, next, lead, read } = await seatFixture(t, 'group');
  const bind = { mode: 'new-bind', harnessId: 'claude-local', modelChoice: { mode: 'explicit', model: 'replacement' } } as const;
  const gateway = { ...bind, supply: { mode: 'gateway', gatewayId: 'local-gateway' } } as const;
  const seed = { ...pin(first), options: { identityBindings: { [lead.id]: gateway } } };
  assert.ok((await installer.install({ ...seed, previewId: (await installer.preview(seed)).previewId })).ok);
  const file = 'identities/review-lead.json', old = await read(file);
  delete old.gateway;
  const priorChoice = async () => (await installer.preview(pin(next))).seatIdentityPlan!.identities.find(row => row.depMarketId === lead.id)!.effectiveChoice;
  old.supply = { mode: 'follow-base' };
  await writeFile(join(home, file), JSON.stringify(old));
  assert.deepEqual(await priorChoice(), { mode: 'use-existing', localId: 'review-lead' });
  old.supply = { mode: 'locked-whitelist', whitelist: ['gw:local-gateway:replacement'] };
  await writeFile(join(home, file), JSON.stringify(old));
  assert.partialDeepStrictEqual(await priorChoice(), gateway);
  const native = { ...bind, supply: { mode: 'native' } } as const;
  const request = { ...pin(next), options: { identityBindings: { [lead.id]: native },
    choices: { [lead.id]: { model: 'keep-local' as const } } } };
  const preview = await installer.preview(request);
  assert.ok((await installer.install({ ...request, previewId: preview.previewId })).ok, JSON.stringify(preview.issues));
  const id = (await read('templates/groups/review-team.json')).members[0].identity;
  assert.equal((await read('identities/' + id + '.json')).native, true);
  assert.equal((await read('market/installations.json')).templateInstances['group_template/review-team'].bindings[lead.id], id);
  assert.deepEqual(await read(file), old);
});

test('seat blockers use the expanded identity name for empty and self fallback chains', async t => {
  const { installer, first, lead, deputy, observer, spare } = await seatFixture(t, 'group');
  const omit = { mode: 'omit' } as const;
  const reuse = { mode: 'use-existing', localId: 'frugal' } as const;
  for (const [choice, code] of [[omit, 'SEAT_IDENTITY_REQUIRED'], [reuse, 'FALLBACK_SELF_IDENTITY']] as const) {
    const preview = await installer.preview({ ...pin(first), options: { identityBindings: {
      [lead.id]: choice, [deputy.id]: choice, [observer.id]: omit, [spare.id]: omit,
    } } });
    assert.equal(preview.ready, false);
    const issue = preview.issues.find(issue => issue.code === code);
    assert.ok(issue);
    assert.match(issue.message, /「Reviewer Original」/);
    assert.doesNotMatch(issue.message, /\{identity\}/);
  }
});

test('upgrade and same-pin previews show the fallback policy chosen by the template merge', async t => {
  for (const type of ['group', 'secretary'] as const) {
    const { home, installer, first, next, read } = await seatFixture(t, type);
    const initial = await installer.preview(pin(first));
    assert.equal((await installer.install({ ...pin(first), previewId: initial.previewId })).ok, true);
    const path = type === 'group' ? 'templates/groups/review-team.json' : 'secretaries/review-team.json';
    const local = { ...await read(path), fallback: { mode: 'auto', maxWaitHours: 4 } };
    await writeFile(join(home, path), JSON.stringify(local));

    const upgradePin = pin(next);
    const request = { ...upgradePin, options: { choices: { [next.id]: { 'fallback.maxWaitHours': 'keep-local' } } } } satisfies MarketPreviewRequest;
    const keep = await installer.preview(request);
    assert.equal(keep.ready, true, JSON.stringify(keep.issues));
    assert.equal((await installer.install({ ...request, previewId: keep.previewId })).ok, true);
    assert.deepEqual((await read(path)).fallback, local.fallback);

    const reopened = await installer.preview(upgradePin);
    for (const preview of [keep, reopened]) {
      assert.deepEqual((preview.target.groupSource ?? preview.target.secretarySource)?.fallback, local.fallback);
      assert.deepEqual(preview.seatIdentityPlan?.seats.map(seat => seat.fallbackPolicy), [local.fallback]);
    }
  }
});

test('a secretary promotes the first retained identity, rewrites hints and can restore a previously omitted identity', async t => {
  const { installer, first, next, lead, deputy, observer, spare, added, read } = await seatFixture(t, 'secretary');
  const request = { ...pin(first), options: { identityBindings: { [lead.id]: { mode: 'omit' },
    [deputy.id]: { mode: 'use-existing', localId: 'frugal' }, [spare.id]: { mode: 'omit' } } } } satisfies MarketPreviewRequest;
  const preview = await installer.preview(request);
  assert.equal(preview.ready, true, JSON.stringify(preview.issues));
  const chain = preview.seatIdentityPlan!.seats[0];
  assert.deepEqual([chain.effectivePrimary, chain.promotedFromFallback, chain.effectiveFallbacks], [deputy.id, deputy.id, [observer.id]]);
  const sameLocal = await installer.preview({ ...request, options: { identityBindings: { ...request.options.identityBindings,
    [observer.id]: { mode: 'use-existing', localId: 'frugal' } } } });
  assert.equal(sameLocal.ready, false);
  assert.ok(sameLocal.issues.some(issue => issue.code === 'FALLBACK_SELF_IDENTITY'));
  const empty = await installer.preview({ ...request, options: { identityBindings: { ...request.options.identityBindings,
    [deputy.id]: { mode: 'omit' }, [observer.id]: { mode: 'omit' } } } });
  assert.deepEqual(empty.issues.map(issue => issue.code), ['SEAT_IDENTITY_REQUIRED']);
  assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
  const saved = await read('secretaries/review-team.json');
  assert.deepEqual([saved.identity, saved.identityHint, saved.fallbackIdentities, saved.fallbackIdentityHints, saved.fallback],
    ['frugal', { name: 'Deputy' }, ['review-observer'], { 'review-observer': { name: 'Observer' } }, { mode: 'auto', maxWaitHours: 2 }]);
  const receipts = await read('market/installations.json');
  assert.deepEqual(new Set(receipts.templateInstances['secretary_template/review-team'].omittedDependencies), new Set([lead.id, spare.id]));
  const update = { ...pin(next), options: { identityBindings: { [lead.id]: { mode: 'pending' },
    [added.id]: { mode: 'use-existing', localId: 'frugal' } } } } satisfies MarketPreviewRequest;
  const nextPreview = await installer.preview(update);
  assert.equal(nextPreview.ready, true, JSON.stringify(nextPreview.issues));
  assert.equal((await installer.install({ ...update, previewId: nextPreview.previewId })).ok, true);
  const restored = await read('secretaries/review-team.json');
  assert.deepEqual([restored.identity, restored.identityHint, restored.fallbackIdentities, restored.fallbackIdentityHints.frugal],
    ['review-lead', { name: 'Original' }, ['frugal', 'review-observer'], { name: 'Deputy' }]);
});

test('old secretary templates retain unlocked backups but cannot promote one by guessing a local ID', async t => {
  const { home, installer, legacy, lead } = await seatFixture(t, 'secretary');
  assert.equal((await installer.preview(pin(legacy))).ready, true);
  const request = { ...pin(legacy), options: { identityBindings: { [lead.id]: { mode: 'omit' } } } } satisfies MarketPreviewRequest;
  for (const withLocal of [false, true]) {
    if (withLocal) await writeResource(home, 'identity', 'review-deputy', { name: 'Local Deputy', harness: 'claude-local' });
    const preview = await installer.preview(request);
    assert.equal(preview.ready, false);
    assert.equal(preview.issues[0]?.code, 'DEPENDENCY_NOT_LOCKED');
    assert.match(preview.issues[0].message, /review-deputy.*改选/);
    const result = await installer.install({ ...request, previewId: preview.previewId });
    assert.equal(result.ok, false);
    await assert.rejects(readFile(join(home, 'secretaries/review-team.json')), { code: 'ENOENT' });
  }
});

test('W18-D4-02 an explicit secretary rebind resolves to one preview, file and receipt identity', async t => {
  for (const [choice, sameVersion] of [['use-upstream', false], ['keep-local', true], ['use-upstream', true]] as const) {
    const { home, installer, first, next, lead, deputy, observer, spare, added, read } = await seatFixture(t, 'secretary');
    const omit = { mode: 'omit' } as const;
    const seed = { ...pin(first), options: { identityBindings: { [lead.id]: { mode: 'use-existing' as const, localId: 'mixed' },
      [deputy.id]: omit, [observer.id]: omit, [spare.id]: omit } } };
    assert.ok((await installer.install({ ...seed, previewId: (await installer.preview(seed)).previewId })).ok);
    const path = 'secretaries/review-team.json', original = await read(path);
    await writeFile(join(home, path), JSON.stringify({ ...original, identity: 'frugal' }));
    const identityBindings = { [added.id]: omit, [lead.id]: { mode: 'use-existing' as const, localId: original.identity } };
    const request = { ...pin(sameVersion ? first : next), options: { identityBindings } };
    const pending = await installer.preview(request);
    assert.ok(!pending.ready && pending.issues.some(issue => issue.code === 'MARKET_CHOICE_REQUIRED'));
    assert.equal(pending.upgrades!.find(row => row.packageId === next.id)!.status, 'conflicts');
    assert.partialDeepStrictEqual(pending.upgrades!.find(row => row.packageId === next.id)!.fields.find(row => row.id === 'identity')!,
      { kind: 'conflict', defaultChoice: null, local: 'frugal', upstream: original.identity });
    const confirmed = { ...request, options: { identityBindings, choices: { [next.id]: { identity: choice } } } };
    const preview = await installer.preview(confirmed);
    assert.ok((await installer.install({ ...confirmed, previewId: preview.previewId })).ok, JSON.stringify(preview.issues));
    const expected = choice === 'keep-local' ? 'frugal' : original.identity;
    const receipt = (await read('market/installations.json')).templateInstances['secretary_template/review-team'];
    assert.deepEqual([preview.seatIdentityPlan!.seats[0].entries[0].effectiveChoice, (await read(path)).identity, receipt.bindings[lead.id]],
      [{ mode: 'use-existing', localId: expected }, expected, expected]);
  }
});

test('a secretary upgrade catches self fallback after keeping the local primary and adopting a new backup', async t => {
  const { home, installer, first, next, deputy, observer, spare, added, read } = await seatFixture(t, 'secretary');
  const omit = { mode: 'omit' } as const;
  const seed = { ...pin(first), options: { identityBindings: { [deputy.id]: omit, [observer.id]: omit, [spare.id]: omit } } };
  const initial = await installer.preview(seed);
  assert.equal((await installer.install({ ...seed, previewId: initial.previewId })).ok, true);
  const path = 'secretaries/review-team.json';
  const local = { ...await read(path), identity: 'frugal' };
  await writeFile(join(home, path), JSON.stringify(local));
  const request = { ...pin(next), options: { identityBindings: { [added.id]: { mode: 'use-existing', localId: 'frugal' } } } } satisfies MarketPreviewRequest;
  const upgrade = await installer.preview(request);
  assert.equal(upgrade.ready, false);
  assert.ok(upgrade.issues.some(issue => issue.packageId === next.id && issue.code === 'FALLBACK_SELF_IDENTITY'));
  assert.equal((await installer.install({ ...request, previewId: upgrade.previewId })).ok, false);
  assert.deepEqual(await read(path), local);
});

test('secretary readiness requires a proven model and interactive primary and backup engines', async t => {
  const { installer, first, lead, deputy, state } = await seatFixture(t, 'secretary');
  const direct = { mode: 'new-bind', harnessId: 'claude-local' } as const;
  const reuse = { mode: 'use-existing', localId: 'frugal' } as const;
  const preview = (identityBindings: MarketInstallOptions['identityBindings']) => installer.preview({ ...pin(first), options: { identityBindings } });
  const unproven = await preview({ [lead.id]: { ...direct, modelChoice: { mode: 'engine-default' },
    supply: { mode: 'gateway', gatewayId: 'local-gateway' } } });
  assert.equal(unproven.ready, false);
  assert.ok(unproven.issues.some(issue => issue.code === 'MODEL_UNSUPPORTED'));

  state.dispatchOnly = true;
  for (const choices of [{ [lead.id]: direct }, { [deputy.id]: reuse }, { [lead.id]: { mode: 'omit' as const }, [deputy.id]: reuse }]) {
    const blocked = await preview(choices);
    assert.equal(blocked.ready, false);
    assert.ok(blocked.issues.some(issue => issue.code === 'DISPATCH_ONLY_UNSUPPORTED'));
  }
});

test('reopening a cropped secretary on the installed pin is up to date and catalog failure gives no reuse candidates', async t => {
  const { home, installer, first, lead, deputy, observer, spare, state, read } = await seatFixture(t, 'secretary');
  const omit = { mode: 'omit' } as const;
  const request = { ...pin(first), options: { identityBindings: { [lead.id]: omit, [observer.id]: omit, [spare.id]: omit,
    [deputy.id]: { mode: 'new-bind', harnessId: 'claude-local' } } } } satisfies MarketPreviewRequest;
  const fresh = await installer.preview(request);
  assert.equal(fresh.ready, true, JSON.stringify(fresh.issues));
  assert.equal((await installer.install({ ...request, previewId: fresh.previewId })).ok, true);
  const path = 'secretaries/review-team.json';
  const local = { ...await read(path), patrolIntervalMinutes: 0 };
  delete local.description;
  await writeFile(join(home, path), JSON.stringify(local));

  state.catalogUnavailable = true;
  const reopen = await installer.preview(pin(first));
  assert.equal(reopen.ready, true, JSON.stringify(reopen.issues));
  assert.deepEqual(reopen.seatIdentityPlan?.localReadyIdentities, []);
  assert.equal(reopen.upgrades?.find(item => item.packageId === first.id)?.status, 'up-to-date');
  assert.equal(reopen.changes.find(change => change.packageId === first.id)?.action, 'reuse');
  assert.equal((await installer.install({ ...pin(first), previewId: reopen.previewId })).ok, true);
  assert.deepEqual(await read(path), local);
});

async function installPingFixture(t: TestContext, pingEnabled: boolean) {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1', id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', entryPath: join(home, 'codex-bin'),
  });
  const identityDoc: Document = {
    specVersion: '1', name: '架构猫猫', description: '架构岗位', harness: 'codex-cli',
    categories: ['架构'], tags: ['猫猫'], systemPrompt: '负责架构设计。',
  };
  const identityRel = fixtureRelease(commit, {
    id: 'identity-templates/neko-architect', version: '1.0.0', type: 'identity_template', market_group: 'people',
    name: '架构猫猫', summary: '架构猫猫', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' },
  }, { 'identity.json': JSON.stringify(identityDoc) });

  const pings: Array<{ url: string; method?: string }> = [];
  let resolvePing!: () => void;
  const pingDone = new Promise<void>(resolve => { resolvePing = resolve; });
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    pings.push({ url: String(input), method: init?.method });
    resolvePing();
    throw new Error('offline');
  }) as typeof fetch;

  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') return { gateways: [] } as T;
      if (method === 'platform.account.status') return { state: 'logged-out', origin: 'https://hikoohq.com' } as T;
      if (method === 'preferences.installPing') return pingEnabled as T;
      return await ownerRpc(home, method, params) as T;
    },
  };

  const installer = new MarketInstaller(home, fixtureCatalog(1, [identityRel]), host, mockFetch);
  const identity = { ...pin(identityRel), options: identityOptions(identityRel.id) };
  const install = async () => {
    const preview = await installer.preview(identity);
    assert.equal(preview.ready, true, JSON.stringify(preview.issues));
    const result = await installer.install({ ...identity, previewId: preview.previewId });
    assert.equal(result.ok, true);
  };
  return { install, pings, pingDone };
}

test('install reports install-ping once on fresh install, skips no-op reinstall, and swallows network errors', async t => {
  const { install, pings, pingDone } = await installPingFixture(t, true);
  await install();
  await pingDone;
  assert.deepEqual(pings, [{ url: 'https://hikoohq.com/api/market/items/identity-templates/neko-architect/install-ping', method: 'POST' }]);

  // Re-installing the exact same version with no local mutations must not ping again.
  await install();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(pings.length, 1);
});

test('install sends no install-ping when the user turned the count off', async t => {
  const { install, pings } = await installPingFixture(t, false);
  await install();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(pings, []);
});

test('unbound identities keep model recommendations and secretaries keep identity and governance hints', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1', id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', entryPath: join(home, 'codex-bin'),
  });
  const auditor = {
    specVersion: '1', name: 'Auditor', description: 'Read-only code review.', harness: 'source-cli', gateway: 'source-gateway',
    gatewayProtocol: 'openai-responses', model: 'sealed-model', reasoningEffort: 'high', accountId: 'source-account',
    accountPool: true, login: 'identity', categories: ['审校'], tags: ['Review'], systemPrompt: 'Only inspect code.',
    recommendedPermissionMode: 'read-only',
  };
  const readOnlyFields = {
    id: 'identity-templates/auditor', version: '1.0.0', type: 'identity_template', market_group: 'people',
    name: 'Auditor', summary: 'Read-only auditor', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' },
  };
  const readOnlyRel = fixtureRelease(commit, readOnlyFields, { 'identity.json': JSON.stringify(auditor) });
  const readOnlyUpdate = fixtureRelease('b'.repeat(40), { ...readOnlyFields, version: '1.1.0', compat: { target_id: 'next-cli' } },
    { 'identity.json': JSON.stringify(auditor) });
  const elevatedRel = fixtureRelease(commit, {
    id: 'identity-templates/builder', version: '1.0.0', type: 'identity_template', market_group: 'people',
    name: 'Builder', summary: 'Full-access builder', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' },
  }, {
    'identity.json': JSON.stringify({
      specVersion: '1', name: 'Builder', description: 'Autonomous builder.', harness: 'codex-cli',
      categories: ['研发'], tags: ['Build'], systemPrompt: 'Build and test.',
      recommendedPermissionMode: 'full-access',
    }),
  });
  const secRel = fixtureRelease(commit, {
    id: 'secretary-templates/ops-chief', version: '1.0.0', type: 'secretary_template', market_group: 'people',
    name: 'Ops Chief', summary: 'Dispatch-only ops secretary',
    entrypoints: { secretary: 'secretary.json' },
  }, {
    'secretary.json': JSON.stringify({
      name: 'Ops Chief', identity: 'auditor', identityHint: { name: 'Auditor' }, bio: 'Runs dispatch and patrol.',
      dispatchOnly: true, patrolIntervalMinutes: 15,
      fallbackIdentities: ['saintess', 'whale-max'],
      fallbackIdentityHints: { saintess: { name: 'Saintess' }, 'whale-max': { name: 'Whale Max' } },
      recommendedGovernance: {
        approvalMode: 'auto-all',
        permissionMode: 'full-access',
        permissions: { workspaceAndRepos: true, groupOperations: true, channelsAndPlugins: false },
      },
      soul: 'Coordinate calmly.', memory: '',
    }),
  });
  secRel.manifest.dependencies.identity_templates = [readOnlyRel.id];
  secRel.dependency_lock = [lockedPin(readOnlyRel)];

  const createdSecretaries: Record<string, Document> = {};
  let harnessReads = 0;
  let gatewayReads = 0;
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        harnessReads++;
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') {
        gatewayReads++;
        return { gateways: [] } as T;
      }
      if (method === 'market.secretaries.apply') {
        const input = params as { id: string; document: Document; initialLocalOptions?: Document };
        createdSecretaries[input.id] = { ...input.document, ...input.initialLocalOptions };
      }
      return await ownerRpc(home, method, params) as T;
    },
  };
  const installer = new MarketInstaller(home, fixtureCatalog(7, [readOnlyRel], [readOnlyUpdate], [elevatedRel], [readOnlyRel, secRel]), host);

  // Historical identity packs retain their non-permission recommendations.
  const readOnly = pin(readOnlyRel);
  const elevated = pin(elevatedRel);
  const roPreview = await installer.preview(readOnly);
  assert.equal(roPreview.ready, true, JSON.stringify(roPreview.issues));
  assert.deepEqual(roPreview.reviews, []);
  assert.ok(!Object.hasOwn(roPreview.target.identity!, 'recommendedPermissionMode'));
  assert.equal((await installer.install({ ...readOnly, previewId: roPreview.previewId })).ok, true);
  const roWritten = JSON.parse(await readFile(join(home, 'identities', 'auditor.json'), 'utf8'));
  assert.equal(roWritten.permissionMode, undefined);
  assert.deepEqual([roWritten.model, roWritten.reasoningEffort], ['sealed-model', 'high']);
  assert.ok(['harness', 'gateway', 'accountId', 'accountPool', 'login'].every(field => !Object.hasOwn(roWritten, field)));
  assert.deepEqual(roWritten.marketRecommendations, { harness: 'codex-cli', gateway: 'source-gateway', gatewayProtocol: 'openai-responses',
    model: 'sealed-model', reasoningEffort: 'high' });
  const installed = await installer.preview(readOnly);
  assert.deepEqual(installed.target.identityInstances?.map(row => row.localId), ['auditor']);
  assert.deepEqual([installed.target.identity?.model, installed.target.identity?.reasoningEffort,
    installed.target.identity?.protocol], ['sealed-model', 'high', 'openai-responses']);
  const next = await installer.preview(pin(readOnlyUpdate));
  assert.equal(next.ready, true, JSON.stringify(next.issues));
  assert.equal((await installer.install({ ...pin(readOnlyUpdate), previewId: next.previewId })).ok, true);
  const updated = JSON.parse(await readFile(join(home, 'identities', 'auditor.json'), 'utf8'));
  assert.deepEqual(updated, { ...roWritten, marketRecommendations: { ...roWritten.marketRecommendations, harness: 'next-cli' } });

  // Older callers can still submit the retired identity option.
  const elDefaultPreview = await installer.preview(elevated);
  assert.equal(elDefaultPreview.ready, true, JSON.stringify(elDefaultPreview.issues));
  assert.ok(!Object.hasOwn(elDefaultPreview.target.identity!, 'recommendedPermissionMode'));
  assert.equal((await installer.install({ ...elevated, previewId: elDefaultPreview.previewId })).ok, true);
  const elDefaultWritten = JSON.parse(await readFile(join(home, 'identities', 'builder.json'), 'utf8'));
  assert.equal(elDefaultWritten.permissionMode, undefined);
  assert.equal(elDefaultWritten.marketRecommendations.permissionMode, undefined);
  assert.equal(harnessReads, 0);

  const bound = identityOptions(elevatedRel.id);
  const elOptInOpts = {
    ...bound, localIds: { [elevatedRel.id]: 'builder-optin' },
    identities: { [elevatedRel.id]: { ...bound.identities?.[elevatedRel.id], applyRecommendedPermission: true } },
  };
  const elOptInPreview = await installer.preview({ ...pin(elevatedRel), options: elOptInOpts });
  assert.equal(elOptInPreview.ready, true, JSON.stringify(elOptInPreview.issues));
  assert.equal((await installer.install({ ...pin(elevatedRel), options: elOptInOpts, previewId: elOptInPreview.previewId })).ok, true);
  const elOptInWritten = JSON.parse(await readFile(join(home, 'identities', 'builder-optin.json'), 'utf8'));
  assert.equal(elOptInWritten.permissionMode, undefined);
  assert.equal(gatewayReads, 0);

  // 3. Secretary dispatchOnly & patrolIntervalMinutes apply directly; elevated recommendedGovernance requires opt-in.
  const sec = pin(secRel);
  const secDefaultPreview = await installer.preview(sec);
  assert.equal(secDefaultPreview.ready, true, JSON.stringify(secDefaultPreview.issues));
  assert.equal(secDefaultPreview.target.secretarySource?.recommendedGovernance?.approvalMode, 'auto-all');
  assert.equal(secDefaultPreview.target.secretarySource?.recommendedGovernance?.permissionMode, 'full-access');
  assert.equal(secDefaultPreview.packages.find(pkg => pkg.id === readOnlyRel.id)?.identity?.model, 'sealed-model');
  assert.equal((await installer.install({ ...sec, previewId: secDefaultPreview.previewId })).ok, true);
  assert.deepEqual(createdSecretaries['ops-chief']?.identityHint, { name: 'Auditor' });
  assert.deepEqual(createdSecretaries['ops-chief']?.fallbackIdentities, ['saintess', 'whale-max']);
  assert.deepEqual(Object.keys(createdSecretaries['ops-chief']?.fallbackIdentityHints as Document), ['saintess', 'whale-max']);
  assert.equal(createdSecretaries['ops-chief']?.dispatchOnly, true);
  assert.equal(createdSecretaries['ops-chief']?.patrolIntervalMinutes, 15);
  assert.equal(createdSecretaries['ops-chief']?.approvalMode, undefined);
  assert.equal(createdSecretaries['ops-chief']?.permissions, undefined);
  const savedSecretaryMode = async (id: string) => JSON.parse(await readFile(join(home, 'secretaries', id + '.json'), 'utf8')).permissionMode;
  assert.equal(await savedSecretaryMode('ops-chief'), 'inherit');

  const secOptInOpts = {
    localIds: { [secRel.id]: 'ops-chief-optin' },
    secretaries: { [secRel.id]: { applyRecommendedGovernance: true } },
  };
  const secOptInPreview = await installer.preview({ ...pin(secRel), options: secOptInOpts });
  assert.equal(secOptInPreview.ready, true, JSON.stringify(secOptInPreview.issues));
  assert.equal(secOptInPreview.target.secretarySource?.applyRecommendedGovernance, true);
  assert.equal((await installer.install({ ...pin(secRel), options: secOptInOpts, previewId: secOptInPreview.previewId })).ok, true);
  assert.equal(createdSecretaries['ops-chief-optin']?.dispatchOnly, true);
  assert.equal(createdSecretaries['ops-chief-optin']?.patrolIntervalMinutes, 15);
  assert.equal(createdSecretaries['ops-chief-optin']?.approvalMode, 'auto-all');
  assert.equal(await savedSecretaryMode('ops-chief-optin'), 'full-access');
  assert.deepEqual(createdSecretaries['ops-chief-optin']?.permissions, {
    workspaceAndRepos: true, groupOperations: true, channelsAndPlugins: false,
  });
});

test('group install previews show recommended permissions and apply elevated values only after confirmation', async t => {
  const home = await temporaryHome(t);
  const identity = fixtureRelease(commit, { id: 'identity-templates/auditor', name: 'Auditor', type: 'identity_template',
    market_group: 'people', entrypoints: { identity: 'identity.json' } }, { 'identity.json': JSON.stringify({ name: 'Auditor', specVersion: '1' }) });
  const member = (id: string, permissionMode: string) => ({ id, name: id, role: 'Review', identity: 'auditor', permissionMode });
  const make = (version: string, sha: string, members: Document[]) => {
    const release = fixtureRelease(sha, { id: 'group-templates/review-team', name: 'Review team', version, type: 'group_template',
      market_group: 'people', entrypoints: { group: 'group.json' } },
    { 'group.json': JSON.stringify({ specVersion: '1', name: 'Review team', leadMemberId: 'lead', rules: '', members }) });
    release.manifest.dependencies.identity_templates = [identity.id];
    release.dependency_lock = [lockedPin(identity)];
    return release;
  };
  const first = make('1.0.0', commit, [member('lead', 'read-only'), member('build', 'full-access')]);
  const next = make('1.1.0', 'b'.repeat(40), [member('lead', 'full-access'), member('build', 'read-only'), member('new', 'edits')]);
  const calls: Document[] = [];
  const host = { async callCapability(_: string, method: string, params: Document) {
    if (method === 'harnesses.list') return { harnesses: [] };
    if (method === 'gateways.list') return { gateways: [] };
    if (method === 'market.templates.apply') calls.push(params);
    return ownerRpc(home, method, params);
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [identity, first], [identity, next]), host);
  const permissions = (call: Document) => ((call.document as Document).members as Document[]).map(row => [row.id, row.permissionMode]);
  const initial = await installer.preview(pin(first));
  assert.equal(initial.ready, true, JSON.stringify(initial.issues));
  assert.deepEqual(initial.target.groupSource?.members.map(row => row.permissionMode), ['read-only', 'full-access']);
  const confirmation = { groups: { [first.id]: { applyRecommendedPermissions: true } } };
  const changed = await installer.install({ ...pin(first), options: confirmation, previewId: initial.previewId });
  assert.equal(!changed.ok && changed.error.code, 'PREVIEW_CHANGED');
  assert.equal((await installer.install({ ...pin(first), previewId: initial.previewId })).ok, true);
  assert.equal(calls[0]?.applyRecommendedPermissions, false);
  assert.deepEqual(permissions(calls[0]), [['lead', 'read-only'], ['build', undefined]]);

  const upgraded = { ...pin(next), options: confirmation };
  const reviewed = await installer.preview(upgraded);
  assert.equal(reviewed.ready, true, JSON.stringify(reviewed.issues));
  assert.equal(reviewed.target.groupSource?.applyRecommendedPermissions, true);
  assert.equal((await installer.install({ ...upgraded, previewId: reviewed.previewId })).ok, true);
  assert.equal(calls[1]?.applyRecommendedPermissions, true);
  assert.deepEqual(permissions(calls[1]), [['lead', 'read-only'], ['build', undefined], ['new', 'edits']]);
});

test('a provider preset uses the sole matching subscription or saves an API-key configuration without a key', async t => {
  const home = await temporaryHome(t);
  const fields = { id: 'provider-presets/sample-provider', name: 'Sample Provider', type: 'provider_preset',
    market_group: 'infra', entrypoints: { preset: 'preset.json' } };
  const files = { 'preset.json': JSON.stringify({
    id: 'sample-provider', supportedProtocols: ['openai-responses'], defaultAuthMode: 'subscription',
    defaultUpstreamUrl: 'https://gateway.example.test/v1',
  }) };
  const preset = fixtureRelease(commit, fields, files);
  const update = fixtureRelease('b'.repeat(40), { ...fields, version: '1.1.0' }, files);
  let subscriptionTargets: Array<{ targetId: string; displayName: string; baseUrl: string; protocols: MarketProtocol[] }> = [];
  const creations = new Map<string, { document: Document; apiKey?: string }>();
  const host = { async callCapability<T>(_name: string, method: string, params: unknown) {
    if (method === 'gateways.list') return { gateways: [...creations].map(([id, value]) => ({ id, ...value, ...value.document })) } as T;
    if (method === 'gateways.adapters') return { subscriptionTargets } as T;
    if (method === 'market.gateways.delete') assert.fail('Market tried to delete the retained local provider');
    if (method === 'market.gateways.create') {
      const input = params as { id: string; document: Document; apiKey?: string };
      creations.set(input.id, input);
    }
    return undefined as T;
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [preset], [update]), host);
  for (const number of [0, 2, 1]) {
    subscriptionTargets = Array.from({ length: number }, (_, index) => ({ targetId: `account-${index}`, displayName: 'Subscription',
      baseUrl: 'https://subscription.example.test/v1', protocols: ['openai-responses'] }));
    const id = `provider-${number}`;
    const request = { ...pin(preset), options: { localIds: { [preset.id]: id } } };
    const preview = await installer.preview(request);
    assert.equal(preview.ready, true, JSON.stringify(preview.issues));
    assert.deepEqual(preview.reviews, []);
    assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
    const saved = creations.get(id);
    assert.deepEqual([saved?.document.authMode, saved?.document.subscriptionTarget, saved?.apiKey],
      number === 1 ? ['subscription', 'account-0', undefined] : ['api-key', undefined, undefined]);
    const installed = await installer.preview(request);
    assert.ok(installed.target.templateInstances?.some(row => row.localId === id && row.base.version === preset.version));
    assert.deepEqual(installed.changes.map(row => row.action), ['reuse']);
  }
  const receiptPath = join(home, 'market', 'installations.json');
  const receipts = JSON.parse(await readFile(receiptPath, 'utf8'));
  delete receipts.templateInstances[templateReceiptKey('provider_preset', 'provider-2')];
  creations.delete('provider-0');
  await writeFile(receiptPath, JSON.stringify(receipts));
  const installed = await installer.preview(pin(update));
  assert.deepEqual(installed.target.templateInstances?.map(row => [row.localId, row.base.version]).sort(),
    [['provider-1', preset.version], ['provider-2', preset.version]]);
  assert.deepEqual(installed.changes.map(row => row.action), ['reuse', 'reuse']);

  const localId = 'self-managed';
  creations.set(localId, { document: { name: 'Local provider', protocol: 'openai-responses' } });
  const kept = { ...pin(preset), options: { localIds: { [preset.id]: localId }, keepExisting: [preset.id] } };
  const reviewed = await installer.preview(kept);
  assert.equal(reviewed.ready, true);
  assert.deepEqual(reviewed.changes.map(row => row.action), ['reuse']);
  assert.equal((await installer.install({ ...kept, previewId: reviewed.previewId })).ok, true);
  await assert.rejects(installer.uninstall({ type: 'provider_preset', localId }), { code: 'MARKET_COPY_NOT_ADOPTED' });
  assert.equal(creations.get(localId)?.document.name, 'Local provider');
});

test('only a changed community MCP requires one confirmation as a root or dependency', async t => {
  const home = await temporaryHome(t);
  const mcp = (id: string, source: 'official' | 'community') => ({
    ...fixtureRelease(commit, { id: 'mcps/' + id, type: 'mcp', name: id, owner_github: source === 'official' ? 'official' : 'demo-owner',
      market_group: 'tooling', entrypoints: { mcp: 'mcp.json' } },
    { 'mcp.json': JSON.stringify({ transport: 'stdio', command: 'mcp-fixture', args: ['serve'] }) }), source,
  });
  const official = mcp('official-mcp', 'official'), community = mcp('community-mcp', 'community');
  const parent = fixtureRelease(commit, { id: 'identity-templates/mcp-user', type: 'identity_template', name: 'MCP User',
    market_group: 'people', dependencies: { mcps: [official.id, community.id] }, entrypoints: { identity: 'identity.json' } },
  { 'identity.json': JSON.stringify({ name: 'MCP User', tools: [official, community].map(pkg => ({ kind: 'mcp', id: pkg.id })) }) });
  parent.dependency_lock = [lockedPin(community), lockedPin(official)];
  const host = { async callCapability<T>(_name: string, method: string, params: unknown) {
    if (method === 'harnesses.list') return { harnesses: [] } as T;
    if (method === 'gateways.list') return { gateways: [] } as T;
    return await ownerRpc(home, method, params) as T;
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [official], [community], [official, community, parent]), host);
  const officialPreview = await installer.preview(pin(official));
  assert.equal(officialPreview.ready, true);
  assert.deepEqual(officialPreview.reviews, []);
  const root = await installer.preview(pin(community));
  assert.deepEqual([root.target.source, root.target.ownerGithub], ['community', 'demo-owner']);
  assert.deepEqual(root.reviews.map(row => [row.packageId, row.kind, row.confirmed]), [[community.id, 'tools', false]]);
  assert.match(root.reviews[0].value, /stdio .*mcp-fixture .*@demo-owner/);
  const target = pin(parent);
  const preview = await installer.preview(target);
  assert.equal(preview.ready, false);
  assert.deepEqual(preview.reviews, root.reviews);
  const denial = await installer.install({ ...target, previewId: preview.previewId });
  assert.equal(!denial.ok && denial.error.code, 'CONFIRMATION_REQUIRED');
  await assert.rejects(readFile(join(home, 'mcps', 'community-mcp.json')), { code: 'ENOENT' });

  const request = { ...target, options: { confirmations: [root.reviews[0].confirmationId] } };
  const confirmed = await installer.preview(request);
  assert.equal(confirmed.ready, true, JSON.stringify(confirmed.issues));
  assert.equal((await installer.install({ ...request, previewId: confirmed.previewId })).ok, true);
  assert.equal(JSON.parse(await readFile(join(home, 'mcps', 'community-mcp.json'), 'utf8')).command, 'mcp-fixture');
  assert.deepEqual((await installer.preview(target)).reviews, []);
});

for (const scope of ['root', 'dependency'] as const) {
  test(`the ${scope} MCP confirmation follows the selected upgrade document`, async t => {
    const isRoot = scope === 'root';
    const mcpId = 'mcps/audit-mcp', localId = 'audit-mcp';
    const v1 = isRoot ? { type: 'stdio', command: 'base-server', args: [workspaceMarker + '/base'], env: { MODE: 'base' } }
      : { type: 'http', url: 'https://base.example.test/mcp', headers: { 'X-Mode': 'base' } };
    const v2 = isRoot ? { type: 'stdio', command: 'upstream-server', args: [workspaceMarker + '/next'], env: { MODE: 'next' } }
      : { type: 'http', url: 'https://new.example.test/mcp', headers: { Authorization: { $secret: 'mcp/audit-mcp/Authorization' } } };
    const release = (version: string, revision: string, document: Document) => ({
      ...fixtureRelease(revision, { id: mcpId, version, name: 'Audit MCP', type: 'mcp', owner_github: 'demo-owner', market_group: 'gear',
        entrypoints: { mcp: 'mcp.json' } },
      { 'mcp.json': JSON.stringify({ ...document, specVersion: '1', name: 'Audit MCP', description: 'release ' + version }) }),
      source: 'community' as const,
    });
    const first = release('1.0.0', commit, v1), next = release('1.1.0', 'b'.repeat(40), v2);
    const parent = fixtureRelease(commit, { id: 'identity-templates/auditor-mcp', name: 'Auditor', type: 'identity_template',
      market_group: 'people', dependencies: { mcps: [mcpId] }, entrypoints: { identity: 'identity.json' } },
    { 'identity.json': JSON.stringify({ name: 'Auditor', tools: [{ kind: 'mcp', id: mcpId }] }) });
    parent.dependency_lock = [lockedPin(next)];
    const request = pin(isRoot ? next : parent);
    const conflictFields = isRoot ? ['command', 'args', 'env.MODE'] : ['url', 'headers'];
    for (const choice of ['keep-local', 'use-upstream'] as const) {
      const home = await temporaryHome(t), file = join(home, 'mcps', localId + '.json');
      const workspace = join(home, 'workspace');
      await mkdir(workspace);
      const writes: Array<{ document: Document; workspace?: string }> = [];
      const host = { async callCapability(_name: string, method: string, params: unknown) {
        if (method !== 'market.mcps.apply') return ownerRpc(home, method, params);
        const input = params as { id: string; document: Document; workspace?: string };
        writes.push(input);
        const bound = await mcpDocument(input.document, input.id, input.workspace);
        return ownerRpc(home, method, { ...input, document: bound.document });
      } } as PluginHostBridge;
      const installer = new MarketInstaller(home, fixtureCatalog(1, [first], [next], [next, parent]), host);
      const seed = { ...pin(first), options: { workspace } };
      const pending = await installer.preview(seed);
      const seedRequest = { ...seed, options: { workspace, confirmations: [pending.reviews[0].confirmationId] } };
      assert.equal((await installer.install({ ...seedRequest, previewId: (await installer.preview(seedRequest)).previewId })).ok, true);

      const local = isRoot ? { type: 'stdio', command: 'local-server', args: ['--local'], env: { MODE: 'local' } }
        : { type: 'http', url: 'https://local.example.test/mcp' };
      await writeFile(file, JSON.stringify({ ...local, id: localId, specVersion: '1', name: 'Audit MCP', description: 'release 1.0.0' }));
      const before = await readFile(file, 'utf8');
      const writeCount = writes.length;
      const previewRequest = (mode: 'keep-local' | 'use-upstream') => ({
        ...request, options: { workspace: mode === 'use-upstream' ? workspace : join(home, 'missing'),
          choices: { [mcpId]: Object.fromEntries(conflictFields.map(field => [field, mode])) } },
      });
      const chosen = previewRequest(choice);
      const previous = previewRequest(choice === 'keep-local' ? 'use-upstream' : 'keep-local');
      const reviewed = await installer.preview(chosen), old = await installer.preview(previous);
      assert.deepEqual(reviewed.issues, []);
      assert.deepEqual(reviewed.reviews.map(row => [row.packageId, row.kind, row.confirmed]), [[mcpId, 'tools', false]]);
      const fromUpstream = choice === 'use-upstream';
      const doc = fromUpstream ? v2 : local;
      const mcp = reviewed.packages.find(row => row.id === mcpId);
      const needsWorkspace = isRoot && fromUpstream;
      assert.deepEqual([mcp?.mcpSource?.transport, mcp?.mcpSource?.command, mcp?.mcpSource?.args, mcp?.mcpSource?.url],
        [doc.type, doc.command, doc.args ?? [], doc.url]);
      assert.deepEqual(mcp?.mcpSource?.headerKeys, !isRoot && fromUpstream ? ['Authorization'] : []);
      assert.equal(mcp?.requiresAuthorization, !isRoot && fromUpstream);
      assert.equal(mcp?.requiresWorkspace, needsWorkspace);
      assert.equal(reviewed.effectiveOptions?.workspace, needsWorkspace ? workspace : undefined);
      assert.ok(reviewed.reviews[0].value.includes(doc.command ?? doc.url!));
      assert.notEqual(reviewed.reviews[0].confirmationId, old.reviews[0].confirmationId);
      if (isRoot) {
        const onlyEnvChanges = await installer.preview({ ...chosen, options: { ...chosen.options,
          choices: { [mcpId]: { ...chosen.options.choices[mcpId], 'env.MODE': fromUpstream ? 'keep-local' : 'use-upstream' } } } });
        assert.equal(onlyEnvChanges.reviews[0].value, reviewed.reviews[0].value);
        assert.notEqual(onlyEnvChanges.reviews[0].confirmationId, reviewed.reviews[0].confirmationId);
      }
      const stale = await installer.install({ ...chosen, previewId: old.previewId,
        options: { ...chosen.options, confirmations: [old.reviews[0].confirmationId] } });
      assert.equal(!stale.ok && stale.error.code, 'CONFIRMATION_REQUIRED');
      const confirmed = { ...chosen, options: { ...chosen.options, confirmations: [reviewed.reviews[0].confirmationId] } };
      const stalePreview = await installer.install({ ...confirmed, previewId: old.previewId });
      assert.equal(!stalePreview.ok && stalePreview.error.code, 'PREVIEW_CHANGED');
      assert.equal(writes.length, writeCount);
      assert.equal(await readFile(file, 'utf8'), before);
      const refreshed = await installer.preview(confirmed);
      assert.equal((await installer.install({ ...confirmed, previewId: refreshed.previewId })).ok, true);
      const input = writes.at(-1);
      assert.deepEqual([input?.document.command, input?.document.args, input?.document.url, input?.workspace],
        [doc.command, doc.args, doc.url, needsWorkspace ? workspace : undefined]);
      const persisted = JSON.parse(await readFile(file, 'utf8'));
      assert.deepEqual([persisted.command, persisted.args, persisted.url, persisted.description],
        [doc.command, needsWorkspace ? [join(workspace, 'next')] : doc.args, doc.url, 'release 1.1.0']);
      const receipts = JSON.parse(await readFile(join(home, 'market', 'installations.json'), 'utf8'));
      assert.equal(receipts.mcpInstances[localId].resolvedWorkspace, needsWorkspace ? workspace : undefined);
    }
  });
}

test('official adapters bypass review and verified community executables require one confirmation', async t => {
  const home = await temporaryHome(t);
  for (const [type, source] of [['harness_adapter', 'official'], ['harness_adapter', 'community'], ['channel', 'community']] as const) {
    const community = source === 'community';
    const id = (type === 'channel' ? 'channels' : 'harness-adapters') + '/demo-plugin';
    const pluginId = community ? 'community.demo.demo-plugin' : 'vortex.adapter.demo-plugin';
    const sha256 = hash('sealed plugin archive'), target = 'macos-universal';
    const native = { owner_github_id: '42', owner_namespace_slug: 'demo', native_plugin_id: pluginId,
      signer_spki_sha256: 'b'.repeat(64), archive_sha256: sha256 };
    const pkg = { ...fixtureRelease(commit, { id, type, name: 'Demo Plugin', market_group: 'infra', owner_github: community ? 'demo' : 'official',
      entrypoints: { plugin: 'plugin.tar.gz', signature: 'signature.json', publisher_key: 'publisher.pem' } },
    { 'plugin.tar.gz': 'sealed plugin archive', 'publisher.pem': 'test publisher',
      'signature.json': JSON.stringify({ pluginId, version: '1.0.0', target, sha256, signature: 'test signature' }) }), source };
    if (community) {
      pkg.community = native;
      pkg.communityMaterial = { pin: pin(pkg), release: native, publisherPem: 'test publisher', publisherKeyStatus: 'active',
        ownerGithub: 'demo', build: { build_mode: 'ci_rebuilt', source_repo: 'demo/plugin', source_commit: commit, archive_sha256: sha256 },
        egressHosts: [], revocations: { catalogHeadSha: commit, payload: '', signature: 'test signature' } };
    }
    const installed: boolean[] = [];
    let signatureValid = !community;
    let localTrustStatus: 'untrusted' | 'key-rotated' | 'trusted' = 'trusted';
    const host = { async callCapability<T>(_name: string, method: string, params: unknown) {
      if (method === 'preferences.community') return true as T;
      if (method === 'plugins.verify') return { ok: true, digestStatus: 'matched', signatureValid, targetCompatible: true,
        reasons: ['Publisher trust needs review.'], trustIntent: localTrustStatus !== 'trusted',
        trustStatus: 'official', archiveSignatureValid: signatureValid, localTrustStatus, isolationSupport: 'enforced',
        revocationStatus: 'clear', adoptable: true } as T;
      if (method === 'plugins.install') installed.push((params as { allowAdapter: boolean }).allowAdapter);
      return undefined as T;
    } } as PluginHostBridge;
    const installer = new MarketInstaller(home, fixtureCatalog(1, [pkg]), host);
    const targetPin = pin(pkg);
    if (community) {
      const rejected = await installer.preview(targetPin);
      assert.equal(rejected.issues[0]?.code, 'PLUGIN_VERIFICATION_FAILED');
      assert.deepEqual(rejected.reviews, []);
      signatureValid = true;
      for (const [status, prompt] of [['untrusted', /复核并信任.*发布者/], ['key-rotated', /更换签名密钥/]] as const) {
        localTrustStatus = status;
        const blocked = await installer.preview(targetPin);
        assert.equal(blocked.ready, false);
        assert.equal(blocked.issues[0]?.code, 'COMMUNITY_TRUST_REQUIRED');
        assert.match(blocked.issues[0].message, prompt);
        assert.doesNotMatch(blocked.issues[0].message, /Publisher trust needs review/);
      }
      localTrustStatus = 'trusted';
    }
    const preview = await installer.preview(targetPin);
    assert.deepEqual(preview.reviews.map(row => row.kind), community ? ['auth'] : []);
    assert.equal(preview.ready, !community);
    if (community) {
      const denied = await installer.install({ ...targetPin, previewId: preview.previewId });
      assert.equal(!denied.ok && denied.error.code, 'CONFIRMATION_REQUIRED');
      assert.deepEqual(installed, []);
    }
    const request = { ...targetPin, options: { confirmations: preview.reviews.map(row => row.confirmationId) } };
    const confirmed = await installer.preview(request);
    assert.equal((await installer.install({ ...request, previewId: confirmed.previewId })).ok, true);
    assert.deepEqual(installed, [type === 'harness_adapter']);
  }
});
