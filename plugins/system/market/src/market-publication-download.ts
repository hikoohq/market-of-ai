import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import type { SelectedDirectoryTarget } from '@hikoo-core/ai-law-contracts';
import { hash } from '@hikoo-plugins/system-shared';
import { MarketInstallError, type InstallFile } from '@hikoo-plugins/system-shared';
import { safePackagePath } from '@hikoo-plugins/system-shared';
import type { PublicationReview } from './market-publication.js';
import { publicationDownloadWorker } from './market-publication-download-worker.js';
import { publicationWorkerOutcome, startPublicationWorker, withPublicationDiskOutcome,
  type PublicationRetainedEntry } from './market-publication-worker.js';

export interface PublicationDownloadBinding { origin: string; accountId: string; draftId: string }
export interface PublicationDownloadRequest extends PublicationDownloadBinding, Omit<SelectedDirectoryTarget, 'path'> {
  directory: string;
}
export interface PublicationDownloadReceipt extends PublicationDownloadBinding {
  directory: string; fileCount: number; itemId: string; version: string;
}

type DraftFile = { path: string; mode?: string | null; after_base64?: string | null };
type DirectoryIdentity = { dev: bigint; ino: bigint };
type EmptyDirectory = { directory: string; identity: DirectoryIdentity; parent: DirectoryIdentity };

const invalid = (message: string) => new MarketInstallError('PUBLICATION_DRAFT_INVALID', message);
const destinationInvalid = () => invalid('请选择一个已存在的空目录，不能使用符号链接。');

export async function emptyPublicationDirectory(selection: SelectedDirectoryTarget): Promise<EmptyDirectory> {
  const input = selection.path;
  if (!isAbsolute(input) || input.includes('\0')) throw destinationInvalid();
  const selected = resolve(input);
  const unavailable = (error: NodeJS.ErrnoException): never => {
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EMLINK'].includes(error.code ?? '')) throw destinationInvalid();
    throw error;
  };
  const parentDirectory = await realpath(dirname(selected)).catch(unavailable);
  const directory = join(parentDirectory, basename(selected));
  const [child, parent] = await Promise.all([
    lstat(directory, { bigint: true }).catch(unavailable),
    lstat(parentDirectory, { bigint: true }).catch(unavailable),
  ]);
  if (!child.isDirectory() || !parent.isDirectory()) throw destinationInvalid();
  if (String(child.dev) !== selection.dev || String(child.ino) !== selection.ino ||
      String(parent.dev) !== selection.parentDev || String(parent.ino) !== selection.parentIno) {
    throw invalid('所选目录或其父目录已变动，请重新选择保存位置。');
  }
  const target = { directory: await realpath(directory).catch(unavailable),
    identity: { dev: child.dev, ino: child.ino }, parent: { dev: parent.dev, ino: parent.ino } };
  verifyEmptyPublicationDirectory(target);
  return target;
}

export function verifyEmptyPublicationDirectory(target: EmptyDirectory) {
  const same = (left: DirectoryIdentity, right: DirectoryIdentity) => left.dev === right.dev && left.ino === right.ino;
  const changed = () => invalid('所选目录或其父目录已变动，请重新选择保存位置。');
  const verify = () => {
    const directory = lstatSync(target.directory, { bigint: true });
    const parent = lstatSync(dirname(target.directory), { bigint: true });
    if (!directory.isDirectory() || !parent.isDirectory() ||
        !same(directory, target.identity) || !same(parent, target.parent) ||
        realpathSync(target.directory) !== target.directory) throw changed();
  };
  try {
    verify();
    const names = readdirSync(target.directory);
    verify();
    if (names.length) throw invalid('所选目录非空，请选择空目录以免覆盖现有文件。');
  } catch (error) {
    if (error instanceof MarketInstallError) throw error;
    throw changed();
  }
}

function safeDownloadPath(path: string) {
  if (!safePackagePath(path) || /\p{Cc}/u.test(path)) return false;
  return process.platform !== 'win32' || path.split('/').every(part =>
    !/[<>"|?*]|[ .]$/.test(part) && !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part));
}

export function publicationDownloadTree(review: PublicationReview, files: DraftFile[]) {
  const root = review.item_id + '/';
  const payload = root + 'payload/';
  const prefix = review.item_id.startsWith('skills/') && files.some(({ path, mode }) => mode && path.startsWith(payload))
    ? payload : root;
  const reviewed = new Map(review.files.map(file => [file.path, file]));
  if (files.length !== review.files.length || reviewed.size !== review.files.length) {
    throw invalid('草稿文件清单与送审预览不符，请先读回草稿。');
  }
  const entries: InstallFile[] = [];
  for (const file of files) {
    const prior = reviewed.get(file.path);
    reviewed.delete(file.path);
    if (!safeDownloadPath(file.path) || !file.path.startsWith(root)) {
      throw invalid('草稿含有不安全的文件路径。');
    }
    if (!prior || file.after_base64 === undefined || (file.mode ?? undefined) !== prior.mode) {
      throw invalid('草稿文件清单与送审预览不符，请先读回草稿。');
    }
    if (file.after_base64 === null && file.mode == null && prior.change === 'removed') continue;
    if (file.mode !== '100644' && file.mode !== '100755') {
      throw invalid('草稿含有符号链接或不支持的文件模式。');
    }
    const encoded = file.after_base64 ?? '';
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded || bytes.length !== prior.bytes || hash(bytes) !== prior.sha256) {
      throw invalid('草稿文件摘要与送审预览不符，请先读回草稿。');
    }
    if (file.path.startsWith(prefix)) entries.push({
      path: file.path.slice(prefix.length), bytes, mode: file.mode === '100755' ? 0o755 : 0o644,
    });
  }
  if (!entries.length) throw invalid('当前草稿没有可下载的原件。');

  const paths = new Set(entries.map(file => file.path));
  const directories = new Set<string>();
  for (const file of entries) {
    for (let parent = posix.dirname(file.path); parent !== '.'; parent = posix.dirname(parent)) {
      if (paths.has(parent)) throw invalid('草稿文件与目录的路径冲突。');
      directories.add(parent);
    }
  }
  return { files: entries, directories: [...directories].sort() };
}

export async function stagePublicationDownload(target: EmptyDirectory, tree: ReturnType<typeof publicationDownloadTree>) {
  const { directory, identity, parent } = target;
  const worker = await startPublicationWorker(directory, publicationDownloadWorker);
  const retained: PublicationRetainedEntry[] = [
    { path: '.', kind: 'directory', state: 'unconfirmed' },
    ...tree.directories.map(path => ({ path, kind: 'directory', state: 'unconfirmed' } as const)),
    ...tree.files.map(({ path }) => ({ path, kind: 'file', state: 'unconfirmed', verifiedZero: false } as const)),
  ];
  const outcome = (result: unknown) => publicationWorkerOutcome(directory, result, retained, false);
  try {
    await worker.command({ type: 'prepare', root: { directory, identity, parent }, tree }, 'prepared');
  } catch (error) {
    await worker.stop();
    throw withPublicationDiskOutcome(error, 'rollback', outcome(error));
  }

  let finished = false;
  return {
    async commit() {
      finished = true;
      try {
        await worker.command({ type: 'commit' }, 'committed');
        await worker.waitForExit();
      } catch (error) {
        throw withPublicationDiskOutcome(error, 'rollback', outcome(error));
      } finally {
        await worker.stop();
      }
    },
    async rollback() {
      if (finished) return;
      finished = true;
      try {
        const reply = await worker.command({ type: 'rollback' }, 'rolledBack');
        return outcome(reply.outcome);
      } catch (error) {
        return outcome(error);
      } finally {
        await worker.stop();
      }
    },
  };
}
