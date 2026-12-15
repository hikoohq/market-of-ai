import { strict as assert } from 'node:assert';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { EVALUATION_COMING_SOON_CODE, type PluginContext, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import evaluationPlugin, { createEvaluationPlugin, EVALUATION_METHODS, PLUGIN_ID } from './index.js';
import { temporaryHome } from './testing/home.js';

test('evaluation gates all registered RPCs and preserves data until enabled', async t => {
  const home = await temporaryHome(t);
  const legacy = join(home, 'market', 'participant-worker.json');
  const migrated = join(home, 'evaluation', 'participant-worker.json');
  const originalFiles = [
    { path: legacy, bytes: Buffer.from('{"worker":"legacy"}\r\n') },
    { path: join(home, 'evaluation', 'runs', 'existing', 'run.json'), bytes: Buffer.from('{"id":"existing"}\n') },
  ];
  for (const { path, bytes } of originalFiles) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }

  let hostCalls = 0;
  const unexpectedHostCall = (): never => {
    hostCalls++;
    throw new Error('Unexpected host call');
  };
  const context: PluginContext = {
    pluginId: PLUGIN_ID, homeDir: home, dataDir: home, configDir: home, cacheDir: home,
    host: {
      callCapability: unexpectedHostCall, listCapabilities: unexpectedHostCall, listCapabilityProviders: unexpectedHostCall,
      emitEvent: unexpectedHostCall, onEvent: unexpectedHostCall,
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const instance = await evaluationPlugin.activate(context);
  t.after(() => instance.dispose?.());
  const methods = instance.methods;
  assert.ok(methods);
  assert.deepEqual(new Set(Object.keys(methods)), new Set(EVALUATION_METHODS));

  const ownUi: RpcCallContext = { callerKind: 'ui', callerId: PLUGIN_ID };
  const outsider: RpcCallContext = { callerKind: 'ui', callerId: 'hikoo.other' };
  const blocked = { code: 'FAILED_PRECONDITION', details: { code: EVALUATION_COMING_SOON_CODE } };
  for (const name of EVALUATION_METHODS) {
    await assert.rejects(async () => methods[name]({ unexpected: true }, outsider), { code: 'FORBIDDEN' }, name);
    for (const params of [{}, { unexpected: true }]) {
      await assert.rejects(async () => methods[name](params, ownUi), blocked, name);
    }
  }
  assert.equal(hostCalls, 0);
  for (const { path, bytes } of originalFiles) assert.deepEqual(await readFile(path), bytes);
  await assert.rejects(readFile(migrated), { code: 'ENOENT' });

  await instance.dispose?.();
  const enabled = await createEvaluationPlugin({ evaluationMode: 'enabled' }).activate(context);
  t.after(() => enabled.dispose?.());
  const scan = enabled.methods?.['evaluation.scenarios.scanPrivacy'];
  assert.ok(scan);
  const groups: RpcCallContext = { callerKind: 'plugin', callerId: 'hikoo.as-ai-has-written', callerPrivileges: ['groups'] };
  await assert.rejects(async () => scan({}, groups), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(await scan({ text: 'Write a release summary' }, groups), { findings: [] });
  assert.deepEqual(await readFile(migrated), originalFiles[0].bytes);
  await assert.rejects(readFile(legacy), { code: 'ENOENT' });
});
