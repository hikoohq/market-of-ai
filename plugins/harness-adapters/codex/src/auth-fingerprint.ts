import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { HarnessEnvironmentSpec } from "@hikoo-core/ai-law-contracts";
import { asRecord } from "./app-server.js";
import { codexHistoryHome } from "./history.js";

const maxAuthBytes = 256 * 1024;
type FileVersion = { mtimeMs: number; ctimeMs: number; ino: number; size: number };
type AuthFingerprint = FileVersion & { realPath: string; fingerprint: string; switchedAtMs: number };
const cached = new Map<string, AuthFingerprint>();

function sameVersion(a: FileVersion, b: FileVersion): boolean {
  return a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino && a.size === b.size;
}

export async function codexAuthFingerprint(home: string): Promise<AuthFingerprint | null> {
  if (!isAbsolute(home)) return null;
  const authPath = join(home, "auth.json");
  try {
    const realPath = await realpath(authPath);
    const info = await stat(realPath);
    if (!info.isFile() || info.size > maxAuthBytes) return null;
    const previous = cached.get(authPath);
    if (previous?.realPath === realPath && sameVersion(previous, info)) return previous;
    const file = await open(realPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || !sameVersion(info, before)) return null;
      const bytes = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== before.size || !sameVersion(before, await file.stat()) || await realpath(authPath) !== realPath ||
          !sameVersion(before, await stat(realPath))) return null;
      const auth = asRecord(JSON.parse(bytes.subarray(0, offset).toString("utf8")));
      const tokens = asRecord(auth?.tokens);
      const id = [tokens?.account_id, tokens?.accountId, auth?.account_id]
        .find(value => typeof value === "string" && value.trim()) as string | undefined;
      if (!id) return null;
      const fingerprint = createHash("sha256").update("hikoo:codex-account:v1:" + id.trim()).digest("hex").slice(0, 16);
      const observation = { realPath, fingerprint, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, ino: before.ino, size: before.size,
        // On first sight, earlier rollouts have no known account provenance.
        switchedAtMs: previous?.fingerprint === fingerprint ? previous.switchedAtMs
          : previous ? Date.now() : Math.floor(before.mtimeMs) };
      cached.set(authPath, observation);
      return observation;
    } finally { await file.close(); }
  } catch { return null; }
}

export async function readCodexAccountFingerprint({ environment }: { environment?: HarnessEnvironmentSpec } = {}): Promise<string | null> {
  const home = environment ? codexHistoryHome(environment) : process.env.CODEX_HOME || codexHistoryHome();
  return (await codexAuthFingerprint(home))?.fingerprint ?? null;
}
