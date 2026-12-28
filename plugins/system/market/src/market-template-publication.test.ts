import * as assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { validateGateway, writeResource, type Document } from '@hikoo-core/ai-scroll-spec';
import { MarketIdentityPublication } from './market-identity-publication.js';
import { writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { receiptPath, templateReceipt, templateReceiptKey, validPublicAvatarUrl, validTemplateField,
  type TemplateContribution, type TemplateContributionPreview, type TemplateType, type VerifiedMarketPackage } from '@hikoo-plugins/system-shared';
import { MarketCatalog } from './market-catalog.js';
import { MarketInstaller } from './market-install.js';
import { MarketTemplatePublication, type TemplatePublicationForm } from './market-template-publication.js';
import { MarketTemplates } from './market-template-lifecycle.js';
import { marketPlugin } from './plugin.js';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';
import { temporaryHome } from './testing/home.js';
import { writeIntakeResponseFixture } from './testing/publication.js';

const origin = 'https://market.example.test';
const avatarPath = (asset: string) => `/api/market/avatars/${asset.repeat(64)}.png`;
const hosted = (asset: string) => origin + avatarPath(asset);
const photo = 'avatar://photo.png';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const dataUri = `data:image/png;base64,${png}`;
const dependencies = ['identity-templates/reviewer'];
const localId = 'team-draft';
const seat = (id: string) => ({ id, name: id, role: 'Review', identity: 'reviewer' });
const group = { name: 'Team', description: 'Coordinates reviews across contributors.', leadMemberId: 'lead', rules: 'Review changes.' };
type GroupForm = Extract<TemplatePublicationForm, { type: 'group_template' }>;

function groupForm(fields: Partial<GroupForm['fields']> = {}): GroupForm {
  return { type: 'group_template', slug: localId, name: group.name, summary: group.description, license: 'MIT', categories: [],
    fields: { tags: [], leadMemberId: group.leadMemberId, rules: group.rules, members: [seat('lead')], ...fields } };
}

async function fixture(t: TestContext, type: TemplateType = 'group_template', base?: VerifiedMarketPackage) {
  const home = await temporaryHome(t);
  const publishedIdentities = base?.manifest.dependencies.identity_templates ?? dependencies;
  const state: { native?: Document; exportError?: Error; uploadUrl: string; origin: string } = { uploadUrl: hosted('a'), origin };
  const exports: string[] = [];
  const uploads: unknown[] = [];
  const previews: Array<{ slug: string; template: Document; template_selection?: TemplateContribution }> = [];
  const host = { async callCapability(_: string, method: string, params: unknown) {
    if (method === 'platform.account.status') return { origin: state.origin, state: 'logged-in', user: { id: 'author' } };
    if (method === 'market.templates.export' || method === 'market.secretaries.export') {
      exports.push(method);
      if (state.exportError) throw state.exportError;
      return { exists: !!state.native, document: state.native, revision: 'native-revision' };
    }
    assert.equal(method, 'platform.account.request');
    const { endpoint, body, bodyFile, responseFile } = params as {
      endpoint: string; body?: { data_uri: string }; bodyFile?: string; responseFile?: string;
    };
    if (endpoint === 'market.submissions.templateIdentities') return { status: 200, body: { identity_templates: publishedIdentities } };
    if (endpoint === 'market.avatars.upload') {
      uploads.push(body?.data_uri);
      return { status: 200, body: { url: state.uploadUrl } };
    }
    if (endpoint === 'market.submissions.preview' || endpoint === 'market.contributions.preview') {
      assert.ok(bodyFile && responseFile);
      const outbound = JSON.parse(await readFile(bodyFile, 'utf8'));
      previews.push(outbound);
      return writeIntakeResponseFixture(responseFile, 200, {
        id: '12345678-1234-4abc-8def-1234567890ab', kind: endpoint.split('.')[1],
        item_id: outbound.template_selection?.market_id ?? `${type.replace('_', '-')}s/${outbound.slug}`, version: '1.0.0',
        repository: 'hikoohq/market-of-ai', owner_github: 'author', files: [],
      });
    }
    assert.fail(`Unexpected endpoint ${endpoint}`);
  } } as PluginHostBridge;
  const templates = new MarketTemplates(home, { templateBase: async () => { assert.ok(base); return base; } }, host);
  if (base) {
    await writeJsonAtomic(receiptPath(home), { schemaVersion: 2, packages: {}, templateInstances: {
      [templateReceiptKey(type, localId)]: templateReceipt(base, type, localId,
        Object.fromEntries(publishedIdentities.map(id => [id, id.split('/').at(-1) + '-local']))),
    } });
  }
  await mkdir(join(home, 'avatars'));
  await writeFile(join(home, 'avatars/photo.png'), Buffer.from(png, 'base64'));
  return { home, host, templates, publication: new MarketTemplatePublication(home, host, type, templates), state, exports, uploads, previews };
}

test('DeepSeek preset contribution keeps installed URLs and exports edited or disabled endpoints', async t => {
  const source = JSON.parse(await readFile(new URL('../../../../provider-presets/deepseek/preset.json', import.meta.url), 'utf8'));
  const base = fixtureRelease('c'.repeat(40), { id: 'provider-presets/' + source.id, name: String(source.name),
    type: 'provider_preset', market_group: 'infra', entrypoints: { preset: 'preset.json' } },
  { 'preset.json': JSON.stringify(source) });
  const home = await temporaryHome(t);
  const document: Document = {};
  const host = { async callCapability(_: string, method: string, params: unknown) {
    if (method === 'gateways.adapters') return { subscriptionTargets: [] };
    if (method === 'gateways.list') return { gateways: document.name
      ? [{ id: localId, protocol: document.protocol, endpoints: document.endpoints, document }] : [] };
    if (method === 'market.gateways.create') {
      const input = params as { id: string; document: Document };
      assert.equal(input.id, localId);
      Object.assign(document, validateGateway(input.id, input.document).document);
    }
    return {};
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [base]), host);
  const request = { ...pin(base), options: { localIds: { [base.id]: localId } } };
  const plan = await installer.preview(request);
  assert.equal(plan.ready, true, JSON.stringify(plan.issues));
  const result = await installer.install({ ...request, previewId: plan.previewId });
  assert.equal(result.ok, true, JSON.stringify(result));
  const templates = new MarketTemplates(home, { templateBase: async () => base }, host);
  const copy = { resourceType: 'provider_preset', localId } as const;
  const exportChanges = async () => {
    const { previewId, changes } = await templates.contributionPreview(copy);
    return (await templates.contributionExport(copy, previewId, changes.map(c => c.id))).changes;
  };
  const secondary = (document.endpoints as Record<string, Document>)['anthropic-messages'];
  assert.equal(secondary.upstreamUrl, source.protocolUpstreamUrls['anthropic-messages']);
  assert.deepEqual((await templates.contributionPreview(copy)).changes, []);
  secondary.upstreamUrl = 'https://example.test/anthropic';
  const urls = { ...source.protocolUpstreamUrls, 'anthropic-messages': secondary.upstreamUrl };
  assert.deepEqual(await exportChanges(), [{ path: ['protocolUpstreamUrls'], before: source.protocolUpstreamUrls, after: urls }]);
  secondary.enabled = false;
  const disabled = await exportChanges();
  assert.deepEqual(disabled.find(c => c.path[0] === 'protocolUpstreamUrls')?.after, { 'openai-chat': source.defaultUpstreamUrl });
});

function groupRelease(fields: Document, identities = dependencies) {
  return fixtureRelease('c'.repeat(40), { id: 'group-templates/team', type: 'group_template', name: group.name,
    market_group: 'people', dependencies: { identity_templates: identities }, entrypoints: { group: 'group.json' },
  }, { 'group.json': JSON.stringify({ ...group, ...fields }) });
}

test('template contributions reverse typed tool bindings and block ambiguous local references', async t => {
  const lead = { ...seat('lead'), tools: [{ kind: 'mcp', id: 'browser' }] };
  const base = groupRelease({ members: [lead], sharedTools: [{ kind: 'skill', id: 'notes' }] });
  base.manifest.dependencies.skills = ['skills/notes', 'skills/other'];
  base.manifest.dependencies.mcps = ['mcps/browser'];
  const f = await fixture(t, 'group_template', base);
  const copy = { resourceType: 'group_template' as const, localId };
  const bindings = { 'identity-templates/reviewer': 'reviewer-local', 'skills/notes': 'local', 'mcps/browser': 'local', 'skills/other': 'other' };
  const save = () => writeJsonAtomic(receiptPath(f.home), { schemaVersion: 2, packages: {}, templateInstances: {
    [templateReceiptKey(copy.resourceType, localId)]: templateReceipt(base, copy.resourceType, localId, bindings) } });
  await save();
  f.state.native = { ...group, members: [{ ...lead, identity: 'reviewer-local', role: 'Updated', tools: [{ kind: 'mcp', id: 'local' }] }],
    sharedTools: [{ kind: 'skill', id: 'local' }] };
  const preview = await f.templates.contributionPreview(copy);
  assert.deepEqual(preview.changes.map(row => row.path), [['members']]);
  const exported = await f.templates.contributionExport(copy, preview.previewId, [preview.changes[0].id]);
  assert.deepEqual(exported.changes[0].after, [{ ...lead, role: 'Updated' }]);
  bindings['skills/other'] = 'local';
  await save();
  const blocked = await f.templates.contributionPreview(copy);
  const field = blocked.changes.find(row => row.path[0] === 'sharedTools')!;
  assert.equal(field.selectable, false);
  await assert.rejects(f.templates.contributionExport(copy, blocked.previewId, [field.id]));
});

test('identity publication expands combinations and deduplicates public IDs without sending private aliases', async t => {
  const { home } = await fixture(t);
  let mcps = ['mcps/playwright'];
  const host = { async callCapability(_: string, method: string) {
    if (method === 'platform.account.status') return { origin, state: 'logged-in', user: { id: 'author' } };
    return { status: 200, body: { mcps } };
  } } as PluginHostBridge;
  const pub = new MarketIdentityPublication(home, host);
  const items = ['my-pw', 'private'].map(id => ({ kind: 'mcp', id }));
  for (const { id } of items) await writeResource(home, 'mcp', id, { name: id, type: 'stdio', command: 'node' });
  await writeResource(home, 'combination', 'kit', { name: 'Kit', items });
  await writeResource(home, 'identity', 'writer', { name: 'Writer', harness: 'local', tools: [{ kind: 'combination', id: 'kit' }, items[0]] });
  await writeJsonAtomic(receiptPath(home), { schemaVersion: 2, packages: {}, mcpInstances: {
    'my-pw': { localId: 'my-pw', marketId: 'mcps/playwright' } } });
  const draft = await pub.select('writer');
  assert.deepEqual(draft.form.tools, [{ kind: 'mcp', id: 'playwright' }]);
  assert.partialDeepStrictEqual(draft, { omittedTools: [{ ...items[1], reason: 'local-only' }] });
  mcps = [];
  const offline = await pub.select('writer');
  assert.ok(Reflect.get(offline, 'toolCatalogUnavailable') && !offline.form.tools && !Reflect.get(offline, 'omittedTools'));
});

async function templateRpc(t: TestContext, { home, host }: Awaited<ReturnType<typeof fixture>>, base: VerifiedMarketPackage) {
  t.mock.method(MarketCatalog.prototype, 'templateBase', async () => base);
  const pluginId = marketPlugin.manifest.id;
  const plugin = await marketPlugin.activate({ homeDir: home, dataDir: home, configDir: home, cacheDir: home, host, pluginId,
    logger: { debug() {}, info() {}, warn() {}, error() {} } });
  t.after(() => plugin.dispose?.());
  return async <T>(method: string, input: Record<string, unknown> = {}) => {
    const handler = plugin.methods?.[method];
    assert.ok(handler, method);
    return await handler(input, { callerKind: 'ui', callerId: pluginId }) as T;
  };
}

test('select reads a local group once and keeps publishable draft avatars as references', async t => {
  const f = await fixture(t);
  f.state.native = { ...group, avatar: photo, members: [
    { ...seat('lead'), overrideAvatar: photo }, { ...seat('review'), overrideAvatar: hosted('b') },
    { ...seat('external'), overrideAvatar: 'https://elsewhere.example.test' + avatarPath('a') }, seat('no-image'),
  ] };
  const { form } = await f.publication.select(localId);
  assert.equal(form.type, 'group_template');
  assert.equal(form.fields.avatar, photo);
  assert.equal(form.fields.includeAvatar, true);
  assert.deepEqual(form.fields.members, [
    { ...seat('lead'), overrideAvatar: photo, includeOverrideAvatar: true },
    { ...seat('review'), overrideAvatar: hosted('b'), includeOverrideAvatar: true }, seat('external'), seat('no-image'),
  ]);
  assert.deepEqual(f.exports, ['market.templates.export']);
  assert.deepEqual(f.uploads, []);
});

test('publishing and revising an adopted group keep fallback policy, chain and portable hints', async t => {
  const fallback = { mode: 'auto', maxWaitHours: 2 };
  const lead = { ...seat('lead'), identityHint: { name: 'Reviewer' }, fallbackIdentities: ['backup'],
    fallbackIdentityHints: { backup: { model: 'opus', reasoningEffort: 'max' } } };
  const base = groupRelease({ fallback: { mode: 'prompt', maxWaitHours: 3 }, members: [lead] }, [...dependencies, 'identity-templates/backup']);
  const f = await fixture(t, 'group_template', base);
  const hint = { model: 'opus', reasoningEffort: 'high' };
  f.state.native = { ...group, fallback, members: [{ ...lead, identity: 'reviewer-local', fallbackIdentities: ['backup-local'],
    fallbackIdentityHints: { 'backup-local': hint } }] };
  const { form } = await f.publication.select(localId);
  await f.publication.preview({ ...form, license: 'MIT' });
  const published = f.previews[0].template;
  const updated = { ...lead, fallbackIdentityHints: { backup: hint } };
  assert.deepEqual([published.fallback, published.members], [fallback, [updated]]);

  const copy = { resourceType: 'group_template' as const, localId };
  const preview = await f.templates.contributionPreview(copy);
  const changes = preview.changes.filter(change => change.selectable && ['fallback', 'members'].includes(change.path[0]));
  const exported = await f.templates.contributionExport(copy, preview.previewId, changes.map(change => change.id));
  assert.deepEqual(Object.fromEntries(exported.changes.map(({ path, after }) => [path[0], after])), { fallback, members: [updated] });
});

test('secretary contributions validate the chain after applying the selected subset to the approved template', async t => {
  const base = fixtureRelease('c'.repeat(40), { id: 'secretary-templates/review', type: 'secretary_template', name: 'Secretary',
    market_group: 'people', dependencies: { identity_templates: [...dependencies, 'identity-templates/backup'] },
    entrypoints: { secretary: 'secretary.json' } }, { 'secretary.json': JSON.stringify({ name: 'Secretary', identity: 'reviewer',
    fallbackIdentities: ['identity-templates/backup'] }) });
  const f = await fixture(t, 'secretary_template', base);
  f.state.native = { name: 'Secretary', identity: 'backup-local', fallbackIdentities: ['reviewer-local'] };
  const copy = { resourceType: 'secretary_template' as const, localId };
  const preview = await f.templates.contributionPreview(copy);
  const primary = preview.changes.find(change => change.path[0] === 'identity')!;
  const fallback = preview.changes.find(change => change.path[0] === 'fallbackIdentities')!;
  assert.ok(primary.selectable && fallback.selectable);
  await assert.rejects(f.templates.contributionExport(copy, preview.previewId, [primary.id]), { code: 'TEMPLATE_EXPORT_UNSAFE' });
  const exported = await f.templates.contributionExport(copy, preview.previewId, [primary.id, fallback.id]);
  assert.deepEqual(Object.fromEntries(exported.changes.map(({ path, after }) => [path[0], after])),
    { identity: 'backup', fallbackIdentities: ['reviewer'] });
});

test('secretary selection retains legacy inline avatars until preview uploads them', async t => {
  const f = await fixture(t, 'secretary_template');
  f.state.native = { name: 'Secretary', bio: group.description, soul: '', identity: 'reviewer', avatar: dataUri };
  const { form } = await f.publication.select(localId);
  assert.equal(form.type, 'secretary_template');
  assert.equal(form.fields.avatar, dataUri);
  assert.equal(form.fields.includeAvatar, true);
  assert.deepEqual(f.exports, ['market.secretaries.export']);
  await f.publication.preview({ ...form, license: 'MIT' });
  assert.deepEqual(f.uploads, [dataUri]);
  assert.equal(f.previews[0].template.avatar, hosted('a'));
  assert.equal(Object.hasOwn(f.previews[0].template, 'includeAvatar'), false);
});

test('a failed local export stops selection and permits a retry', async t => {
  const f = await fixture(t);
  f.state.native = { ...group, avatar: photo, members: [seat('lead')] };
  f.state.exportError = new Error('Template storage unavailable');
  await assert.rejects(f.publication.select(localId), /Template storage unavailable/);
  assert.deepEqual(f.exports, ['market.templates.export']);
  assert.equal((await f.publication.view()).localId, undefined);
  delete f.state.exportError;
  const { form } = await f.publication.select(localId);
  assert.equal(form.type, 'group_template');
  assert.equal(form.fields.avatar, photo);
});

test('selecting an adopted group keeps its local members until preview validates them', async t => {
  const f = await fixture(t, 'group_template', groupRelease({ members: [seat('lead')] }));
  const members = [{ ...seat('lead'), identity: 'unmapped-local', instructions: 'Review locally.' }];
  f.state.native = { ...group, members };
  await f.publication.edit({ ...groupForm({ members: [{ ...seat('lead'), overrideAvatar: photo }] }), name: 'Existing draft' });
  const before = await f.publication.view();
  f.state.exportError = new Error('Template storage unavailable');
  await assert.rejects(f.publication.select(localId), /Template storage unavailable/);
  assert.deepEqual(await f.publication.view(), before);
  delete f.state.exportError;
  const { form } = await f.publication.select(localId);
  assert.equal(form.type, 'group_template');
  assert.deepEqual(form.fields.members, members);
  assert.deepEqual((await f.publication.view()).form, form);
  await assert.rejects(f.publication.preview({ ...form, license: 'MIT' }), {
    code: 'PUBLICATION_TEMPLATE_INVALID', message: /身份/,
  });
  assert.deepEqual(f.previews, []);
});

test('secretary publication sources support both registry and single-secretary homes', async t => {
  const f = await fixture(t, 'secretary_template');
  const dir = join(f.home, 'secretary');
  await mkdir(dir);
  await writeJsonAtomic(join(dir, 'config.json'), { name: 'Legacy secretary' });
  assert.deepEqual(await f.publication.sources(), [{ id: 'default', name: 'Legacy secretary' }]);
  await writeJsonAtomic(join(dir, 'secretaries.json'), { items: [
    { id: 'chief', name: 'Chief', userTags: ['coordination'] },
    { id: 'reviewer', name: 'Reviewer' },
  ] });
  assert.deepEqual(await f.publication.sources(), [
    { id: 'chief', name: 'Chief', userTags: ['coordination'] }, { id: 'reviewer', name: 'Reviewer' },
  ]);
});

test('preview uploads a shared reference once and editAgain retains the original form and opt-outs', async t => {
  const f = await fixture(t);
  const form = groupForm({ avatar: photo, includeAvatar: true, members: [
    { ...seat('lead'), overrideAvatar: ` ${photo} `, includeOverrideAvatar: true },
    { ...seat('review'), overrideAvatar: photo },
    { ...seat('private'), overrideAvatar: 'avatar://unavailable.png', includeOverrideAvatar: false },
  ] });
  const original = structuredClone(form);
  const review = await f.publication.preview(form);
  assert.deepEqual(f.uploads, [dataUri]);
  assert.deepEqual(f.previews[0].template, { ...groupForm().fields, avatar: hosted('a'), members: [
    { ...seat('lead'), overrideAvatar: hosted('a') }, { ...seat('review'), overrideAvatar: hosted('a') }, seat('private'),
  ] });
  assert.deepEqual(form, original);
  assert.deepEqual(review.form, original);
  assert.deepEqual((await f.publication.editAgain()).form, original);

  const optedOut = groupForm({ avatar: 'avatar://unavailable.png', includeAvatar: false, members: [
    { ...seat('lead'), overrideAvatar: photo, includeOverrideAvatar: false },
  ] });
  await f.publication.preview(optedOut);
  assert.deepEqual(f.previews[1].template, groupForm().fields);
  assert.deepEqual(f.uploads, [dataUri]);
  assert.deepEqual((await f.publication.editAgain()).form, optedOut);
});

test('foreign avatar inputs and failed upload responses cannot reach submission preview', async t => {
  const f = await fixture(t);
  const foreign = 'https://elsewhere.example.test' + avatarPath('a');
  await assert.rejects(f.publication.preview(groupForm({ avatar: foreign })), /头像仅支持/);
  assert.deepEqual(f.uploads, []);
  const form = groupForm({ avatar: photo, members: [{ ...seat('lead'), overrideAvatar: photo }] });
  f.state.uploadUrl = foreign;
  await assert.rejects(f.publication.preview(form), /上传公开头像至平台失败/);
  assert.deepEqual(f.uploads, [dataUri]);
  assert.equal(f.previews.length, 0);
  f.state.uploadUrl = hosted('b');
  await f.publication.preview(form);
  assert.deepEqual(f.uploads, [dataUri, dataUri]);
  assert.equal(f.previews[0].template.avatar, hosted('b'));
  assert.deepEqual(f.previews[0].template.members, [{ ...seat('lead'), overrideAvatar: hosted('b') }]);
});

test('submission preview rejects local avatar text and control keys anywhere in the outgoing payload', async t => {
  const f = await fixture(t);
  for (const form of [
    groupForm({ rules: 'Use avatar://photo.png to identify the lead.' }),
    groupForm({ patrol: { notes: [{ includeOverrideAvatar: false }] } }),
    groupForm({ idleWatch: { 'avatar://photo.png': true } }),
    groupForm({ orgChart: { top: {}, squads: [{ note: { includeAvatar: false } }], nodes: {} } }),
    { ...groupForm(), license: 'MIT avatar://photo.png' },
  ]) {
    await assert.rejects(f.publication.preview(form), /公开载荷包含本机头像引用或草稿头像控制字段/);
  }
  assert.deepEqual(f.previews, []);
});

test('public avatar validation requires canonical URLs and confines loopback HTTP to the supplied origin', () => {
  const path = avatarPath('a');
  assert.equal(validPublicAvatarUrl(origin + path, origin), true);
  assert.equal(validPublicAvatarUrl(origin + path), true);
  assert.equal(validPublicAvatarUrl(` ${origin}${path}`, origin), false);
  assert.equal(validPublicAvatarUrl(`${origin}${path}\t`), false);
  assert.equal(validPublicAvatarUrl(origin + path, 'https://elsewhere.example.test'), false);
  assert.equal(validPublicAvatarUrl(origin + path, 'invalid origin'), false);
  for (const avatar of [origin + '/old/..' + path, origin + path.replace('avatars', '%61vatars'),
    'HTTPS://market.example.test' + path, 'https://MARKET.example.test' + path, origin + path.toUpperCase(),
    origin + path + '?token=example', origin + path + '#fragment', 'https://user@market.example.test' + path,
    origin + avatarPath('A'), 'https://user:secret@market.example.test' + path, origin + path.replace('.png', '.svg')]) {
    assert.equal(validPublicAvatarUrl(avatar, origin), false, avatar);
  }
  for (const local of ['http://127.0.0.1:8080', 'http://localhost:8080']) {
    const avatar = local + path;
    assert.equal(validPublicAvatarUrl(avatar), false);
    assert.equal(validPublicAvatarUrl(avatar, local), true);
    assert.equal(validPublicAvatarUrl(avatar, local.replace('8080', '8081')), false);
    const members = [{ ...seat('lead'), overrideAvatar: avatar }];
    const required = new Set(dependencies);
    assert.equal(validTemplateField('group_template', 'members', members, required), false);
    assert.equal(validTemplateField('group_template', 'members', members, required, local), true);
  }
  assert.equal(validPublicAvatarUrl('http://market.example.test' + path, 'http://market.example.test'), false);
});

test('adopted group selection uses the native avatars while revisions retain the hosted baseline by member ID', async t => {
  const lead = { ...seat('lead'), overrideAvatar: hosted('a') };
  const review = { ...seat('review'), overrideAvatar: hosted('b') };
  const base = groupRelease({ avatar: hosted('c'), members: [lead, review,
    { ...seat('removed'), overrideAvatar: hosted('d') }, { ...seat('legacy'), overrideAvatar: 'avatar://old.png' },
  ] });
  const f = await fixture(t, 'group_template', base);
  const revised = { ...review, role: 'Lead the review' };
  f.state.native = { ...group, avatar: photo, members: [revised, lead, seat('new-seat'), seat('legacy')]
    .map(member => ({ ...member, identity: 'reviewer-local', overrideAvatar: photo })) };
  const { form } = await f.publication.select(localId);
  assert.equal(form.type, 'group_template');
  assert.equal(form.fields.avatar, photo);
  assert.equal(form.fields.includeAvatar, true);
  assert.deepEqual(form.fields.members.map(({ id, identity, overrideAvatar, includeOverrideAvatar }) =>
    [id, identity, overrideAvatar, includeOverrideAvatar]),
  ['review', 'lead', 'new-seat', 'legacy'].map(id => [id, 'reviewer', photo, true]));
  assert.deepEqual(f.exports, ['market.templates.export']);

  const copy = { resourceType: 'group_template' as const, localId };
  const preview = await f.templates.contributionPreview(copy);
  const change = preview.changes.find(change => change.path[0] === 'members');
  assert.ok(change?.selectable);
  const exported = await f.templates.contributionExport(copy, preview.previewId, [change.id]);
  assert.deepEqual(exported.changes, [{ path: ['members'], before: [lead, review,
    { ...seat('removed'), overrideAvatar: hosted('d') }, seat('legacy')], after: [revised, lead, seat('new-seat'), seat('legacy')],
  }]);
  assert.doesNotMatch(JSON.stringify(preview), /avatar:\/\//);
  assert.doesNotMatch(JSON.stringify(exported), /avatar:\/\//);
});

test('template revision and contribution reject foreign hosted avatars in selections and saved drafts', async t => {
  const foreign = 'https://elsewhere.example.test' + avatarPath('a');
  const base = groupRelease({ avatar: hosted('b'), members: [{ ...seat('lead'), overrideAvatar: foreign }] });
  const f = await fixture(t, 'group_template', base);
  f.state.native = { ...group, avatar: foreign, members: [{ ...seat('lead'), identity: 'reviewer-local', role: 'Coordinate reviews' }] };
  const invoke = await templateRpc(t, f, base);
  const copy = { resourceType: 'group_template' as const, localId };
  const preview = await invoke<TemplateContributionPreview>('market.templates.contributionPreview', copy);
  assert.deepEqual(preview.changes.map(change => [change.path[0], change.selectable]), [['avatar', false], ['members', false]]);
  assert.doesNotMatch(JSON.stringify(preview), /elsewhere\.example\.test/);
  const selected = preview.changes.map(change => change.id);
  await assert.rejects(invoke('market.templates.contributionExport', { ...copy, previewId: preview.previewId, selected }), /请选择可公开的改动/);

  const legacy = await f.templates.contributionPreview(copy);
  const oldSelection = await f.templates.contributionExport(copy, legacy.previewId, legacy.changes.map(change => change.id));
  for (const mode of ['Revision', 'Contribution']) {
    const route = `market.publish.group_template${mode}`;
    await assert.rejects(invoke(`${route}.stage`, { localId, previewId: preview.previewId, selected }), /请选择可公开的改动/);
    await writeJsonAtomic(join(f.home, 'market', 'publication-drafts', 'prelogin', `publication-group_template-${mode.toLowerCase()}.json`),
      { selection: oldSelection });
    await invoke(`${route}.claimPrelogin`);
    await assert.rejects(invoke(`${route}.preview`), /头像须使用当前市场托管地址/);
  }
  assert.equal(f.previews.length, 0);
});

for (const marketOrigin of [origin, 'http://localhost:8080']) {
  test(`template revision and contribution use canonical same-origin avatars at ${marketOrigin}`, async t => {
    const cover = marketOrigin + avatarPath('a'), nextCover = marketOrigin + avatarPath('b');
    const lead = { ...seat('lead'), overrideAvatar: marketOrigin + avatarPath('c') };
    const nextLead = { ...lead, role: 'Coordinate reviews' };
    const base = groupRelease({ avatar: ` ${cover} `, members: [{ ...lead, overrideAvatar: `\t${lead.overrideAvatar} ` }] });
    const f = await fixture(t, 'group_template', base);
    f.state.origin = marketOrigin;
    f.state.native = { ...group, avatar: nextCover, members: [{ ...nextLead, identity: 'reviewer-local', overrideAvatar: photo }] };
    const invoke = await templateRpc(t, f, base);
    const copy = { resourceType: 'group_template' as const, localId };
    const preview = await invoke<TemplateContributionPreview>('market.templates.contributionPreview', copy);
    const expected = [{ path: ['avatar'], before: cover, after: nextCover },
      { path: ['members'], before: [lead], after: [nextLead] }];
    const selected = preview.changes.filter(change => change.selectable).map(change => change.id);
    const input = { localId, previewId: preview.previewId, selected };
    const exported = await invoke<TemplateContribution>('market.templates.contributionExport', { ...copy, ...input });
    assert.deepEqual(exported.changes, expected);
    for (const mode of ['Revision', 'Contribution']) {
      const route = `market.publish.group_template${mode}`;
      await invoke(`${route}.stage`, input);
      await invoke(`${route}.preview`);
    }
    assert.deepEqual(f.previews.map(row => row.template_selection?.changes), [expected, expected]);
  });
}
