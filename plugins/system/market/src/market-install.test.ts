import { strict as assert } from 'node:assert';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isVortexError, toJsonRpcError, type PluginHostBridge, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { writeResource, type Document } from '@hikoo-core/ai-scroll-spec';
import { hash, lockedPin, mcpDocument, templateReceiptKey, workspaceMarker, type MarketInstallOptions, type MarketInstallResult, type MarketPreview,
  type MarketProtocol, type VerifiedMarketPackage } from '@hikoo-plugins/system-shared';
import { MarketCatalog } from './market-catalog.js';
import { MarketInstaller } from './market-install.js';
import { marketCallerAccess, marketReadAccess } from './market-scope.js';
import { marketPlugin } from './plugin.js';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';

import { identityOptions, ownerRpc } from './testing/owners.js';

const commit = 'a'.repeat(40);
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

async function setupIdentityGroupFixture(t: TestContext) {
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
      return await ownerRpc(home, method, params) as T;
    },
  };
  const catalog = fixtureCatalog(5, [identityRel], [identityRel, groupRel]);
  const installer = new MarketInstaller(home, catalog, host);
  const identity = { ...pin(identityRel), options: identityOptions(identityRel.id) };
  return { home, identityRel, installer, savedGroups, savedHarnessRecommendations, identity, group: pin(groupRel) };
}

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

  // 1. read-only identity auto-applies without opt-in.
  const readOnly = pin(readOnlyRel);
  const elevated = pin(elevatedRel);
  const roPreview = await installer.preview(readOnly);
  assert.equal(roPreview.ready, true, JSON.stringify(roPreview.issues));
  assert.deepEqual(roPreview.reviews, []);
  assert.equal(roPreview.target.identity?.recommendedPermissionMode, 'read-only');
  assert.equal((await installer.install({ ...readOnly, previewId: roPreview.previewId })).ok, true);
  const roWritten = JSON.parse(await readFile(join(home, 'identities', 'auditor.json'), 'utf8'));
  assert.equal(roWritten.permissionMode, 'read-only');
  assert.deepEqual([roWritten.model, roWritten.reasoningEffort], ['sealed-model', 'high']);
  assert.ok(['harness', 'gateway', 'accountId', 'accountPool', 'login'].every(field => !Object.hasOwn(roWritten, field)));
  assert.deepEqual(roWritten.marketRecommendations, { harness: 'codex-cli', gateway: 'source-gateway', gatewayProtocol: 'openai-responses',
    model: 'sealed-model', reasoningEffort: 'high', permissionMode: 'read-only' });
  const installed = await installer.preview(readOnly);
  assert.deepEqual(installed.target.identityInstances?.map(row => row.localId), ['auditor']);
  assert.deepEqual([installed.target.identity?.model, installed.target.identity?.reasoningEffort, installed.target.identity?.recommendedPermissionMode,
    installed.target.identity?.protocol], ['sealed-model', 'high', 'read-only', 'openai-responses']);
  const next = await installer.preview(pin(readOnlyUpdate));
  assert.equal(next.ready, true, JSON.stringify(next.issues));
  assert.equal((await installer.install({ ...pin(readOnlyUpdate), previewId: next.previewId })).ok, true);
  const updated = JSON.parse(await readFile(join(home, 'identities', 'auditor.json'), 'utf8'));
  assert.deepEqual(updated, { ...roWritten, marketRecommendations: { ...roWritten.marketRecommendations, harness: 'next-cli' } });

  // 2. Elevated identity (full-access) is NOT written unless explicitly opted in.
  const elDefaultPreview = await installer.preview(elevated);
  assert.equal(elDefaultPreview.ready, true, JSON.stringify(elDefaultPreview.issues));
  assert.equal(elDefaultPreview.target.identity?.recommendedPermissionMode, 'full-access');
  assert.equal((await installer.install({ ...elevated, previewId: elDefaultPreview.previewId })).ok, true);
  const elDefaultWritten = JSON.parse(await readFile(join(home, 'identities', 'builder.json'), 'utf8'));
  assert.equal(elDefaultWritten.permissionMode, undefined);
  assert.equal(elDefaultWritten.marketRecommendations.permissionMode, 'full-access');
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
  assert.equal(elOptInWritten.permissionMode, 'full-access');

  // 3. Secretary dispatchOnly & patrolIntervalMinutes apply directly; elevated recommendedGovernance requires opt-in.
  const sec = pin(secRel);
  const secDefaultPreview = await installer.preview(sec);
  assert.equal(secDefaultPreview.ready, true, JSON.stringify(secDefaultPreview.issues));
  assert.equal(secDefaultPreview.target.secretarySource?.recommendedGovernance?.approvalMode, 'auto-all');
  assert.equal(secDefaultPreview.packages.find(pkg => pkg.id === readOnlyRel.id)?.identity?.model, 'sealed-model');
  assert.equal((await installer.install({ ...sec, previewId: secDefaultPreview.previewId })).ok, true);
  assert.equal(gatewayReads, 0);
  assert.deepEqual(createdSecretaries['ops-chief']?.identityHint, { name: 'Auditor' });
  assert.deepEqual(createdSecretaries['ops-chief']?.fallbackIdentities, ['saintess', 'whale-max']);
  assert.deepEqual(Object.keys(createdSecretaries['ops-chief']?.fallbackIdentityHints as Document), ['saintess', 'whale-max']);
  assert.equal(createdSecretaries['ops-chief']?.dispatchOnly, true);
  assert.equal(createdSecretaries['ops-chief']?.patrolIntervalMinutes, 15);
  assert.equal(createdSecretaries['ops-chief']?.approvalMode, undefined);
  assert.equal(createdSecretaries['ops-chief']?.permissions, undefined);

  const secOptInOpts = {
    localIds: { [secRel.id]: 'ops-chief-optin' },
    secretaries: { [secRel.id]: { applyRecommendedGovernance: true } },
  };
  const secOptInPreview = await installer.preview({ ...pin(secRel), options: secOptInOpts });
  assert.equal(secOptInPreview.ready, true, JSON.stringify(secOptInPreview.issues));
  assert.equal((await installer.install({ ...pin(secRel), options: secOptInOpts, previewId: secOptInPreview.previewId })).ok, true);
  assert.equal(createdSecretaries['ops-chief-optin']?.dispatchOnly, true);
  assert.equal(createdSecretaries['ops-chief-optin']?.patrolIntervalMinutes, 15);
  assert.equal(createdSecretaries['ops-chief-optin']?.approvalMode, 'auto-all');
  assert.deepEqual(createdSecretaries['ops-chief-optin']?.permissions, {
    workspaceAndRepos: true, groupOperations: true, channelsAndPlugins: false,
  });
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
