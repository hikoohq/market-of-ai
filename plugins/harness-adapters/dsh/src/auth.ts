import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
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
import { readDshCredentials } from "./location.js";
import { DSH_TARGET_ID, dshEnv, nativeDshHome } from "./shared.js";

const DSH_AUTH_ARTIFACTS = [".credentials.yaml", ".credentials.yaml.lock"] as const;
const DSH_WEB_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/i;

export class DshAuthController {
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
    if (!installation || installation.targetId !== DSH_TARGET_ID) {
      throw invalidArgument("Expected a DeepSeek Harness (dsh) installation.");
    }
    const env = dshEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.DSH_HOME, nativeDshHome());
    const credsPath = join(dir, ".credentials.yaml");
    const baseline = await readDshCredentials(credsPath);
    return this.manager.startProcessFlow({
      command: installation.entryPath,
      args: ["--profile", "web", "--host", "127.0.0.1", "--port", "0", "--no-open"],
      env: withBrowserEnv({ ...env, DSH_HOME: dir }, browserLauncherPath),
      mode: "web-watcher",
      parse: (output) => parseBrowserAuthUrl(output, { allowHttpLoopback: true, urlPattern: DSH_WEB_URL_RE }),
      browserLauncherPath,
      openCapturedUrl: true,
      readyTimeoutMs: 20_000,
      isAuthenticated: async () => {
        const current = await readDshCredentials(credsPath);
        return Object.entries(current).some(([key, value]) => !isDeepStrictEqual(value, baseline[key]));
      },
      onCompleted: () => hardenSecretFiles(dir, DSH_AUTH_ARTIFACTS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== DSH_TARGET_ID) {
      throw invalidArgument("Expected a DeepSeek Harness (dsh) installation.");
    }
    const env = dshEnv(environment);
    await clearIsolatedAuthArtifacts(env.DSH_HOME, nativeDshHome(), DSH_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
