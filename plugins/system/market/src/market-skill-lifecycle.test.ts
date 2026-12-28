import { strict as assert } from 'node:assert';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { editableDigest, receiptPath } from '@hikoo-plugins/system-shared';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { MarketInstaller } from './market-install.js';
import { MarketSkills } from './market-skill-lifecycle.js';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';
import { ownerRpc } from './testing/owners.js';

test('public Skill attachments survive installation and only an exact legacy receipt excludes absent files', async t => {
  const home = await temporaryHome(t);
  const text = '---\nname: notes\ndescription: Notes\n---\nNotes\n';
  const pkg = fixtureRelease('a'.repeat(40), { id: 'skills/notes', name: 'Notes', type: 'skill', market_group: 'gear',
    entrypoints: { skill: 'payload/SKILL.md' } }, { 'payload/SKILL.md': text, 'payload/manifest.json': '{}', 'payload/.env.example': 'PORT=\n' });
  const catalog = { ...fixtureCatalog(1, [pkg]), skillBase: async () => pkg };
  const host = { callCapability: (_: string, method: string, params: unknown) => ownerRpc(home, method, params) } as PluginHostBridge;
  const installer = new MarketInstaller(home, catalog, host);
  const skills = new MarketSkills(home, catalog, host);
  const preview = await installer.preview(pin(pkg));
  assert.ok((await installer.install({ ...pin(pkg), previewId: preview.previewId })).ok);
  const files = ['manifest.json', '.env.example'].map(name => join(home, 'skills', 'notes', name));
  assert.deepEqual(await Promise.all(files.map(path => readFile(path, 'utf8'))), ['{}', 'PORT=\n']);
  assert.deepEqual((await skills.contributionPreview('notes')).hunks, []);
  await Promise.all(files.map(path => unlink(path)));
  const state = JSON.parse(await readFile(receiptPath(home), 'utf8'));
  const receipt = state.skillInstances.notes.base;
  receipt.approvedEditableDigest = editableDigest([{ path: 'SKILL.md', bytes: Buffer.from(text), mode: 0o600 }]);
  await writeFile(receiptPath(home), JSON.stringify(state));
  assert.deepEqual((await skills.contributionPreview('notes')).hunks, []);
  receipt.approvedEditableDigest = '0'.repeat(64);
  await writeFile(receiptPath(home), JSON.stringify(state));
  await assert.rejects(skills.contributionPreview('notes'), { code: 'BASE_SNAPSHOT_UNAVAILABLE_OFFLINE' });
});

test('a Skill contribution uses the selected file and an upgrade checks its preview against the current copy', async t => {
  const home = await temporaryHome(t);
  const id = 'skills/first-batch-notes';
  function release(version: string, commit: string, note: string) {
    return fixtureRelease(commit, { id, version, name: 'Notes', type: 'skill', market_group: 'gear',
      summary: 'Notes', entrypoints: { skill: 'payload/SKILL.md' } }, {
      'payload/SKILL.md': '---\nname: first-batch-notes\ndescription: Notes\n---\n\nNotes.\n',
      'payload/example.md': note, 'payload/table.csv': 'k,v\r\n',
    });
  }
  const base = release('1.0.0', '3a50a117993aa16b663c67e90433b88f6e664309', 'original\n');
  const next = release('1.1.0', 'b'.repeat(40), 'upstream\n');
  const catalog = { ...fixtureCatalog(2, [base], [next]), skillBase: async () => base };
  const host = { callCapability: (_: string, method: string, params: unknown) => ownerRpc(home, method, params) } as PluginHostBridge;
  const installer = new MarketInstaller(home, catalog, host);
  const skills = new MarketSkills(home, catalog, host);
  const request = { ...pin(base), options: { localIds: { [id]: 'my-notes' } } };
  const preview = await installer.preview(request);
  assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);

  const copy = join(home, 'skills', 'my-notes');
  await writeFile(join(copy, 'example.md'), 'author change\n');
  await writeFile(join(copy, 'table.csv'), 'local only\r\n');
  const staged = await skills.contributionPreview('my-notes');
  const chosen = staged.hunks.find(row => row.path === 'example.md');
  assert.ok(chosen);
  const contribution = await skills.contributionExport('my-notes', staged.previewId, [chosen.id]);
  assert.deepEqual(contribution.files.map(row => row.path), ['example.md']);
  assert.equal(Buffer.from(contribution.files[0].new_bytes_base64!, 'base64').toString(), 'author change\n');
  assert.deepEqual(contribution.target, { commit: base.commit_sha, repository: 'hikoohq/market-of-ai', path: `${id}/payload` });
  const upgrade = { ...pin(next), options: { localIds: { [id]: 'my-notes' },
    choices: { [id]: { ['files.example\\.md.contentBase64']: 'keep-local' as const } } } };
  const plan = await installer.preview(upgrade);
  await writeFile(join(copy, 'table.csv'), 'changed since preview\r\n');
  const stale = await installer.install({ ...upgrade, previewId: plan.previewId });
  assert.equal(!stale.ok && stale.error.code, 'PREVIEW_CHANGED');
  assert.equal(await readFile(join(copy, 'example.md'), 'utf8'), 'author change\n');
  assert.equal((await skills.list(id))[0].base.version, base.version);
});
