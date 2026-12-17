import * as assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { lockedPin, templateReceiptKey, type MarketInstallOptions, type VerifiedMarketPackage } from '@hikoo-plugins/system-shared';
import { MarketInstaller } from './market-install.js';
import { threeWayMerge } from './market-merge-engine.js';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';
import { temporaryHome } from './testing/home.js';
import { identityOptions, ownerRpc } from './testing/owners.js';

const hostedAvatar = (asset: string) => `https://market.example.test/api/market/avatars/${asset.repeat(64)}.png`;

test('whole documents use empty-base installs, owner exclusions and keyed arrays', () => {
  const one = { kind: 'skill', id: 'notes' }, two = { kind: 'mcp', id: 'notes' }, three = { kind: 'skill', id: 'review' };
  const base = { model: 'new', reasoningEffort: 'high', gateway: 'template', systemPrompt: 'shared baseline',
    members: [{ id: 'lead', name: 'Lead', harness: 'template', tools: [one, two] }], sharedTools: [one] };
  const local = { ...base, model: 'old', reasoningEffort: 'low', gateway: 'local', systemPrompt: 'local edit',
    members: [{ id: 'lead', name: 'Reviewer', harness: 'local', tools: [one, two, three] }], sharedTools: [one, two] };
  const remote = { ...base, systemPrompt: 'upstream edit', newField: true, tools: [],
    members: [{ id: 'lead', name: 'Lead', harness: 'other', tools: [two] }, { id: 'dev', name: 'Developer', tools: [] }],
    sharedTools: [one, three] };
  const excludedFields = ['gateway', 'members[].harness'];
  const initial = threeWayMerge({ base: null, local: null, remote, excludedFields });
  assert.equal(initial.status, 'install');
  const { gateway: _gateway, ...portable } = remote;
  assert.deepEqual(initial.apply({}), { ...portable, members: [
    { id: 'lead', name: 'Lead', tools: [two] }, remote.members[1],
  ] });
  const merge = threeWayMerge({ base, local, remote, excludedFields, driftWatchFields: ['model', 'reasoningEffort'] });
  assert.deepEqual(merge.fields.filter(field => field.kind === 'historical-drift').map(field => field.id), ['model', 'reasoningEffort']);
  assert.deepEqual(merge.fields.filter(field => field.kind === 'conflict').map(field => field.id), ['systemPrompt']);
  assert.deepEqual(merge.apply({ systemPrompt: 'use-upstream', model: 'use-upstream' }), {
    model: 'new', reasoningEffort: 'low', systemPrompt: 'upstream edit', newField: true, tools: [],
    members: [{ id: 'lead', name: 'Reviewer', tools: [two, three] }, remote.members[1]], sharedTools: [one, three, two],
  });
});

test('group upgrades merge cover and role avatars by member ID across membership changes', () => {
  const before = hostedAvatar('a'), updated = hostedAvatar('b'), localAvatar = 'avatar://local.png';
  const seat = (id: string, overrideAvatar?: string) => ({ id, name: id, ...(overrideAvatar ? { overrideAvatar } : {}) });
  const base = { avatar: before, members: [seat('lead', before), seat('design', before), seat('review', before),
    seat('no-image', before), seat('removed', before), seat('edited', before)] };
  const local = { ...base, members: [seat('lead', localAvatar), seat('design', before), seat('review', localAvatar),
    seat('no-image', before), seat('removed', before), seat('edited', localAvatar), seat('local-seat', localAvatar)] };
  const remote = { avatar: updated, members: [seat('review', updated), seat('design', updated), seat('lead', before),
    seat('no-image'), seat('upstream-seat', updated)] };
  const merge = threeWayMerge({ base, local, remote, excludedFields: [] });
  const choices = Object.fromEntries(merge.fields.map(field => [field.id, field.defaultChoice]));
  assert.equal(choices.avatar, 'use-upstream');
  assert.equal(choices['members[lead].overrideAvatar'], 'keep-local');
  assert.equal(choices['members[design].overrideAvatar'], 'use-upstream');
  assert.equal(choices['members[no-image].overrideAvatar'], 'use-upstream');
  assert.deepEqual(merge.fields.filter(field => field.kind === 'conflict').map(field => field.id),
    ['members[review].overrideAvatar', 'members[edited]']);
  assert.throws(() => merge.apply({}), /Missing merge choice/);
  assert.deepEqual(merge.apply({ 'members[review].overrideAvatar': 'keep-local', 'members[edited]': 'use-upstream' }), {
    avatar: updated, members: [seat('review', localAvatar), seat('design', updated), seat('lead', localAvatar),
      seat('no-image'), seat('upstream-seat', updated), seat('local-seat', localAvatar)],
  });
  assert.deepEqual(merge.apply({ 'members[review].overrideAvatar': 'use-upstream', 'members[edited]': 'keep-local' }), {
    avatar: updated, members: [seat('review', updated), seat('design', updated), seat('lead', localAvatar),
      seat('no-image'), seat('upstream-seat', updated), seat('edited', localAvatar), seat('local-seat', localAvatar)],
  });
});

test('a failed parent advances only the successful dependency baseline and retries without recreating it', async t => {
  const home = await temporaryHome(t), commit = 'c'.repeat(40);
  const identity = fixtureRelease(commit, { id: 'identity-templates/lead', type: 'identity_template', name: 'Lead',
    market_group: 'people', compat: { target_id: 'codex-cli' }, entrypoints: { identity: 'identity.json' } },
  { 'identity.json': JSON.stringify({ name: 'Lead', harness: 'codex-cli' }) });
  const avatar = hostedAvatar('a'), overrideAvatar = hostedAvatar('b');
  const group = fixtureRelease(commit, { id: 'group-templates/team', type: 'group_template', name: 'Team',
    market_group: 'people', dependencies: { identity_templates: [identity.id] }, entrypoints: { group: 'group.json' } },
  { 'group.json': JSON.stringify({ name: 'Team', avatar, leadMemberId: 'lead', members: [{ id: 'lead', name: 'Lead', identity: 'lead', overrideAvatar }] }) });
  group.dependency_lock = [lockedPin(identity)];
  const writes: string[] = [];
  let fail = true;
  const host = { async callCapability(_: string, method: string, params: unknown) {
    if (method === 'harnesses.list') return { harnesses: [{ id: 'codex-cli', available: true, targetId: 'codex-cli', name: 'Codex' }] };
    if (method === 'gateways.list') return { gateways: [] };
    if (method.endsWith('.apply')) writes.push(method);
    if (method === 'market.templates.apply' && fail) throw new Error('Template storage unavailable');
    return ownerRpc(home, method, params);
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [identity, group]), host);
  const request = { ...pin(group), options: { ...identityOptions(identity.id), identityBindings: { [identity.id]: { mode: 'install-new' as const } } } };
  const run = async () => installer.install({ ...request, previewId: (await installer.preview(request)).previewId });
  const failed = await run();
  assert.deepEqual(failed.succeeded?.map(row => row.packageId), [identity.id]);
  assert.equal(!failed.ok && failed.failed?.packageId, group.id);
  const state = JSON.parse(await readFile(join(home, 'market', 'installations.json'), 'utf8'));
  assert.deepEqual(Object.keys(state.packages), [identity.id]);
  fail = false;
  assert.equal((await run()).ok, true);
  assert.deepEqual(writes, ['market.identities.apply', 'market.templates.apply', 'market.templates.apply']);
  const applied = JSON.parse(await readFile(join(home, 'templates/groups/team.json'), 'utf8'));
  assert.equal(applied.members[0].identity, 'lead');
  assert.equal(applied.avatar, avatar);
  assert.equal(applied.members[0].overrideAvatar, overrideAvatar);
});

test('shared tool copies require an explicit operation target and keep each parent binding', async t => {
  const home = await temporaryHome(t), commit = 'd'.repeat(40);
  const tool = fixtureRelease(commit, { id: 'skills/notes', type: 'skill', name: 'Notes', market_group: 'tooling',
    entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': '---\nname: notes\ndescription: Market notes.\n---\n' });
  const notes = [{ kind: 'skill', id: 'notes' }];
  function identity(version: string) {
    const release = fixtureRelease(commit, { id: 'identity-templates/lead', version, type: 'identity_template', name: 'Lead',
      market_group: 'people', compat: { target_id: 'codex-cli' }, dependencies: { skills: [tool.id] },
      entrypoints: { identity: 'identity.json' } }, { 'identity.json': JSON.stringify({ name: 'Lead', description: version, tools: notes }) });
    release.dependency_lock = [lockedPin(tool)];
    return release;
  }
  function group(member: VerifiedMarketPackage) {
    const release = fixtureRelease(commit, { id: 'group-templates/team', version: member.version, type: 'group_template', name: 'Team',
      market_group: 'teams', dependencies: { skills: [tool.id], identity_templates: [member.id] }, entrypoints: { group: 'group.json' } },
    { 'group.json': JSON.stringify({ name: 'Team', description: member.version, sharedTools: notes, leadMemberId: 'lead',
      members: [{ id: 'lead', name: 'Lead', identity: 'lead' }] }) });
    release.dependency_lock = [lockedPin(tool), lockedPin(member)];
    return release;
  }
  const v1 = identity('1.0.0'), v2 = identity('2.0.0'), group1 = group(v1), group2 = group(v2);
  const host = { async callCapability(_: string, method: string, params: unknown) {
    if (method === 'harnesses.list') return { harnesses: [{ id: 'codex-cli', targetId: 'codex-cli', name: 'Codex', available: true,
      defaultModel: 'codex-default' }] };
    if (method === 'gateways.list') return { gateways: [] };
    return ownerRpc(home, method, params);
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [tool], [tool, v1], [tool, v1, group1], [tool, v2, group2]), host);
  const apply = async (release: VerifiedMarketPackage, options: MarketInstallOptions) => {
    const request = { ...pin(release), options };
    const preview = await installer.preview(request);
    assert.equal(preview.ready, true, JSON.stringify(preview.issues));
    assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
  };
  const localNotes = join(home, 'skills', 'notes');
  await mkdir(localNotes, { recursive: true });
  await writeFile(join(localNotes, 'SKILL.md'), 'Local notes');
  await apply(tool, { localIds: { [tool.id]: 'notes-2' } });
  await apply(group1, { identityBindings: { [v1.id]: { mode: 'new-bind', harnessId: 'codex-cli', modelChoice: { mode: 'engine-default' } } },
    localIds: { [tool.id]: 'notes-2' } });
  // The two owners enter the upgrade with different established bindings for the same Skill.
  const parentPath = join(home, 'templates/groups/team.json');
  const receiptPath = join(home, 'market', 'installations.json');
  const receipts = JSON.parse(await readFile(receiptPath, 'utf8'));
  const parentV1 = JSON.parse(await readFile(parentPath, 'utf8'));
  receipts.templateInstances[templateReceiptKey('group_template', 'team')].bindings[tool.id] = 'notes';
  await writeFile(receiptPath, JSON.stringify(receipts));
  await writeFile(parentPath, JSON.stringify({ ...parentV1, sharedTools: notes }));
  const conflict = await installer.preview(pin(group2));
  const issue = conflict.issues.find(issue => issue.code === 'MARKET_COPY_REQUIRED');
  assert.deepEqual([conflict.ready, issue?.packageId, issue?.field, issue?.localIdOptions], [false, tool.id, 'localId', ['notes', 'notes-2']]);
  await apply(group2, { localIds: { [tool.id]: 'notes' } });
  const parent = JSON.parse(await readFile(join(home, 'templates/groups/team.json'), 'utf8'));
  const child = JSON.parse(await readFile(join(home, 'identities/lead.json'), 'utf8'));
  assert.deepEqual([parent.description, parent.sharedTools[0].id], ['2.0.0', 'notes']);
  assert.deepEqual([child.description, child.tools[0].id], ['2.0.0', 'notes-2']);
  assert.equal(await readFile(join(localNotes, 'SKILL.md'), 'utf8'), 'Local notes');
});
