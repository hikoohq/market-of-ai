import { strict as assert } from 'node:assert';
import { mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { writeResource, type Document } from '@hikoo-core/ai-scroll-spec';
import { MarketIdentities } from './market-identity-lifecycle.js';
import { MarketInstaller } from './market-install.js';
import type { MarketPin } from '@hikoo-plugins/system-shared';
import { jsonFile } from '@hikoo-plugins/system-shared';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';

import { identityOptions, ownerRpc } from './testing/owners.js';

const id = 'identity-templates/architect-lead';
const first: Document = { specVersion: '1', name: 'Architecture', description: 'Review the system.', harness: 'codex-cli',
  categories: ['研发'], tags: ['Architecture'], systemPrompt: 'Define the baseline.', extra: { detail: 'fixture' } };

function release(minor: number, document: Document) {
  return fixtureRelease((minor + 1).toString(16).repeat(40), { id, version: `1.${minor}.0`, type: 'identity_template',
    market_group: 'people', name: document.name, summary: 'Design', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' } }, { 'identity.json': JSON.stringify(document) });
}

test('identity upgrade write details omit incompatible model changes and keep the saved values', async t => {
  const home = await temporaryHome(t);
  const firstRelease = release(0, { ...first, model: 'old-model', reasoningEffort: 'low' });
  const second = release(1, { ...first, model: 'new-model', reasoningEffort: 'high', description: 'Updated prompt guidance' });
  const requests: string[] = [];
  const host = { async callCapability(_: string, method: string, params: unknown) {
    requests.push(method);
    if (method === 'gateways.list') return { gateways: [{ id: 'model-gateway', name: 'Model Gateway', protocol: 'openai-responses',
      authMode: 'none', configConfirmed: true }] };
    if (method === 'harnesses.list') return {
      harnesses: [{ id: 'codex-cli', targetId: 'codex-cli', name: 'Codex', available: true }],
      adapters: [{ targetId: 'codex-cli', capabilities: { supportedModelProtocols: ['openai-responses'], reasoningEfforts: ['low'] } }],
    };
    if (method === 'gateways.canRunModel') return { status: (params as { modelId: string }).modelId === 'old-model' ? 'supported' : 'unsupported' };
    return ownerRpc(home, method, params);
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [firstRelease], [second]), host);
  const seed = { ...pin(firstRelease), options: { harnesses: identityOptions(id).harnesses,
    identities: { [id]: { supply: { mode: 'gateway' as const, gatewayId: 'model-gateway' } } } } };
  const fresh = await installer.preview(seed);
  assert.equal(fresh.ready, true, JSON.stringify(fresh.issues));
  assert.equal((await installer.install({ ...seed, previewId: fresh.previewId })).ok, true);

  requests.length = 0;
  const upgrade = { ...pin(second), options: { choices: {
    [id]: { model: 'use-upstream' as const, reasoningEffort: 'use-upstream' as const },
  } } };
  const preview = await installer.preview(upgrade);
  assert.equal(preview.ready, true, JSON.stringify(preview.issues));
  assert.deepEqual(preview.changes[0].fields, [{ path: 'description', before: first.description, after: 'Updated prompt guidance' }]);
  assert.equal(preview.upgrades?.[0]?.compatibility?.model?.status, 'unsupported');
  assert.equal(preview.upgrades?.[0]?.compatibility?.reasoningEffort?.status, 'unsupported');
  assert.ok(requests.includes('gateways.list') && !requests.includes('identities.references'));
  assert.equal((await installer.install({ ...upgrade, previewId: preview.previewId })).ok, true);
  const saved = JSON.parse(await readFile(join(home, 'identities', 'architect-lead.json'), 'utf8'));
  assert.deepEqual([saved.model, saved.reasoningEffort, saved.description], ['old-model', 'low', 'Updated prompt guidance']);
});

test('identity upgrades keep a compatible pair when a model change invalidates the retained effort', async t => {
  for (const [label, newEfforts, newEffort] of [
    ['model change only', ['high'], 'max'],
    ['explicitly keep the old effort', ['high'], 'high'],
    ['model without effort support', [], 'max'],
  ] as const) {
    await t.test(label, async t => {
      const home = await temporaryHome(t);
      const old = release(0, { ...first, model: 'expensive', reasoningEffort: 'max' });
      const next = release(1, { ...first, model: 'cheap', reasoningEffort: newEffort, description: 'New guidance' });
      const host = { async callCapability(_: string, method: string, params: unknown) {
        if (method === 'harnesses.list') return { harnesses: [{ id: 'codex-cli', targetId: 'codex-cli', available: true,
          capabilities: { reasoningEfforts: ['low', 'high', 'max'], modelOverride: true } }] };
        if (method === 'harnesses.listModels') return { models: [{ id: 'expensive', reasoningEfforts: ['max'] },
          { id: 'cheap', reasoningEfforts: newEfforts }] };
        return ownerRpc(home, method, params);
      } } as PluginHostBridge;
      const installer = new MarketInstaller(home, fixtureCatalog(1, [old], [next]), host);
      const seed = { ...pin(old), options: { harnesses: identityOptions(id).harnesses } };
      const fresh = await installer.preview(seed);
      assert.equal((await installer.install({ ...seed, previewId: fresh.previewId })).ok, true);

      const request = { ...pin(next), options: { choices: { [id]: { reasoningEffort: 'keep-local' as const } } } };
      const preview = await installer.preview(request);
      assert.equal(preview.ready, true, JSON.stringify(preview.issues));
      assert.deepEqual(preview.changes[0].fields.map(field => field.path), ['description']);
      const compatibility = preview.upgrades?.[0]?.compatibility;
      assert.equal(compatibility?.model?.retainedOldValue, true);
      assert.deepEqual(compatibility?.reasoningEffort?.supportedValues, newEfforts);
      if (newEffort === 'high') {
        const compatible = await installer.preview({ ...request, options: { choices: { [id]: { reasoningEffort: 'use-upstream' } } } });
        assert.equal(compatible.ready, true, JSON.stringify(compatible.issues));
        assert.deepEqual(Object.fromEntries(compatible.changes[0].fields.map(field => [field.path, field.after])),
          { description: 'New guidance', model: 'cheap', reasoningEffort: 'high' });
      }
      assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
      const saved = JSON.parse(await readFile(join(home, 'identities', 'architect-lead.json'), 'utf8'));
      assert.deepEqual([saved.model, saved.reasoningEffort, saved.description], ['expensive', 'max', 'New guidance']);
    });
  }
});

test('identity upgrades check the precise copy and current receipt, and export only selected public fields', async t => {
  const home = await temporaryHome(t);
  const firstRelease = release(0, { ...first, accountId: 'source-account', login: 'identity', permissionMode: 'full-access' });
  const second = release(1, { ...first, systemPrompt: 'Identify testable boundaries.', tags: ['Design'], permissionMode: 'edits' });
  let latest = firstRelease;
  let offline = false;
  const catalog = {
    ...fixtureCatalog(4, [firstRelease], [second]),
    list: async () => {
      if (offline) throw new Error('Catalog unavailable');
      return {
        schema_version: '1.1' as const, repo: 'hikoohq/market-of-ai' as const, catalog_revision: 4, head_sha: latest.commit_sha,
        taxonomy_sha: 'a'.repeat(16), item_count: 1, taxonomy: { version: '1', officialCategories: [], allowedLicenses: [] },
        items: [{ ...latest, ...latest.manifest, source: 'official' as const }], releases: [firstRelease, second], rollbacks: [],
      };
    },
    identityBase: async (target: MarketPin & { content_sha256: string }) => {
      const pkg = (await catalog.resolve(target)).packages[0];
      assert.equal(pkg.content_sha256, target.content_sha256);
      return pkg;
    },
  };
  const harnesses = ['home-codex', 'work-codex'].map(id => ({ id, name: id, available: true, targetId: 'codex-cli' }));
  const receipts = join(home, 'market', 'installations.json');
  let failReceipt = false, writes = 0;
  const host: PluginHostBridge = { async callCapability<T>(_capability: string, method: string, params: unknown) {
    if (method === 'gateways.list') return { gateways: [] } as T;
    if (method === 'harnesses.list') return { harnesses } as T;
    const result = await ownerRpc(home, method, params);
    if (method === 'market.identities.apply') {
      writes++;
      if (failReceipt) {
        await rename(receipts, receipts + '.backup');
        await mkdir(receipts);
      }
    }
    return result as T;
  },
    listCapabilities: () => [], listCapabilityProviders: () => [], emitEvent() {}, onEvent: () => () => {} };
  for (const { id, name, targetId } of harnesses)
    await writeResource(home, 'harness', id, { specVersion: '1', id, name, targetId, entryPath: join(home, 'fixture-cli') });
  const installer = new MarketInstaller(home, catalog, host);
  const lifecycle = new MarketIdentities(home, catalog, host);
  const path = (localId: string) => join(home, 'identities', localId + '.json');
  const requests = ['local-arch', 'other-arch'].map((localId, i) => ({ ...pin(firstRelease), options: {
    ...identityOptions(id, harnesses[i].id), localIds: { [id]: localId },
  } }));
  const install = async (request: typeof requests[number]) => {
    const preview = await installer.preview(request);
    assert.equal(preview.ready, true, JSON.stringify(preview.issues));
    assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
  };
  const empty = await installer.preview(pin(firstRelease));
  assert.equal(empty.ready, true);
  assert.deepEqual(empty.reviews, []);
  await assert.rejects(readFile(receipts), { code: 'ENOENT' });
  await assert.rejects(readFile(path('architect-lead')), { code: 'ENOENT' });
  await install(requests[0]);
  await writeResource(home, 'identity', 'self-made', { harness: 'work-codex', name: 'Existing reviewer', permissionMode: 'read-only' });
  const existing = { ...requests[1], options: { ...requests[1].options, localIds: { [id]: 'self-made' } } };
  const collision = (await installer.preview(existing)).changes[0];
  assert.deepEqual([collision.collision, collision.canKeepExisting, collision.suggestedLocalId, collision.confirmationId],
    [true, true, 'self-made-2', undefined]);
  await install({ ...existing, options: { ...existing.options, keepExisting: [id] } });
  assert.equal(JSON.parse(await readFile(path('self-made'), 'utf8')).name, 'Existing reviewer');
  await install(requests[1]);
  const updates = async (refresh = false) => (await installer.adopted(refresh)).copies.filter(copy => copy.update);
  assert.deepEqual(await updates(), []);
  latest = second;
  assert.deepEqual((await updates(true)).map(copy => [copy.localId, copy.base, copy.update]),
    ['local-arch', 'other-arch'].map(localId => [localId, pin(firstRelease), pin(second)]));
  offline = true;
  const cachedCopies = await installer.adopted(true);
  assert.equal(cachedCopies.catalogUnavailable, true);
  assert.deepEqual(cachedCopies.copies.map(copy => [copy.localId, copy.base.version, copy.update]),
    [['local-arch', '1.0.0', undefined], ['other-arch', '1.0.0', undefined]]);
  offline = false;
  assert.equal((await installer.preview(pin(firstRelease))).issues[0].code, 'MARKET_COPY_REQUIRED');
  assert.deepEqual((await lifecycle.contributionPreview('local-arch')).changes, []);
  const sibling = await readFile(path('other-arch'));
  const originalLocal = JSON.parse(await readFile(path('local-arch'), 'utf8'));
  assert.equal(originalLocal.harness, 'home-codex');
  assert.deepEqual([originalLocal.accountId, originalLocal.login, originalLocal.permissionMode], [undefined, undefined, undefined]);
  assert.deepEqual([originalLocal.tags, originalLocal.categories, originalLocal.userTags],
    [first.tags, first.categories, undefined]);
  const adopted = JSON.parse(sibling.toString());
  assert.deepEqual([adopted.name, adopted.harness, adopted.permissionMode], [first.name, 'work-codex', undefined]);

  const changed = { ...originalLocal, systemPrompt: 'Write acceptance cases with the team.', model: 'local-model',
    accountId: 'local-account', permissionMode: 'read-only', extra: { ...originalLocal.extra, token: 'private-fixture-token' } };
  await writeFile(path('local-arch'), jsonFile(changed).bytes);
  await install(requests[0]);
  const reinstalled = JSON.parse(await readFile(path('local-arch'), 'utf8'));
  assert.deepEqual([reinstalled.accountId, reinstalled.permissionMode], ['local-account', 'read-only']);
  const target = { ...pin(second), options: { localIds: { [id]: 'local-arch' } } };
  const preview = await installer.preview(target);
  const fields = preview.upgrades?.[0].fields ?? [];
  assert.ok(!fields.some(field => field.path === 'permissionMode'));
  assert.equal(fields.find(field => field.path === 'extra.token')?.local, '已配置');
  assert.doesNotMatch(JSON.stringify(preview), /private-fixture-token/);
  const conflict = fields.find(field => field.path === 'systemPrompt');
  assert.equal(conflict?.kind, 'conflict');
  const unresolved = await installer.install({ ...target, previewId: preview.previewId });
  assert.equal(!unresolved.ok && unresolved.error.code, 'MARKET_CHOICE_REQUIRED');
  const selectedRequest = { ...target, options: { ...target.options, choices: { [id]: { [conflict!.id]: 'keep-local' as const } } } };
  const selectedPreview = await installer.preview(selectedRequest);
  const changedChoice = await installer.install({ ...target, previewId: selectedPreview.previewId,
    options: { ...target.options, choices: { [id]: { [conflict!.id]: 'use-upstream' } } } });
  assert.equal(!changedChoice.ok && changedChoice.error.code, 'PREVIEW_CHANGED');
  const edited = { ...changed, name: 'My architecture lead' };
  await writeFile(path('local-arch'), jsonFile(edited).bytes);
  const receiptBefore = await readFile(receipts);
  const stale = await installer.install({ ...selectedRequest, previewId: selectedPreview.previewId });
  assert.equal(!stale.ok && stale.error.code, 'PREVIEW_CHANGED');
  assert.deepEqual(await readFile(receipts), receiptBefore);
  assert.deepEqual(await readFile(path('local-arch')), jsonFile(edited).bytes);
  const updated = await installer.preview(selectedRequest);
  failReceipt = true;
  const failed = await installer.install({ ...selectedRequest, previewId: updated.previewId });
  assert.equal(!failed.ok && failed.error.code, 'RECEIPT_COMMIT_FAILED');
  failReceipt = false;
  await rmdir(receipts);
  await rename(receipts + '.backup', receipts);
  const retry = await installer.preview(selectedRequest);
  assert.deepEqual([retry.ready, retry.upgrades?.[0]?.status], [true, 'fast-forward']);
  assert.deepEqual(await readFile(receipts), receiptBefore);
  const writesBeforeRetry = writes;
  assert.equal((await installer.install({ ...selectedRequest, previewId: retry.previewId })).ok, true);
  assert.equal(writes, writesBeforeRetry);
  assert.equal(JSON.parse(await readFile(receipts, 'utf8')).identityInstances['local-arch'].base.version, second.version);
  const merged = JSON.parse(await readFile(path('local-arch'), 'utf8'));
  const { permissionMode: _legacyPermission, ...editedWithoutPermission } = edited;
  assert.deepEqual(merged, { ...editedWithoutPermission, tags: ['Design'] });
  assert.deepEqual(await readFile(path('other-arch')), sibling);
  assert.deepEqual((await updates()).map(copy => copy.localId), ['other-arch']);
  const after = { ...merged, systemPrompt: 'Private note in /Users/qa/private-input' };
  delete after.description;
  await writeFile(path('local-arch'), jsonFile(after).bytes);
  const selected = await lifecycle.contributionPreview('local-arch');
  const description = selected.changes.find(row => row.path[0] === 'description')!;
  const privatePrompt = selected.changes.find(row => row.path[0] === 'systemPrompt')!;
  assert.equal(privatePrompt.selectable, false);
  assert.doesNotMatch(JSON.stringify(selected), /private-input|local-account|local-model|home-codex/);
  await assert.rejects(lifecycle.contributionExport('local-arch', selected.previewId, [privatePrompt.id]), { code: 'IDENTITY_EXPORT_UNSAFE' });
  const result = await lifecycle.contributionExport('local-arch', selected.previewId, [description.id]);
  assert.deepEqual(result, { schema: 'hikoo-identity-contribution-v1', market_id: id, local_id: 'local-arch',
    base: { version: second.version, commit: second.commit_sha, content_sha256: second.content_sha256 },
    changes: [{ path: ['description'], before: 'Review the system.', after: null }] });

  assert.deepEqual(await installer.forget('identity_template', 'local-arch'), { removed: true });
  assert.deepEqual(await installer.forget('identity_template', 'local-arch'), { removed: false });
  assert.deepEqual(await readFile(path('local-arch')), jsonFile(after).bytes);
  const forgotten = await readFile(receipts, 'utf8');
  assert.equal(JSON.parse(forgotten).packages[id], undefined);
  await rm(path('other-arch'));
  assert.deepEqual((await installer.preview(requests[1])).target.identityInstances, []);
  assert.equal(await readFile(receipts, 'utf8'), forgotten);
  assert.deepEqual(await installer.adopted(), { copies: [] });
  assert.deepEqual(JSON.parse(await readFile(receipts, 'utf8')).identityInstances, {});
});
