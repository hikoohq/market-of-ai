import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { claudeConfigDir } from "./native.js";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import {
  invalidArgument,
  type HarnessLocation,
  type HarnessLocationOptions,
  type HarnessLoginShareOptions,
  type HarnessLoginStatus,
  type HarnessLoginStatusOptions,
} from "@hikoo-core/ai-law-contracts";
import {
  buildIsolatedEnv, ensureDir, findPathExecutables, isExecutableFile, runProcess,
} from "@hikoo-core/ai-tide-core";
import { commonCliExtraDirs, linkLoginFile, syncNativeExtensionLinks } from "@hikoo-core/ai-tide-core/adapter";

export const CLAUDE_TARGET_ID = "claude-code-cli" as const;

const versionDirectory = /^v?(\d+\.\d+\.\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function compareVersionPartsDesc(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const left = a[i], right = b[i];
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left), rightNumeric = /^\d+$/.test(right);
    if (leftNumeric !== rightNumeric) return leftNumeric ? 1 : -1;
    if (leftNumeric) {
      const leftNumber = BigInt(left), rightNumber = BigInt(right);
      if (leftNumber !== rightNumber) return leftNumber < rightNumber ? 1 : -1;
    } else {
      return left < right ? 1 : -1;
    }
  }
  return b.length - a.length;
}

export function compareSemverDesc(a: string, b: string): number {
  const left = versionDirectory.exec(a), right = versionDirectory.exec(b);
  if (!left || !right)
    return Number(Boolean(right)) - Number(Boolean(left)) || b.localeCompare(a);
  const core = compareVersionPartsDesc(left[1].split("."), right[1].split("."));
  if (core !== 0) return core;
  const leftPrerelease = left[2], rightPrerelease = right[2];
  if (!leftPrerelease || !rightPrerelease)
    return Number(Boolean(leftPrerelease)) - Number(Boolean(rightPrerelease));
  return compareVersionPartsDesc(leftPrerelease.split("."), rightPrerelease.split("."));
}

/** Find standalone `claude` CLI plus binaries bundled inside Claude Desktop on macOS. */
export async function discoverClaudeExecutables(): Promise<string[]> {
  const home = homedir();
  const extraDirs = commonCliExtraDirs();
  const candidates: string[] = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map(dir => resolve(dir, "claude")),
    ...extraDirs.map(dir => resolve(dir, "claude")),
    ...(await findPathExecutables(["claude"])),
    join(home, ".local", "bin", "claude"),
    join(home, ".claude", "local", "claude"),
  ];

  const desktopCandidates = new Set<string>();
  if (process.platform === "darwin") {
    const desktopRoot = join(home, "Library", "Application Support", "Claude", "claude-code");
    const versions = await readdir(desktopRoot).catch(() => []);
    for (const ver of versions.sort(compareSemverDesc)) {
      const verDir = join(desktopRoot, ver);
      desktopCandidates.add(join(verDir, "claude.app", "Contents", "MacOS", "claude"));
      desktopCandidates.add(join(verDir, "claude"));
      const subdirs = await readdir(verDir).catch(() => []);
      for (const sub of subdirs) {
        desktopCandidates.add(join(verDir, sub, "claude.app", "Contents", "MacOS", "claude"));
        desktopCandidates.add(join(verDir, sub, "claude"));
      }
    }
  }

  const versioned = (path: string) => /(?:^|[\\/])v?\d+\.\d+\.\d+(?:[-+][^\\/]+)?(?:[\\/]|$)/.test(path);
  // A Desktop binary can also be on PATH. Keep it in the version-ordered scan.
  const ordered = [...candidates.filter(candidate => !desktopCandidates.has(candidate)), ...desktopCandidates];
  ordered.sort((a, b) => Number(versioned(a)) - Number(versioned(b)));
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of ordered) {
    if (!(await isExecutableFile(candidate))) continue;
    const canonical = await realpath(candidate).catch(() => resolve(candidate));
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    unique.push(candidate);
  }
  return unique;
}

export async function claudeLocation({ installation, harnessDir, identityProfileDir }: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== CLAUDE_TARGET_ID) {
    throw invalidArgument("Expected a Claude Code installation.");
  }
  const home = homedir();
  const nativeDir = claudeConfigDir();
  if (identityProfileDir) {
    if (!isAbsolute(identityProfileDir) || (harnessDir !== undefined && !isAbsolute(harnessDir)))
      throw invalidArgument("Profile directories must be absolute.");
    const tempDir = join(harnessDir ?? identityProfileDir, "tmp");
    return { nativeDir, environment: { configDir: identityProfileDir, dataDir: identityProfileDir, tempDir,
      ...(harnessDir && resolve(harnessDir) !== resolve(identityProfileDir) && { accountDir: identityProfileDir, stateDir: harnessDir }),
      env: { HOME: home, CLAUDE_CONFIG_DIR: identityProfileDir, TMPDIR: tempDir } } };
  }
  if (harnessDir === undefined) {
    return { nativeDir, environment: { env: { HOME: home, ...(process.env.CLAUDE_CONFIG_DIR && { CLAUDE_CONFIG_DIR: nativeDir }) } } };
  }
  if (typeof harnessDir !== "string" || !isAbsolute(harnessDir)) {
    throw invalidArgument("harnessDir must be absolute.");
  }
  return {
    nativeDir,
    environment: {
      configDir: harnessDir,
      dataDir: harnessDir,
      env: {
        HOME: home,
        CLAUDE_CONFIG_DIR: harnessDir,
      },
    },
  };
}

async function pathExists(filePath: string): Promise<boolean> {
  return lstat(filePath).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}

const nativeExtensionsFiles = ["settings.json", "plugins", "commands", "agents", "hooks", "skills", "CLAUDE.md"];

export async function shareClaudeLogin({ nativeDir, harnessDir, identityProfileDir, nativeExtensions }: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
  if (identityProfileDir) {
    await ensureDir(join(harnessDir, "tmp"));
    return;
  }
  await syncNativeExtensionLinks(nativeDir, harnessDir, nativeExtensionsFiles, nativeExtensions !== false);
  const source = join(nativeDir, ".credentials.json");
  if (await pathExists(source)) await linkLoginFile(source, join(harnessDir, ".credentials.json"));
}

function parseJsonObject(output: string): Record<string, unknown> | null {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(output.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function claudeLoginStatus({
  installation,
  environment,
}: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") {
    throw invalidArgument("Expected a login environment.");
  }
  const env = buildIsolatedEnv(process.env, environment.env);
  if (environment.configDir) env.CLAUDE_CONFIG_DIR = environment.configDir;
  const entry = installation?.entryPath || (await findPathExecutables(["claude"], { env, extraDirs: commonCliExtraDirs() }))[0];
  if (!entry) return { state: "unknown" };

  const result = await runProcess(entry, ["auth", "status", "--json"], { env, timeoutMs: 6_000 });
  const { loggedIn, email, authMethod } = parseJsonObject(`${result.stdout}\n${result.stderr}`) ?? {};
  if (typeof loggedIn !== "boolean") return { state: "unknown" };
  return {
    state: loggedIn ? "logged-in" : "logged-out",
    ...(typeof email === "string" ? { accountLabel: email } : {}),
    ...(loggedIn && authMethod === "claude.ai" ? { method: "browser" } : {}),
  };
}
