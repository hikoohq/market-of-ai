import * as assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isVortexError } from '@hikoo-core/ai-law-contracts';
import { receivePublicationIntake } from './market-publication-intake.js';
import { withoutPosixOwnership, writeIntakeResponseFixture } from './testing/publication.js';
import type { PublicationDiskOutcome } from './market-publication-files.js';
import { temporaryHome } from './testing/home.js';

const fs = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
const { open, readdir: readEntries, rmdir, unlink } = fs;

function instrumentFs(t: TestContext, configure: () => void) {
  configure();
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

async function intake(t: TestContext) {
  const home = await temporaryHome(t);
  const files = { directory: '' };
  const receive = () => receivePublicationIntake(home, { fixture: 'request' }, async ({ responseFile }) => {
    files.directory = dirname(responseFile);
    return writeIntakeResponseFixture(responseFile, 200, 'response');
  });
  return { receive, files };
}

test('normal cleanup verifies both files are empty before removing either one', async t => {
  const { receive, files } = await intake(t);
  let first = true;
  instrumentFs(t, () => {
    t.mock.method(fs, 'unlink', async (name: string) => {
      if (first) {
        const sizes = await Promise.all(['request.json', 'response.json'].map(async path => (await lstat(join(files.directory, path))).size));
        assert.deepEqual(sizes, [0, 0]);
      }
      first = false;
      return unlink(name);
    });
  });
  const { cache, body } = await receive();
  assert.equal(body, 'response');
  assert.ok(cache.verifiedZero && cache.cleaned);
  assert.deepEqual(cache.retained, []);
  assert.equal(first, false);
  await assert.rejects(lstat(files.directory), { code: 'ENOENT' });
});

test('intake closes all file handles before removing the verified cache', async t => {
  const { receive, files } = await intake(t);
  const events: string[] = [];
  const openHandles = new Set<number>();
  const verifyClosed = () => {
    if (openHandles.size) throw Object.assign(new Error('delete-pending while handles are open'), { code: 'EBUSY' });
  };
  instrumentFs(t, () => {
    t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args), fd = handle.fd, flags = args[1];
      const cleaning = typeof flags === 'number' && (flags & constants.O_RDWR) !== 0;
      const name = basename(String(args[0]));
      openHandles.add(fd);
      const { close, stat, truncate } = handle;
      t.mock.method(handle, 'close', async () => {
        await close.call(handle);
        openHandles.delete(fd);
        if (cleaning) events.push('close ' + name);
      });
      if (cleaning) {
        events.push('open ' + name);
        t.mock.method(handle, 'stat', async (...options: unknown[]) => {
          const entry = await Reflect.apply(stat, handle, options);
          events.push(`fstat ${name} ${entry.size === 0n ? 'empty' : 'nonempty'}`);
          return entry;
        });
        t.mock.method(handle, 'truncate', async (size: number) => {
          assert.equal(size, 0);
          await truncate.call(handle, size);
          events.push('truncate ' + name);
        });
      }
      return handle;
    });
    t.mock.method(fs, 'unlink', async (name: string) => {
      verifyClosed();
      events.push('unlink ' + basename(name));
      return unlink(name);
    });
    t.mock.method(fs, 'rmdir', async (name: string) => {
      verifyClosed();
      events.push('rmdir');
      return rmdir(name);
    });
  });
  const { cache } = await receive();
  assert.equal(cache.cleaned, true);
  assert.deepEqual(events, [
    ...['request.json', 'response.json'].flatMap(name =>
      [`open ${name}`, `fstat ${name} nonempty`, `truncate ${name}`, `fstat ${name} empty`, `close ${name}`]),
    'unlink request.json', 'unlink response.json', 'rmdir',
  ]);
  await assert.rejects(lstat(files.directory), { code: 'ENOENT' });
});

test('failed zero verification and missing cleanup receipts retain the cache and never report it cleaned', async t => {
  for (const failure of ['zero check', 'missing receipt']) await t.test(failure, async c => {
    const { receive, files } = await intake(c);
    instrumentFs(c, () => {
      if (failure === 'zero check') {
        c.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
          const handle = await open(...args), flags = args[1];
          if (typeof flags === 'number' && (flags & constants.O_RDWR) !== 0 && basename(String(args[0])) === 'response.json') {
            c.mock.method(handle, 'truncate', async () => {});
          }
          return handle;
        });
      } else {
        let failed = false;
        c.mock.method(fs, 'readdir', async (path: string) => {
          if (!failed && path === files.directory) {
            failed = true;
            throw Object.assign(new Error('intake inventory unavailable'), { code: 'EIO' });
          }
          return readEntries(path);
        });
      }
    });
    await assert.rejects(receive(), error => {
      assert.ok(isVortexError(error));
      const cache = error.details?.cache as PublicationDiskOutcome;
      assert.equal(cache.cleaned, false);
      assert.equal(cache.verifiedZero, false);
      if (failure === 'missing receipt') assert.equal(cache.receiptMissing, true);
      else assert.deepEqual(cache.retained.filter(item => item.kind === 'file').map(item => [item.path, item.verifiedZero]),
        [['request.json', true], ['response.json', false]]);
      return true;
    });
    assert.deepEqual((await readdir(files.directory)).sort(), ['request.json', 'response.json']);
    assert.equal(JSON.parse(await readFile(join(files.directory, 'response.json'), 'utf8')), 'response');
  });
});

test('intake cleans verified files on a host without POSIX ownership APIs', async t => {
  const { receive, files } = await intake(t);
  withoutPosixOwnership(t);
  const { body, cache } = await receive();
  assert.equal(body, 'response');
  assert.ok(cache.verifiedZero && cache.cleaned);
  assert.deepEqual(cache.retained, []);
  await assert.rejects(lstat(files.directory), { code: 'ENOENT' });
});

test('intake retains the original files after its directory is replaced by a link', async t => {
  const home = await temporaryHome(t);
  const outside = join(home, 'outside'), saved = join(home, 'saved');
  await mkdir(outside);
  const marker = join(outside, 'response.json');
  await writeFile(marker, 'user file');
  await assert.rejects(receivePublicationIntake(home, { fixture: 'request' }, async ({ responseFile }) => {
    const reply = await writeIntakeResponseFixture(responseFile, 200, 'response');
    await rename(dirname(responseFile), saved);
    await symlink(outside, dirname(responseFile), process.platform === 'win32' ? 'junction' : 'dir');
    return reply;
  }), error => {
    assert.ok(isVortexError(error));
    const cache = error.details?.cache as PublicationDiskOutcome;
    assert.equal(cache.cleaned, false);
    assert.equal(cache.verifiedZero, false);
    return true;
  });
  assert.equal(await readFile(marker, 'utf8'), 'user file');
  assert.equal(JSON.parse(await readFile(join(saved, 'response.json'), 'utf8')), 'response');
});
