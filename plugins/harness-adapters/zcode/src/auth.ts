import { homedir } from "node:os";
import { join } from "node:path";
import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
  hardenSecretFiles,
  parseBrowserAuthUrl,
  withBrowserEnv,
} from "@hikoo-ext/cli-auth-core";
import {
  invalidArgument,
  type HarnessAuthCancelOptions,
  type HarnessAuthEvent,
  type HarnessAuthLogoutOptions,
  type HarnessAuthStartOptions,
  type HarnessAuthStartResult,
} from "@hikoo-core/ai-law-contracts";
import { ensureDir, runProcess } from "@hikoo-core/ai-tide-core";
import { ZCODE_TARGET_ID, zcodeCommandAndArgs, zcodeEnv } from "./shared.js";

const ZCODE_SECRET_PATHS = ["v2/credentials.json", "v2/provider_config.json", "v2/config.json"] as const;
const ZCODE_LOGOUT_PATHS = [".zcode/v2/credentials.json", ".zcode/v2/provider_config.json"] as const;

export class ZcodeAuthController {
  private readonly manager = new CliAuthManager();

  onEvent(listener: (event: HarnessAuthEvent) => void): () => void {
    return this.manager.onEvent(listener);
  }

  cancel(options: HarnessAuthCancelOptions): Promise<{ cancelled: boolean }> {
    return this.manager.cancel(options);
  }

  dispose(): Promise<void> {
    return this.manager.dispose();
  }

  async start({ installation, environment, browserLauncherPath }: HarnessAuthStartOptions): Promise<HarnessAuthStartResult> {
    if (!installation || installation.targetId !== ZCODE_TARGET_ID) {
      throw invalidArgument("Expected a ZCode installation.");
    }
    const env = zcodeEnv(installation.entryPath, environment);
    const profileDir = await ensureIsolatedAuthDir(env.HOME, join(homedir(), ".zcode"));
    const storageDir = join(profileDir, ".zcode");
    await ensureDir(storageDir);
    const { command, args } = zcodeCommandAndArgs(installation.entryPath, ["login", "--no-browser"]);
    return this.manager.startProcessFlow({
      command,
      args,
      env: withBrowserEnv(
        { ...env, HOME: profileDir, ZCODE_DATA_BASE_DIR: profileDir, ZCODE_STORAGE_DIR: storageDir },
        browserLauncherPath,
      ),
      mode: "browser",
      parse: (output) => parseBrowserAuthUrl(output),
      browserLauncherPath,
      openCapturedUrl: true,
      onCompleted: () => hardenSecretFiles(storageDir, ZCODE_SECRET_PATHS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== ZCODE_TARGET_ID) {
      throw invalidArgument("Expected a ZCode installation.");
    }
    const env = zcodeEnv(installation?.entryPath ?? "zcode", environment);
    const nativeDir = join(homedir(), ".zcode");
    const profileDir = await ensureIsolatedAuthDir(env.HOME, nativeDir);
    const storageDir = join(profileDir, ".zcode");
    if (installation?.entryPath) {
      const { command, args } = zcodeCommandAndArgs(installation.entryPath, ["logout"]);
      await runProcess(command, args, {
        env: { ...env, HOME: profileDir, ZCODE_DATA_BASE_DIR: profileDir, ZCODE_STORAGE_DIR: storageDir },
        timeoutMs: 8_000,
      }).catch(() => undefined);
    }
    await clearIsolatedAuthArtifacts(profileDir, nativeDir, ZCODE_LOGOUT_PATHS);
    return { loggedOut: true };
  }
}
