import { lstat, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CliAuthManager,
  ensureIsolatedAuthDir,
} from "@hikoo-ext/cli-auth-core";
import {
  DETAIL_CODES,
  failedPrecondition,
  invalidArgument,
  type HarnessAuthCancelOptions,
  type HarnessAuthEvent,
  type HarnessAuthLogoutOptions,
  type HarnessAuthStartOptions,
  type HarnessAuthStartResult,
} from "@hikoo-core/ai-law-contracts";

const AGY_LOGIN_ARGS = ["acp", "--login"] as const;
const AGY_LOGIN_FILES = [
  ".gemini/oauth_creds.json",
  ".gemini/google_accounts.json",
  ".gemini/antigravity-cli/auth_token.json",
] as const;

async function hasNonEmptyFile(path: string): Promise<boolean> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  return Boolean(info?.isFile() && info.size > 0);
}

export async function hasIsolatedAntigravityCredentials(homeDir: string): Promise<boolean> {
  for (const file of AGY_LOGIN_FILES) if (await hasNonEmptyFile(join(homeDir, file))) return true;
  return false;
}

export class AntigravityAuthController {
  private readonly manager = new CliAuthManager();

  constructor(
    private readonly targetId: string,
    private readonly buildEnv: (environment?: HarnessAuthStartOptions["environment"]) => Record<string, string>,
  ) {}

  onEvent(listener: (event: HarnessAuthEvent) => void): () => void {
    return this.manager.onEvent(listener);
  }

  cancel(options: HarnessAuthCancelOptions): Promise<{ cancelled: boolean }> {
    return this.manager.cancel(options);
  }

  dispose(): Promise<void> {
    return this.manager.dispose();
  }

  async start({ installation, environment }: HarnessAuthStartOptions): Promise<HarnessAuthStartResult> {
    if (!installation || installation.targetId !== this.targetId) {
      throw invalidArgument("Expected an Antigravity CLI installation.");
    }
    const env = this.buildEnv(environment);
    return this.manager.startTerminalFlow({
      dir: env.HOME,
      nativeDir: join(homedir(), ".gemini"),
      terminalArgs: [...AGY_LOGIN_ARGS],
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected an Antigravity CLI installation.");
    }
    const env = this.buildEnv(environment);
    const home = await ensureIsolatedAuthDir(env.HOME, join(homedir(), ".gemini"));
    // A linked parent would turn unlink of a known filename into a write outside the profile.
    for (const dir of [".gemini", ".gemini/antigravity-cli"]) {
      const info = await lstat(join(home, dir)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (info?.isSymbolicLink()) throw failedPrecondition("Linked Antigravity login directory.",
        { code: DETAIL_CODES.ISOLATED_PROFILE_INVALID });
    }
    for (const file of AGY_LOGIN_FILES) {
      const path = join(home, file);
      try {
        const info = await lstat(path);
        if (info.isFile() || info.isSymbolicLink()) await unlink(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return { loggedOut: true };
  }
}
