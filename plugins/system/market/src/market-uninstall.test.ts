import { strict as assert } from 'node:assert';
import { mkdir, readFile, rename, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { failedPrecondition, notFound, notSupported, unavailable, type PluginHostBridge, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import { writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { receiptPath, receiptState, templateReceiptKey, type Installations, type MarketResourceRef } from '@hikoo-plugins/system-shared';
import { marketPlugin } from './plugin.js';
import { MarketInstaller } from './market-install.js';
import { temporaryHome } from './testing/home.js';

const marketUi = { callerKind: 'ui', callerId: 'hikoo.market' } satisfies RpcCallContext;
const host = { callerKind: 'host', callerId: 'host' } satisfies RpcCallContext;
const localId = 'adopted';
const receipt = (...targets: MarketResourceRef[]) => ({ version: '1.0.0', commit: 'a'.repeat(40), content_sha256: 'b'.repeat(64), targets });
type CapabilityCall = Parameters<PluginHostBridge['callCapability']>;

async function fixture(t: TestContext, seed: Installations | Installations['packages'], owner: (...args: CapabilityCall) => unknown) {
  const home = await temporaryHome(t), file = receiptPath(home);
  // Existing installations may still store the receipts without the per-copy tables.
  await writeJsonAtomic(file, seed);
  const instance = await marketPlugin.activate({
    pluginId: marketPlugin.manifest.id, homeDir: home, dataDir: home, configDir: home, cacheDir: home,
    host: {
      listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
      async callCapability<T>(...args: CapabilityCall) { return await owner(...args) as T; },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  t.after(() => instance.dispose?.());
  return { home, file, methods: instance.methods!,
    read: async () => receiptState({ kind: 'file', bytes: await readFile(file), mode: 0o600 }) };
}

test('market preserves receipts when an owner is offline and prunes only explicit false', async t => {
  const id = 'skills/notes', kept = 'kept-copy';
  let mode = 'offline';
  const { methods, read } = await fixture(t, { [id]: receipt({ kind: 'skill', id: localId }, { kind: 'skill', id: kept }) }, (_, method, params) => {
    if (method === 'market.skills.exists') {
      assert.deepEqual(params, { ids: [localId, kept] });
      if (mode === 'offline') throw unavailable('owner unavailable');
      if (mode === 'legacy') throw notSupported('legacy owner');
      return { exists: { [localId]: false } };
    }
    assert.equal(mode, 'legacy');
    assert.equal(method, 'market.skills.export');
    return { exists: undefined };
  });
  const adopted = () => methods['market.adopted.list']({}, marketUi);
  assert.deepEqual(await adopted(), { copies: [] });
  assert.equal(Object.keys((await read()).skillInstances).length, 2);
  mode = 'legacy';
  assert.deepEqual(await adopted(), { copies: [] });
  assert.equal(Object.keys((await read()).skillInstances).length, 2);
  mode = 'online';
  assert.deepEqual(await adopted(), { copies: [] });
  assert.deepEqual(Object.keys((await read()).skillInstances), [kept]);
});

test('catalog and adopted list share a batch of Skill existence checks while the receipt is unchanged', async t => {
  const home = await temporaryHome(t), id = 'skills/notes';
  const receipts = receiptPath(home), ids = ['first-copy', 'second-copy', 'third-copy'];
  await writeJsonAtomic(receipts, { [id]: receipt(...ids.map(id => ({ kind: 'skill', id }) as const)) });
  let notifyOwner!: () => void, releaseOwner!: () => void;
  const enteredOwner = new Promise<void>(resolve => { notifyOwner = resolve; });
  const waiting = new Promise<void>(resolve => { releaseOwner = resolve; });
  let ownerCalls = 0;
  const bridge = { async callCapability(_capability: string, method: string, params: unknown) {
    assert.equal(method, 'market.skills.exists');
    assert.deepEqual(params, { ids });
    ownerCalls++;
    notifyOwner();
    await waiting;
    return { exists: Object.fromEntries(ids.map(id => [id, true])) };
  } } as unknown as PluginHostBridge;
  const catalog = { async list() { return { items: [], releases: [], rollbacks: [] }; } } as unknown as ConstructorParameters<typeof MarketInstaller>[1];
  const installer = new MarketInstaller(home, catalog, bridge);
  let beforeJoin!: () => void, scans = 0;
  const joined = new Promise<void>(resolve => { beforeJoin = resolve; });
  const scan = installer['scanAdopted'].bind(installer);
  t.mock.method(installer as unknown as { scanAdopted: typeof scan }, 'scanAdopted', (state: Installations) => {
    if (++scans === 2) beforeJoin();
    return scan(state);
  });
  const browsing = installer.list();
  await enteredOwner;
  const adopted = installer.adopted();
  await joined;
  releaseOwner();
  const [, list] = await Promise.all([browsing, adopted]);
  assert.deepEqual(list.copies.map(copy => copy.localId), ids);
  assert.equal(ownerCalls, 1);
  t.diagnostic(`two concurrent views, three adopted Skills: ${ownerCalls} batch RPC and 0 Skill exports`);
});

test('market.uninstall dispatches all six resource types and persists only successful removals', async t => {
  const routes = [
    ['skill', 'skills/notes', 'skill', 'tooling', 'market.skills.delete'],
    ['mcp', 'mcps/notes', 'mcp', 'tooling', 'market.mcp.delete'],
    ['identity_template', 'identity-templates/notes', 'identity', 'hikoo.core', 'identities.remove'],
    ['group_template', 'group-templates/notes', 'group-template', 'groups', 'market.templates.delete'],
    ['secretary_template', 'secretary-templates/notes', 'secretary', 'groups', 'market.secretaries.delete'],
    ['provider_preset', 'provider-presets/notes', 'gateway', 'gateway', 'market.gateways.delete'],
  ] as const;
  const packages = Object.fromEntries(routes.map(([, id, kind]) => [id, receipt({ kind, id: localId })]));
  const otherGateway = { kind: 'gateway', id: 'other-copy' } as const;
  packages['provider-presets/notes'].targets.push(otherGateway);
  const calls: CapabilityCall[] = [];
  const providerBlocked = failedPrecondition('Provider is still in use', { code: 'GATEWAY_IN_USE' });
  let blocked = true;
  const { methods, read } = await fixture(t, packages, (...args) => {
    calls.push(args);
    if (args[1] === 'market.gateways.delete' && blocked) throw providerBlocked;
    return args[0] === 'tooling' ? true : { removed: true };
  });
  const uninstall = methods['market.uninstall'];
  const skillUi = { callerKind: 'ui', callerId: 'hikoo.hand-of-ai', marketCaller: { page: 'skill', document: 'skill-bookmark' } } as const;
  await assert.rejects(async () => uninstall({ type: 'mcp', localId }, skillUi), { code: 'FORBIDDEN' });
  await assert.rejects(async () => uninstall({ type: 'skill', localId: '../notes' }, marketUi), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(async () => uninstall({ type: 'provider_preset', localId: 'local-only' }, marketUi), {
    code: 'FAILED_PRECONDITION', details: { code: 'MARKET_COPY_NOT_ADOPTED' },
  });
  assert.deepEqual(calls, []);

  for (const [type, id, , capability, method] of routes) {
    if (type === 'provider_preset') {
      await assert.rejects(async () => uninstall({ type, localId }, marketUi), error => error === providerBlocked);
      assert.deepEqual((await read()).packages[id], packages[id]);
      blocked = false;
    }
    const identity = type === 'identity_template';
    const result = await uninstall({ type, localId, ...(identity ? { removeBrowsers: true } : {}) }, type === 'skill' ? skillUi : marketUi);
    assert.deepEqual(result, { type, localId, removed: true, dataPreserved: !identity });
    assert.deepEqual(calls.at(-1), identity
      ? [capability, method, { identity: localId, removeBrowsers: true }, { pluginId: 'vortex.core' }]
      : [capability, method, { id: localId }]);
    const state = await read();
    assert.deepEqual(state.packages[id], type === 'provider_preset' ? receipt(otherGateway) : undefined);
    const copy = type === 'skill' ? state.skillInstances[localId] : type === 'mcp' ? state.mcpInstances[localId]
      : identity ? state.identityInstances[localId] : state.templateInstances[templateReceiptKey(type, localId)];
    assert.equal(copy, undefined);
  }
});

test('W18-D4-04 a tool in use retains its market receipt', async t => {
  const blocked = failedPrecondition('Release the combination first.', { code: 'TOOL_IN_USE' });
  const { methods, read } = await fixture(t, { 'skills/notes': receipt({ kind: 'skill', id: localId }) }, () => { throw blocked; });
  await assert.rejects(async () => methods['market.uninstall']({ type: 'skill', localId }, marketUi), error => error === blocked);
  assert.ok((await read()).skillInstances[localId]);
});

test('a valid per-copy receipt permits an already-missing Skill to converge', async t => {
  const state = receiptState(undefined);
  const { targets: _targets, ...base } = receipt();
  state.skillInstances[localId] = { localId, marketId: 'skills/notes', base };
  state.mcpInstances[localId] = { localId, marketId: 'skills/notes', base };
  const { methods, read } = await fixture(t, state, (capability, method, params) => {
    assert.deepEqual([capability, method, params], ['tooling', 'market.skills.delete', { id: localId }]);
    return false;
  });
  await assert.rejects(async () => methods['market.uninstall']({ type: 'mcp', localId }, marketUi), {
    code: 'FAILED_PRECONDITION', details: { code: 'MARKET_COPY_NOT_ADOPTED' },
  });
  assert.deepEqual(await methods['market.uninstall']({ type: 'skill', localId }, marketUi), {
    removed: true, type: 'skill', localId, dataPreserved: true, alreadyMissing: true,
  });
  assert.equal((await read()).skillInstances[localId], undefined);
});

test('a NOT_FOUND error converges only when the owner read confirms the copy is missing', async t => {
  const id = 'identity-templates/notes';
  const missing = notFound('Identity not found.');
  let exists = true;
  const { methods, read } = await fixture(t, { [id]: receipt({ kind: 'identity', id: localId }) }, (capability, method, params) => {
    if (method === 'market.secretaries.assertIdentityUnused') return true;
    if (method === 'identities.remove') throw missing;
    assert.deepEqual([capability, method, params], ['identities', 'market.identities.exists', { ids: [localId] }]);
    return { exists: { [localId]: exists } };
  });
  const params = { type: 'identity_template', localId, removeBrowsers: true };
  await assert.rejects(async () => methods['market.uninstall'](params, marketUi), error => error === missing);
  assert.ok((await read()).identityInstances[localId]);
  exists = false;
  assert.deepEqual(await methods['market.uninstall'](params, marketUi), {
    removed: true, type: 'identity_template', localId, dataPreserved: true, alreadyMissing: true,
  });
  assert.equal((await read()).identityInstances[localId], undefined);
});

test('a post-delete receipt write failure reports pending cleanup; refresh converges without another delete', async t => {
  const id = 'skills/notes';
  let deletes = 0;
  const { file, methods, read } = await fixture(t, { [id]: receipt({ kind: 'skill', id: localId }) }, async (_capability, method) => {
    if (method === 'market.skills.exists') return { exists: { [localId]: deletes === 0 } };
    assert.equal(method, 'market.skills.delete');
    deletes++;
    await rename(file, file + '.backup');
    await mkdir(file);
    return true;
  });
  assert.deepEqual(await methods['market.uninstall']({ type: 'skill', localId }, marketUi), {
    removed: true, type: 'skill', localId, dataPreserved: true, receiptPending: true,
  });
  await rmdir(file);
  await rename(file + '.backup', file);
  assert.ok((await read()).skillInstances[localId]);
  assert.deepEqual(await methods['market.adopted.list']({}, marketUi), { copies: [] });
  assert.equal((await read()).skillInstances[localId], undefined);
  assert.equal(deletes, 1);
});

test('native deletion cleanup preserves receipts for recreated resources and allows explicit UI unlink', async t => {
  const id = 'identity-templates/notes';
  let exists = true;
  const { methods, read } = await fixture(t, { [id]: receipt({ kind: 'identity', id: localId }) }, (capability, method, params) => {
    assert.deepEqual([capability, method, params], ['identities', 'market.identities.exists', { ids: [localId] }]);
    return { exists: { [localId]: exists } };
  });
  const forget = methods['market.adopted.forget'];
  const params = { type: 'identity_template', localId };
  const caller = { callerKind: 'plugin', callerId: 'hikoo.path-of-ai', callerPrivileges: ['identity-auth'] } as const;
  assert.deepEqual(await forget(params, caller), { removed: false });
  assert.deepEqual((await read()).packages[id], receipt({ kind: 'identity', id: localId }));
  exists = false;
  assert.deepEqual(await forget(params, caller), { removed: true });
  assert.equal((await read()).identityInstances[localId], undefined);

  const explicit = await fixture(t, { [id]: receipt({ kind: 'identity', id: localId }) }, () => assert.fail('Explicit unlink called owner'));
  assert.deepEqual(await explicit.methods['market.adopted.forget'](params, marketUi), { removed: true });
});

test('late plugin receipt cleanup preserves a reinstalled release and only removes absent plugin targets', async t => {
  const pluginId = 'hikoo.channel-example';
  const target = { kind: 'plugin', id: pluginId } as const;
  const retained = { kind: 'plugin', id: 'hikoo.channel-other' } as const;
  const { home, file, methods, read } = await fixture(t, {
    'channels/example': receipt(target),
    'channels/example-alias': receipt(target, retained),
  }, () => assert.fail('Deleting a plugin receipt called the owner'));
  const forgetPlugin = methods['market.adopted.forgetPlugin'];
  const foreign = { callerKind: 'ui', callerId: 'hikoo.as-ai-has-written' } as const;
  await assert.rejects(async () => forgetPlugin({ pluginId }, foreign), { code: 'FORBIDDEN' });
  await assert.rejects(async () => forgetPlugin({ pluginId: '../example' }, host), { code: 'INVALID_ARGUMENT' });

  const registry = join(home, 'registry.json');
  const initial = { version: '1.0.0', target: 'node', sha256: 'b'.repeat(64) };
  const reinstalled = { version: '1.1.0', target: 'node', sha256: 'd'.repeat(64) };
  await writeJsonAtomic(registry, { [pluginId]: { activeVersion: initial.version, activeTarget: initial.target, versions: [initial] } });
  await writeJsonAtomic(registry, {});
  const state = await read();
  state.packages['channels/example'] = { ...receipt(target), version: reinstalled.version, commit: 'c'.repeat(40) };
  await writeJsonAtomic(registry, { [pluginId]: { activeVersion: reinstalled.version, activeTarget: reinstalled.target, versions: [reinstalled], enabled: false } });
  await writeJsonAtomic(file, state);
  assert.deepEqual(await forgetPlugin({ pluginId }, host), { removed: false });
  assert.deepEqual((await read()).packages, state.packages);

  await writeJsonAtomic(registry, {});
  assert.deepEqual(await forgetPlugin({ pluginId }, host), { removed: true });
  assert.deepEqual((await read()).packages, { 'channels/example-alias': receipt(retained) });
  assert.deepEqual(await forgetPlugin({ pluginId }, marketUi), { removed: false });
});

test('secretary uninstall passes through optional unboundChannels when returned by owner', async t => {
  const unboundChannels = [
    { pluginId: 'hikoo.channel-telegram', accountId: 'ops-bot', label: 'Ops Bot', reassignedToSecretaryId: 'chief' },
    { pluginId: 'hikoo.channel-discord', accountId: 'alerts', reassignedToSecretaryId: null },
  ];
  const { methods } = await fixture(t, {
    'secretary-templates/ops': receipt({ kind: 'secretary', id: localId }),
  }, (_capability, method) => {
    assert.equal(method, 'market.secretaries.delete');
    return { deleted: true, unboundChannels };
  });
  assert.deepEqual(await methods['market.uninstall']({ type: 'secretary_template', localId }, marketUi), {
    removed: true,
    type: 'secretary_template',
    localId,
    dataPreserved: true,
    unboundChannels,
  });
});

test('market retains the identity and its receipt when a secretary references it', async t => {
  const blocked = failedPrecondition('In use', { code: 'SECRETARY_IDENTITY_IN_USE' });
  const { methods, read } = await fixture(t, { 'identity-templates/notes': receipt({ kind: 'identity', id: localId }) },
    (capability, method, input) => {
      assert.deepEqual([capability, method, input], ['groups', 'market.secretaries.assertIdentityUnused', { id: localId }]);
      throw blocked;
    });
  const before = await read();
  await assert.rejects(async () => methods['market.uninstall']({ type: 'identity_template', localId }, marketUi), blocked);
  assert.deepEqual(await read(), before);
});
