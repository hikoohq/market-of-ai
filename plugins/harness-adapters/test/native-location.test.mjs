import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const factories = {
  'cursor-cli': 'CursorCli', 'kiro-cli': 'KiroCli', 'droid-cli': 'DroidCli', 'amp-cli': 'AmpCli',
  'auggie-cli': 'AuggieCli', 'cline-cli': 'ClineCli', 'goose-cli': 'GooseCli', 'grok-cli': 'Grok',
  'minimax-code': 'MiniMaxCode', 'openhands-cli': 'OpenHandsCli', 'pi-cli': 'PiCli', 'vibe-cli': 'VibeCli',
};

test('project harness directories preserve native CLI profiles unless isolation is selected', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hikoo-native-location-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const harnessDir = join(root, '.hikoo', 'harness', 'lead', 'fixture');
  const identityProfileDir = join(root, '.hikoo', 'profiles', 'fixture', 'work');
  await Promise.all([harnessDir, identityProfileDir].map(path => mkdir(path, { recursive: true })));
  const installation = { available: true, entryPath: process.execPath };
  for (const [name, factory] of Object.entries(factories)) await t.test(name, async () => {
    const mod = await import(`../${name}/dist/index.js`);
    const adapter = mod[`create${factory}Adapter`]();
    const native = await adapter.resolveLocation({ installation });
    const group = await adapter.resolveLocation({ installation, harnessDir });
    assert.deepEqual(group, native);
    assert.equal(group.environment.env.HOME, homedir());
    const isolated = await adapter.resolveLocation({ installation, harnessDir, isolatedConfig: true });
    assert.equal(isolated.environment.tempDir, join(harnessDir, 'tmp'));
    const identity = await adapter.resolveLocation({ installation, harnessDir, identityProfileDir });
    assert.equal(identity.environment.tempDir, join(identityProfileDir, 'tmp'));
  });
});
