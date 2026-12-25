import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessEnvironmentSpec } from "@hikoo-core/ai-law-contracts";
import { buildIsolatedEnv } from "@hikoo-core/ai-tide-core";
import { commonCliExtraDirs } from "@hikoo-core/ai-tide-core/adapter";

export type CodebuddyProfile = {
  targetId: "codebuddy-cli" | "codebuddy-cn-cli";
  displayName: string;
  internal: boolean;
};
export const DEFAULT_CODEBUDDY_AUTH_ID = "Tencent-Cloud.coding-copilot" as const;

export function codebuddyExtraDirs(): string[] {
  return commonCliExtraDirs();
}

export function nativeCodebuddyConfigDir(): string {
  const fromEnv = process.env.CODEBUDDY_CONFIG_DIR?.trim();
  return fromEnv ? fromEnv : join(homedir(), ".codebuddy");
}

export function nativeCodebuddyAuthDir(): string {
  const home = homedir();
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth");
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    return join(localAppData, "CodeBuddyExtension", "Data", "Public", "auth");
  }
  const dataHome = process.env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  return join(dataHome, "CodeBuddyExtension", "Data", "Public", "auth");
}

export function codebuddyEnv(profile: CodebuddyProfile, environment?: HarnessEnvironmentSpec): Record<string, string> {
  const configDir = environment?.env?.CODEBUDDY_CONFIG_DIR ?? environment?.configDir ?? environment?.dataDir;
  const authFilePath = environment?.env?.CODEBUDDY_AUTH_FILE_PATH;
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    ...(profile.internal && { CODEBUDDY_INTERNET_ENVIRONMENT: environment?.env?.CODEBUDDY_INTERNET_ENVIRONMENT ?? "internal" }),
    HOME: environment?.homeDir ?? environment?.env?.HOME ?? homedir(),
    ...(configDir ? { CODEBUDDY_CONFIG_DIR: configDir } : {}),
    ...(authFilePath ? { CODEBUDDY_AUTH_FILE_PATH: authFilePath } : {}),
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}
