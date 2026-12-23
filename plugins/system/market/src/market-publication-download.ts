import { lstat, mkdir, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import type { SelectedDirectoryTarget } from '@hikoo-core/ai-law-contracts';
import { hash, MarketInstallError, safePackagePath, type InstallFile } from '@hikoo-plugins/system-shared';
import type { PublicationReview } from './market-publication.js';
import { publicationDirectory, verifyPublicationFile, withPublicationDiskOutcome, zeroPublicationFile,
  type PublicationDiskOutcome, type PublicationFileIdentity, type PublicationIdentity,
  type PublicationRetainedEntry } from './market-publication-files.js';

export interface PublicationDownloadBinding { origin: string; accountId: string; draftId: string }
export interface PublicationDownloadRequest extends PublicationDownloadBinding, Omit<SelectedDirectoryTarget, 'path'> {
  directory: string;
}
export interface PublicationDownloadReceipt extends PublicationDownloadBinding {
  directory: string; fileCount: number; itemId: string; version: string;
}

type DraftFile = { path: string; mode?: string | null; after_base64?: string | null };
type EmptyDirectory = { directory: string; identity: PublicationIdentity; parent: PublicationIdentity };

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
  await verifyEmptyPublicationDirectory(target);
  return target;
}

const changed = () => invalid('所选目录或其父目录已变动，请重新选择保存位置。');
const unsafe = () => invalid('所选目录或其子目录已变动，已停止保存。');

async function verifyDownloadDirectory(target: EmptyDirectory) {
  await publicationDirectory(dirname(target.directory), target.parent);
  await publicationDirectory(target.directory, target.identity);
}

export async function verifyEmptyPublicationDirectory(target: EmptyDirectory) {
  let names;
  try {
    await verifyDownloadDirectory(target);
    names = await readdir(target.directory);
    await verifyDownloadDirectory(target);
  } catch {
    throw changed();
  }
  if (names.length) throw invalid('所选目录非空，请选择空目录以免覆盖现有文件。');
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

const downloadErrors: Record<string, string> = {
  EACCES: 'Hikoo 没有所选文件夹的写入权限。请换一个有权限的空文件夹再试。',
  EPERM: 'Hikoo 没有所选文件夹的写入权限。请换一个有权限的空文件夹再试。',
  ENOSPC: '当前磁盘空间不足。请清理出一些空间后再试。',
  ENOENT: '所选文件夹不存在或已被移除。请重新选择一个空文件夹再试。',
  EROFS: '所选目录处于只读状态。请换一个可写文件夹再试。',
  EEXIST: '目标目录里已有同名文件。请换一个空文件夹再试。',
};
const downloadError = (error: unknown) => {
  if (error instanceof MarketInstallError) return error;
  const hint = downloadErrors[(error as NodeJS.ErrnoException)?.code ?? ''];
  return invalid('草稿文件没能保存，' + (hint ?? '请确认所选文件夹可写入后再试。'));
};

export async function stagePublicationDownload(target: EmptyDirectory, tree: ReturnType<typeof publicationDownloadTree>) {
  const { directory } = target;
  const directories = new Map<string, PublicationIdentity>();
  const files: Array<{ handle: FileHandle; receipt: PublicationRetainedEntry; identity?: PublicationFileIdentity }> = [];
  const retained: PublicationRetainedEntry[] = [{ path: '.', kind: 'directory', state: 'unconfirmed' }];
  const verifyParent = async (path: string) => {
    await verifyDownloadDirectory(target);
    const segments = path.split('/');
    segments.pop();
    let relativePath = '';
    for (const segment of segments) {
      relativePath = relativePath ? relativePath + '/' + segment : segment;
      const identity = directories.get(relativePath);
      if (!identity) throw unsafe();
      await publicationDirectory(join(directory, relativePath), identity);
    }
  };
  const verifyFile = async (path: string, handle: FileHandle, identity: PublicationFileIdentity) => {
    await verifyParent(path);
    verifyPublicationFile(await lstat(join(directory, path), { bigint: true }), identity);
    verifyPublicationFile(await handle.stat({ bigint: true }), identity);
  };
  const closeFiles = async () => {
    const closed = await Promise.allSettled(files.map(({ handle }) => handle.close()));
    const failure = closed.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  };
  const withdraw = async (): Promise<PublicationDiskOutcome> => {
    let reason = files.length ? '本次打开的文件已验零，原导出路径记录保留。' : '在写入草稿文件前停止，保留目录记录。';
    try {
      for (const { handle, identity, receipt } of files) {
        try {
          if (!identity) throw unsafe();
          await zeroPublicationFile(handle, identity, receipt);
        } catch (error) {
          reason = `${receipt.path} 撤回停止（${(error as NodeJS.ErrnoException).code ?? (error as Error).message}），后续文件的数据状态未确认。`;
          break;
        }
      }
    } finally {
      await closeFiles().catch(() => { reason += ' 部分文件句柄的关闭状态未确认。'; });
    }
    return { directory, truncated: files.some(({ receipt }) => receipt.truncated),
      verifiedZero: files.every(({ receipt }) => receipt.verifiedZero), cleaned: false, retained, reason };
  };

  try {
    await verifyEmptyPublicationDirectory(target);
    for (const path of tree.directories) {
      if (!safeDownloadPath(path)) throw unsafe();
      await verifyParent(path);
      const destination = join(directory, path);
      await mkdir(destination, { mode: 0o700 });
      retained.push({ path, kind: 'directory', state: 'unconfirmed' });
      await verifyParent(path);
      const identity = await publicationDirectory(destination);
      if ((process.getuid && identity.uid !== BigInt(process.getuid())) ||
          (process.platform !== 'win32' && (identity.mode & 0o7777n) !== 0o700n) ||
          (await readdir(destination)).length) throw unsafe();
      directories.set(path, identity);
    }
    for (const { path, bytes, mode } of tree.files) {
      if (!safeDownloadPath(path)) throw unsafe();
      await verifyParent(path);
      const handle = await open(join(directory, path), 'wx', 0o600);
      const receipt: PublicationRetainedEntry = { path, kind: 'file', state: 'unconfirmed', truncated: false, verifiedZero: false };
      const file: typeof files[number] = { handle, receipt };
      files.push(file);
      retained.push(receipt);
      const { dev, ino } = await handle.stat({ bigint: true });
      const empty = file.identity = { dev, ino, size: 0n };
      await verifyFile(path, handle, empty);
      const written = { ...empty, size: BigInt(bytes.length) };
      try {
        await handle.writeFile(bytes);
        file.identity = written;
      } catch (error) {
        const partial = await handle.stat({ bigint: true });
        if (partial.size <= written.size) {
          verifyPublicationFile(partial, { ...empty, size: partial.size });
          file.identity = { ...empty, size: partial.size };
        }
        throw error;
      }
      await verifyFile(path, handle, written);
      await handle.chmod(mode);
    }
  } catch (error) {
    throw withPublicationDiskOutcome(downloadError(error), 'rollback', await withdraw());
  }

  let published: Promise<void> | undefined, withdrawal: Promise<PublicationDiskOutcome> | undefined;
  const rollback = () => withdrawal ??= withdraw();
  const deadline = setTimeout(() => { void rollback(); }, 30_000);
  deadline.unref();
  const commit = async () => {
    clearTimeout(deadline);
    if (withdrawal) throw withPublicationDiskOutcome(invalid('等待确认保存超时。'), 'rollback', await withdrawal);
    try {
      await verifyDownloadDirectory(target);
      for (const [path, identity] of directories) {
        await verifyParent(path);
        await publicationDirectory(join(directory, path), identity);
      }
      for (const { handle, receipt, identity } of files) await verifyFile(receipt.path, handle, identity!);
      await closeFiles();
    } catch (error) {
      throw withPublicationDiskOutcome(downloadError(error), 'rollback', await rollback());
    }
  };
  return {
    commit() {
      return published ??= commit();
    },
    async rollback() {
      clearTimeout(deadline);
      if (!published) return rollback();
    },
  };
}
