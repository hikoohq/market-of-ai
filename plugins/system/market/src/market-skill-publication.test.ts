import type { PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import * as assert from 'node:assert/strict';
import { mkdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test } from 'node:test';
import { MarketSkillPublication, selectPublicationSkill, type SkillPublicationForm } from './market-skill-publication.js';

const form: SkillPublicationForm = { slug: 'sample-skill', name: 'Sample skill', summary: 'Test fixture', version: '1.0.0',
  license: 'MIT', categories: ['研发'], permissions: { shell: false, network: false, filesystem: 'none', env: [] } };

test('legacy owned Skill drafts move to the original account and origin', async t => {
  const home = await temporaryHome(t);
  await mkdir(join(home, 'market'));
  const legacy = join(home, 'market', 'publication-draft.json');
  const record = { form, remote: { origin: 'https://market.example', accountId: 'author',
    review: { id: '055ece3d-39f3-47d8-a4d4-531831ac313e', result: { status: 'PR_CREATED', pr_number: 7 } } } };
  await writeFile(legacy, JSON.stringify(record), { mode: 0o600 });
  let userId = 'other', origin = record.remote.origin;
  const host = { async callCapability() { return { origin, user: { id: userId }, state: 'logged-in' }; } } as unknown as PluginHostBridge;
  assert.equal((await new MarketSkillPublication(home, host).view()).remote, undefined);
  await assert.rejects(readFile(legacy), { code: 'ENOENT' });
  userId = 'author';
  assert.deepEqual(await new MarketSkillPublication(home, host).view(), record);
  origin = 'https://other.example';
  assert.equal((await new MarketSkillPublication(home, host).view()).remote, undefined);
  origin = record.remote.origin;
  assert.deepEqual(await new MarketSkillPublication(home, host).view(), record);
});

test('Skill selection skips build output but keeps public environment examples', async t => {
  const root = await temporaryHome(t), source = join(root, 'skill'), home = join(root, 'home');
  for (const dir of ['node_modules', '__pycache__']) {
    await mkdir(join(source, dir), { recursive: true });
    await writeFile(join(source, dir, 'cache'), 'build');
  }
  for (const name of ['SKILL.md', '.env.dev.example', '.x.tmp', 'a.tmp']) await writeFile(join(source, name), 'sample');
  const selected = await selectPublicationSkill(home, source);
  assert.deepEqual(selected.files.map(file => file.path), ['.env.dev.example', 'SKILL.md', 'a.tmp']);
  await writeFile(join(source, '.env.production'), 'LOCAL=only');
  await assert.rejects(selectPublicationSkill(home, source), /本机配置/);
});

test('Skill selection rejects local configuration and an oversized tree before staging', async t => {
  const root = await temporaryHome(t);
  const home = join(root, 'home'), source = join(root, 'skill');
  await mkdir(source);
  await assert.rejects(selectPublicationSkill(home, source), /SKILL.md/);
  await writeFile(join(source, 'SKILL.md'), 'A public fixture.');
  const env = join(source, '.env');
  await writeFile(env, 'test=yes');
  await assert.rejects(selectPublicationSkill(home, source), /本机配置/);
  await rm(env);
  const large = join(source, 'large.bin');
  await writeFile(large, '');
  await truncate(large, 101 * 1024 * 1024);
  await assert.rejects(selectPublicationSkill(home, source), /100 MiB/);
});
