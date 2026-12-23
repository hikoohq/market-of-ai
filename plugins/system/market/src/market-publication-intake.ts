import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { hash, MarketInstallError } from '@hikoo-plugins/system-shared';
import { publicationDirectory, verifyPublicationFile, withPublicationDiskOutcome, zeroPublicationFile,
  type PublicationDiskOutcome, type PublicationFileIdentity, type PublicationRetainedEntry } from './market-publication-files.js';

export interface PublicationIntakeFileResponse {
  status: number;
  responseFile?: string;
  responseBytes?: number;
  responseDev?: string;
  responseIno?: string;
  responseSha256?: string;
}

export interface PublicationIntakePreflight {
  verifyDraft: () => Promise<void>;
  verifyDestination: () => void | Promise<void>;
}

type IntakeFile = { name: string; identity: PublicationFileIdentity };
const invalid = () => new MarketInstallError('PUBLICATION_DRAFT_INVALID', '无法核验市场草稿缓存目录或响应文件，操作已停止。');
const maxResponseBytes = 160 * 1024 * 1024; // Host file response limit.
const safeOpenFlags = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

async function readResponse(responseFile: string, result: PublicationIntakeFileResponse) {
  const { responseBytes: size, responseDev: dev, responseIno: ino, responseSha256: digest } = result;
  if (result.responseFile !== responseFile || size === undefined || !Number.isSafeInteger(size) ||
      size < 0 || size > maxResponseBytes || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) throw invalid();
  const selected = await lstat(responseFile, { bigint: true }).catch(() => { throw invalid(); });
  const identity = { dev: selected.dev, ino: selected.ino, size: BigInt(size) };
  if (String(selected.dev) !== dev || String(selected.ino) !== ino) throw invalid();
  verifyPublicationFile(selected, identity);
  const handle = await open(responseFile, constants.O_RDONLY | safeOpenFlags).catch(() => { throw invalid(); });
  try {
    verifyPublicationFile(await handle.stat({ bigint: true }), identity);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    verifyPublicationFile(await handle.stat({ bigint: true }), identity);
    verifyPublicationFile(await lstat(responseFile, { bigint: true }), identity);
    if (hash(bytes) !== digest) throw invalid();
    return { bytes, identity };
  } finally {
    await handle.close();
  }
}

async function cleanIntake(directory: string, entries: IntakeFile[], verifyDirectory: () => Promise<void>): Promise<PublicationDiskOutcome> {
  const root: PublicationRetainedEntry = { path: '.', kind: 'directory', state: 'unconfirmed' };
  const files: Array<IntakeFile & { path: string; record: PublicationRetainedEntry }> = entries.map(entry => ({
    ...entry, path: join(directory, entry.name),
    record: { path: entry.name, kind: 'file', state: 'unconfirmed', truncated: false, verifiedZero: false },
  }));
  const remaining = new Map(files.map(file => [file.name, file.record]));
  let extra: PublicationRetainedEntry[] = [];
  let inventoried = false;

  const verifyContents = async () => {
    root.state = 'unconfirmed';
    await verifyDirectory();
    const names = await readdir(directory);
    await verifyDirectory();
    root.state = 'retained';
    inventoried = true;
    extra = names.filter(name => !remaining.has(name)).map(path => ({ path, kind: 'unknown', state: 'retained' }));
    if (extra.length || names.length !== remaining.size) {
      for (const [name, record] of remaining) {
        if (!names.includes(name)) record.state = 'unconfirmed';
      }
      throw invalid();
    }
  };
  const verifyName = async (file: typeof files[number], zero = false) => {
    file.record.state = 'unconfirmed';
    if (zero) file.record.verifiedZero = false;
    verifyPublicationFile(await lstat(file.path, { bigint: true }), { ...file.identity, size: zero ? 0n : file.identity.size });
    file.record.state = 'retained';
    if (zero) file.record.verifiedZero = true;
  };

  let step = '核对临时目录';
  try {
    await verifyContents();
    for (const file of files) await verifyName(file);
    for (const file of files) {
      step = '清空并验零 ' + file.name;
      await verifyContents();
      await verifyName(file);
      const handle = await open(file.path, constants.O_RDWR | safeOpenFlags);
      try {
        await verifyDirectory();
        await verifyName(file);
        await zeroPublicationFile(handle, file.identity, file.record);
      } finally {
        await handle.close();
      }
    }
    step = '逐件验零后复核';
    await verifyContents();
    for (const file of files) await verifyName(file, true);
    for (const file of files) {
      step = '移除 ' + file.name;
      await verifyContents();
      await verifyName(file, true);
      await unlink(file.path);
      remaining.delete(file.name);
    }
    step = '移除本次临时目录';
    await verifyContents();
    await rmdir(directory);
    return { directory, truncated: true, verifiedZero: true, cleaned: true, retained: [],
      reason: '本次请求、响应均已验零，缓存文件和临时目录已移除。' };
  } catch (error) {
    return { directory, truncated: files.some(file => file.record.truncated), verifiedZero: files.every(file => file.record.verifiedZero),
      cleaned: false, retained: [root, ...remaining.values(), ...extra], ...(inventoried ? {} : { receiptMissing: true }),
      reason: `${step}时停止（${(error as NodeJS.ErrnoException).code ?? (error as Error).message}）。` };
  }
}

export async function receivePublicationIntake(home: string, payload: unknown,
  request: (files: { bodyFile?: string; responseFile: string }) => Promise<PublicationIntakeFileResponse>,
  beforeRequest?: PublicationIntakePreflight) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  let intake = await realpath(home);
  let parent = await publicationDirectory(intake);
  for (const segment of ['cache', 'market', 'intake']) {
    await publicationDirectory(intake, parent);
    intake = join(intake, segment);
    await mkdir(intake, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    parent = await publicationDirectory(intake);
  }
  let directory: string | undefined;
  let requested = false;
  let cache: PublicationDiskOutcome | undefined;
  try {
    await publicationDirectory(intake, parent);
    const scope = await mkdtemp(join(intake, 'publication-'));
    directory = scope;
    const identity = await publicationDirectory(scope);
    const verifyDirectory = async () => {
      try {
        await publicationDirectory(intake, parent);
        const current = await publicationDirectory(scope, identity);
        if ((process.platform !== 'win32' && (current.mode & 0o7777n) !== 0o700n) ||
            (process.getuid && current.uid !== BigInt(process.getuid()))) throw invalid();
      } catch {
        throw invalid();
      }
    };
    const files: IntakeFile[] = [];
    const bodyFile = payload === undefined ? undefined : join(scope, 'request.json');
    if (bodyFile) {
      const bytes = Buffer.from(JSON.stringify(payload));
      await verifyDirectory();
      const handle = await open(bodyFile, 'wx', 0o600);
      try {
        const created = await handle.stat({ bigint: true });
        await verifyDirectory();
        verifyPublicationFile(await lstat(bodyFile, { bigint: true }), { ...created, size: 0n });
        await handle.writeFile(bytes);
        const written = { dev: created.dev, ino: created.ino, size: BigInt(bytes.length) };
        verifyPublicationFile(await handle.stat({ bigint: true }), written);
        files.push({ name: 'request.json', identity: written });
      } finally {
        await handle.close();
      }
    }

    await beforeRequest?.verifyDraft();
    await verifyDirectory();
    if (bodyFile) verifyPublicationFile(await lstat(bodyFile, { bigint: true }), files[0].identity);
    await beforeRequest?.verifyDestination();
    const responseFile = join(scope, 'response.json');
    requested = true;
    const result = await request({ responseFile, ...(bodyFile && { bodyFile }) });
    await verifyDirectory();
    const response = await readResponse(responseFile, result);
    await verifyDirectory();
    const body: unknown = response.bytes.length ? JSON.parse(response.bytes.toString('utf8')) : undefined;
    files.push({ name: 'response.json', identity: response.identity });
    cache = await cleanIntake(scope, files, verifyDirectory);
    if (!cache.cleaned) throw invalid();
    return { status: result.status, body, cache };
  } catch (error) {
    throw withPublicationDiskOutcome(error, 'cache', cache ?? {
      directory: directory ?? intake, truncated: false, verifiedZero: false, cleaned: false,
      retained: [
        { path: directory ? '.' : 'publication-*', kind: 'directory', state: 'unconfirmed' },
        ...(payload === undefined ? [] : [{ path: 'request.json', kind: 'file', state: 'unconfirmed', verifiedZero: false } as const]),
        ...(requested ? [{ path: 'response.json', kind: 'file', state: 'unconfirmed', verifiedZero: false } as const] : []),
      ],
      reason: requested ? '响应核验尚未完成，本次缓存保留，数据状态未确认。' : '取件前已停止，本次临时目录保留。',
      ...(directory === undefined && { receiptMissing: true }),
    });
  }
}
