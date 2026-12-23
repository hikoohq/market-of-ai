import type { BigIntStats } from 'node:fs';
import { lstat, realpath, type FileHandle } from 'node:fs/promises';
import { isVortexError, VortexError } from '@hikoo-core/ai-law-contracts';
import { MarketInstallError } from '@hikoo-plugins/system-shared';

export interface PublicationRetainedEntry {
  path: string;
  kind: 'file' | 'directory' | 'unknown';
  state: 'retained' | 'unconfirmed';
  truncated?: boolean;
  verifiedZero?: boolean;
}

export interface PublicationDiskOutcome {
  directory: string;
  truncated: boolean;
  verifiedZero: boolean;
  cleaned: boolean;
  retained: PublicationRetainedEntry[];
  reason: string;
  receiptMissing?: true;
}

export type PublicationIdentity = { dev: bigint; ino: bigint };
export type PublicationFileIdentity = PublicationIdentity & { size: bigint };

function samePublicationEntry(actual: PublicationIdentity, expected: PublicationIdentity) {
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

export async function publicationDirectory(path: string, expected?: PublicationIdentity) {
  const entry = await lstat(path, { bigint: true });
  if (entry.isDirectory() && (!expected || samePublicationEntry(entry, expected))) {
    const canonical = await realpath(path);
    if (canonical === path || (process.platform === 'darwin' && canonical.normalize('NFC') === path.normalize('NFC'))) return entry;
  }
  throw new MarketInstallError('PUBLICATION_DRAFT_INVALID', '草稿目录已变动，操作已停止。');
}

export function verifyPublicationFile(entry: BigIntStats, expected: PublicationFileIdentity) {
  if (!entry.isFile() || entry.nlink !== 1n || !samePublicationEntry(entry, expected) || entry.size !== expected.size) {
    throw new MarketInstallError('PUBLICATION_DRAFT_INVALID', '草稿文件身份或大小已变动，操作已停止。');
  }
}

export async function zeroPublicationFile(file: FileHandle, expected: PublicationFileIdentity, receipt: PublicationRetainedEntry) {
  verifyPublicationFile(await file.stat({ bigint: true }), expected);
  await file.truncate(0);
  receipt.truncated = true;
  verifyPublicationFile(await file.stat({ bigint: true }), { ...expected, size: 0n });
  receipt.verifiedZero = true;
}

export function withPublicationDiskOutcome(error: unknown, key: 'rollback' | 'cache', outcome: PublicationDiskOutcome) {
  const vortex = isVortexError(error) ? error : undefined;
  const details = vortex?.details ?? (error instanceof MarketInstallError ? { code: error.code } : undefined);
  return new VortexError(vortex?.code ?? 'FAILED_PRECONDITION',
    error instanceof Error ? error.message : String(error), { ...details, [key]: outcome });
}
