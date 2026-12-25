import { join } from "node:path";
import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
  hardenSecretFiles,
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
import { codebuddyEnv, nativeCodebuddyConfigDir, type CodebuddyProfile } from "./shared.js";

const CODEBUDDY_AUTH_ARTIFACTS = ["auth.info", "auth.info.lock"] as const;

export class CodebuddyAuthController {
  private readonly manager = new CliAuthManager();

  constructor(private readonly profile: CodebuddyProfile) {}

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
    if (!installation || installation.targetId !== this.profile.targetId) {
      throw invalidArgument("Expected a " + this.profile.displayName + " installation.");
    }
    const env = codebuddyEnv(this.profile, environment);
    const dir = await ensureIsolatedAuthDir(env.CODEBUDDY_CONFIG_DIR, nativeCodebuddyConfigDir());
    const authFile = join(dir, "auth.info");
    return this.manager.startAcpAuthFlow({
      command: installation.entryPath,
      args: ["--acp"],
      env: withBrowserEnv(
        {
          ...env,
          ...(this.profile.internal && { CODEBUDDY_INTERNET_ENVIRONMENT: env.CODEBUDDY_INTERNET_ENVIRONMENT || "internal" }),
          CODEBUDDY_CONFIG_DIR: dir, CODEBUDDY_AUTH_FILE_PATH: authFile,
        },
        browserLauncherPath,
      ),
      label: this.profile.displayName,
      methodId: this.profile.internal ? "internal" : "external",
      authUrlNotification: "_codebuddy.ai/authUrl",
      browserLauncherPath,
      openCapturedUrl: true,
      onCompleted: () => hardenSecretFiles(dir, CODEBUDDY_AUTH_ARTIFACTS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.profile.targetId) {
      throw invalidArgument("Expected a " + this.profile.displayName + " installation.");
    }
    const env = codebuddyEnv(this.profile, environment);
    await clearIsolatedAuthArtifacts(env.CODEBUDDY_CONFIG_DIR, nativeCodebuddyConfigDir(), CODEBUDDY_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
