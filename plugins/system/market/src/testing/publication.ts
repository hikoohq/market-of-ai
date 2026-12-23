import { lstat, writeFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { hash } from '@hikoo-plugins/system-shared';

export async function writeIntakeResponseFixture(responseFile: string, status: number, response: unknown) {
  const bytes = Buffer.from(JSON.stringify(response));
  await writeFile(responseFile, bytes, { flag: 'wx', mode: 0o600 });
  const { dev, ino } = await lstat(responseFile, { bigint: true });
  return { status, responseFile, responseBytes: bytes.length, responseDev: dev.toString(), responseIno: ino.toString(),
    responseSha256: hash(bytes) };
}

export function withoutPosixOwnership(t: TestContext) {
  const uid = Object.getOwnPropertyDescriptor(process, 'getuid');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'getuid', { configurable: true, value: undefined });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => {
    if (uid) Object.defineProperty(process, 'getuid', uid);
    else Reflect.deleteProperty(process, 'getuid');
    Object.defineProperty(process, 'platform', platform);
  });
}
