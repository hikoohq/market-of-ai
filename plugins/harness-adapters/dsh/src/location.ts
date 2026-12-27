import { lstat, readFile, readlink, realpath, rm, stat, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { splitFrontmatter } from "@hikoo-core/ai-scroll-spec";
import {
  failedPrecondition, invalidArgument,
  type HarnessLocation, type HarnessLocationOptions,
  type HarnessLoginShareOptions, type HarnessLoginStatus, type HarnessLoginStatusOptions,
} from "@hikoo-core/ai-law-contracts";
import { ensureDir, KeyedSerialQueue, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { linkLoginFile } from "@hikoo-core/ai-tide-core/adapter";
import { asRecord, DSH_TARGET_ID, dshEnv, nativeDshHome } from "./shared.js";

const CREDENTIALS_FILE = ".credentials.yaml";

export async function dshLocation({ installation, harnessDir, identityProfileDir }: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== DSH_TARGET_ID) {
    throw invalidArgument("Expected a DeepSeek Harness (dsh) installation.");
  }
  const home = homedir();
  const nativeDir = nativeDshHome();
  harnessDir ??= identityProfileDir;
  if (harnessDir === undefined) {
    return { nativeDir, environment: { env: { HOME: home, DSH_HOME: nativeDir } } };
  }
  if (typeof harnessDir !== "string" || !isAbsolute(harnessDir)) {
    throw invalidArgument("harnessDir must be absolute.");
  }
  const cacheDir = join(harnessDir, "cache");
  const tempDir = join(harnessDir, "tmp");
  return {
    nativeDir,
    environment: {
      homeDir: home,
      configDir: harnessDir,
      dataDir: harnessDir,
      stateDir: harnessDir,
      cacheDir,
      tempDir,
      env: {
        HOME: home,
        DSH_HOME: harnessDir,
        TMPDIR: tempDir,
      },
    },
  };
}

export async function shareDshLogin({ nativeDir, harnessDir, identityProfileDir }: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
  if (identityProfileDir === harnessDir) return;
  const target = join(harnessDir, CREDENTIALS_FILE);
  const source = join(identityProfileDir ?? nativeDir, CREDENTIALS_FILE);
  const inspect = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!(await inspect(source))?.isFile()) {
    if (identityProfileDir) throw failedPrecondition("Log in with the isolated DeepSeek Harness identity.", {
      code: "LOGIN_REQUIRED", loginMode: "identity",
    });
    throw failedPrecondition("Log in with DeepSeek Harness (dsh) before sharing credentials.", { code: "LOGIN_REQUIRED" });
  }
  if (resolve(source) === resolve(target)) return;
  const existing = await inspect(target);
  if (existing && !existing.isSymbolicLink()) {
    throw failedPrecondition("Cannot share the dsh login because the target already contains a local .credentials.yaml file.");
  }
  await linkLoginFile(source, target, { replaceSymlink: true });
  if (!identityProfileDir) {
    await patchSyncQueue.run(resolve(harnessDir), () => syncDshPatchFiles(nativeDir, harnessDir));
  }
}

const SHARED_PATCHES_MARKER = ".hikoo-shared-patches.json";
const patchSyncQueue = new KeyedSerialQueue();

async function readManagedSymlinks(markerPath: string): Promise<Record<string, string>> {
  try {
    const raw = await readFile(markerPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function isEmptyDshPatchTemplate(content: string): boolean {
  const stripped = content
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter(Boolean)
    .join("");
  return stripped === "" || stripped === "[]";
}

async function syncDshPatchFiles(nativeDir: string, harnessDir: string): Promise<void> {
  const markerPath = join(harnessDir, SHARED_PATCHES_MARKER);
  const managed = await readManagedSymlinks(markerPath);
  for (const rel of ["cordis.patch.yml", join("profiles", "acp", "cordis.patch.yml")]) {
    const updated = await syncDshPatchFile(join(nativeDir, rel), join(harnessDir, rel), managed[rel]);
    if (updated === managed[rel]) continue;
    if (updated === undefined) delete managed[rel];
    else managed[rel] = updated;
    if (Object.keys(managed).length > 0) {
      await writeJsonAtomic(markerPath, managed, { mode: 0o600 });
    } else {
      await rm(markerPath, { force: true });
    }
  }
}

async function syncDshPatchFile(
  nativePatch: string,
  targetPatch: string,
  recordedTarget?: string,
): Promise<string | undefined> {
  // Follow symlinks on the native source so dotfiles symlinks work.
  const nativeInfo = await stat(nativePatch).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" || error.code === "ENOTDIR" ? undefined : Promise.reject(error),
  );
  const targetInfo = await lstat(targetPatch).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" || error.code === "ENOTDIR" ? undefined : Promise.reject(error),
  );
  if (!nativeInfo?.isFile()) {
    if (targetInfo?.isSymbolicLink() && recordedTarget) {
      const currentLink = await readlink(targetPatch).catch(() => undefined);
      if (currentLink === recordedTarget) {
        await rm(targetPatch, { force: true });
      }
    }
    return;
  }

  if (targetInfo?.isSymbolicLink()) {
    if (!recordedTarget || (await readlink(targetPatch)) !== recordedTarget) return;
    await linkLoginFile(nativePatch, targetPatch, { replaceSymlink: true });
    return readlink(targetPatch);
  }

  if (targetInfo) {
    if (!targetInfo.isFile()) return;
    const content = await readFile(targetPatch, "utf8").catch(() => null);
    if (content === null || !isEmptyDshPatchTemplate(content)) return;
    await rm(targetPatch, { force: true });
  }

  await ensureDir(dirname(targetPatch));
  const nativeReal = await realpath(nativePatch);
  try {
    await symlink(nativeReal, targetPatch);
    return nativeReal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export async function readDshCredentials(path: string): Promise<Record<string, unknown>> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (!info?.isFile() || info.size === 0) return {};
  const content = await readFile(path, "utf8").catch(() => "");
  const trimmed = content.trim();
  if (!trimmed || trimmed === "{}" || trimmed === "[]") return {};
  try {
    const body = trimmed.replace(/^\uFEFF?(?:---[ \t]*\r?\n)?/, "").replace(/\r?\n\.\.\.[ \t]*\s*$/, "");
    const parsed = asRecord(splitFrontmatter(`---\n${body}\n---\n`, { label: "DSH credentials", maxAliasCount: 100 })?.data);
    if (!parsed) return {};
    const { version: _version, records, refs, ...legacy } = parsed;
    const entries = records || refs
      ? [...Object.entries(asRecord(records) ?? {}), ...Object.entries(asRecord(refs) ?? {}).map(([key, val]) => ["ref:" + key, val])]
      : Object.entries(legacy);
    return Object.fromEntries(entries.filter(([, value]) => {
      const token = asRecord(value)?.token;
      if (typeof token === "string" && !token.trim()) return false;
      return typeof value === "string" ? value.trim() : value && typeof value === "object" && Object.keys(value).length;
    }));
  } catch {
    return {};
  }
}

export async function dshLoginStatus({ environment }: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") {
    throw invalidArgument("Expected a login environment.");
  }
  const env = dshEnv(environment);
  if (env.DEEPSEEK_API_KEY?.trim()) return { state: "logged-in" };
  const root = env.DSH_HOME ?? nativeDshHome();
  if (Object.keys(await readDshCredentials(join(root, CREDENTIALS_FILE))).length) return { state: "logged-in" };
  return { state: "logged-out" };
}
