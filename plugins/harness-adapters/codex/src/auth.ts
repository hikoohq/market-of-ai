import { randomUUID } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { DETAIL_CODES, failedPrecondition, invalidArgument, unavailable, type HarnessAuthEvent,
  type HarnessAuthLogoutOptions, type HarnessAuthStartOptions, type HarnessAuthStartResult } from "@hikoo-core/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, runProcess, stopOwned } from "@hikoo-core/ai-tide-core";
import { AuthProcesses, isolatedAuthDirectory } from "@hikoo-core/ai-tide-core/adapter";
import { asRecord, asString, spawnCodexAppServer } from "./app-server.js";
import { FILE_AUTH, resolveCodexEntryPath } from "./location.js";

const BROWSER_AUTH_TIMEOUT_MS = 30 * 60_000;
const browserStartFailed = () => failedPrecondition("Could not start Codex browser sign-in.", { code: DETAIL_CODES.LOGIN_FAILED });

export class CodexAuth extends AuthProcesses {
  private readonly browserFlows = new Map<string, () => Promise<void>>();
  private readonly starts = new Set<Promise<HarnessAuthStartResult>>();
  private disposed = false;

  async login(options: HarnessAuthStartOptions): Promise<HarnessAuthStartResult> {
    const start = this.startLogin(options);
    this.starts.add(start);
    try { return await start; }
    finally { this.starts.delete(start); }
  }

  private async startLogin({ installation, environment, browserLauncherPath, method, preferDeviceCode }: HarnessAuthStartOptions) {
    const selected = method ?? (preferDeviceCode === true ? "device-code" : "browser");
    if (selected !== "browser" && selected !== "device-code") throw invalidArgument("Invalid Codex sign-in method.");
    const home = await isolatedAuthDirectory(environment.configDir, join(homedir(), ".codex"));
    if (environment.tempDir) await ensureDir(environment.tempDir);
    this.requireActive();
    const command = resolveCodexEntryPath(installation.entryPath);
    const env = buildIsolatedEnv(process.env, { HOME: homedir(), CODEX_HOME: home, TMPDIR: environment.tempDir });
    if (selected === "browser") return this.startBrowser(command, home, env, browserLauncherPath);
    return this.start(command, ["-c", FILE_AUTH, "login", "--device-auth"], env, raw => {
      const output = stripVTControlCharacters(raw);
      const url = output.match(/https:\/\/[^\s<>"']+/g)?.find(value => value.includes("/device"));
      const code = /\b[A-Z0-9]{3,6}-[A-Z0-9]{3,6}\b/.exec(output)?.[0];
      return url && code ? { kind: "device-code", verificationUri: url, userCode: code } : undefined;
    });
  }

  private requireActive() {
    if (this.disposed) throw unavailable("Codex authentication is shutting down.");
  }

  private async startBrowser(command: string, home: string, env: Record<string, string>, browserLauncherPath?: string): Promise<HarnessAuthStartResult> {
    const { child, peer } = await spawnCodexAppServer({
      launch: { command, args: ["app-server", "-c", FILE_AUTH, "-c", `sqlite_home=${JSON.stringify(home)}`],
        cwd: home, env: { ...env, CODEX_SQLITE_HOME: home } },
      configuredMcpServers: new Set(),
    }).catch(() => { throw browserStartFailed(); });
    const flowId = randomUUID();
    let loginId: string | null = null;
    let stopping: Promise<void> | undefined;
    const early = new Map<string | null, Record<string, unknown>>();

    const finish = (event?: Omit<HarnessAuthEvent, "flowId">, cancelLogin = false) => stopping ??= Promise.resolve().then(async () => {
      clearTimeout(timer);
      offCompleted();
      child.off("exit", onExit);
      if (cancelLogin && loginId) await peer.call("account/login/cancel", { loginId }, 3_000).catch(() => undefined);
      if (event?.state === "completed") await chmod(join(home, "auth.json"), 0o600).catch(() => undefined);
      peer.close();
      await stopOwned(child);
      this.browserFlows.delete(flowId);
      if (event) this.emit({ flowId, ...event });
    });
    const onCompleted = (params: Record<string, unknown>) => {
      const id = params.loginId ?? null;
      if ((id !== null && typeof id !== "string") || typeof params.success !== "boolean") return;
      if (!loginId) {
        if (!early.has(id)) early.set(id, params);
      } else if (id === null || id === loginId) {
        const reason = /expir|timeout/i.test(String(params.error ?? "")) ? "LOGIN_EXPIRED" : DETAIL_CODES.LOGIN_FAILED;
        void finish(params.success ? { state: "completed" } : { state: "failed", reason }).catch(() => undefined);
      }
    };
    const onExit = () => { void finish({ state: "failed", reason: DETAIL_CODES.LOGIN_FAILED }).catch(() => undefined); };
    const offCompleted = peer.onNotification("account/login/completed", onCompleted);
    child.once("exit", onExit);
    const timer = setTimeout(() => {
      void finish({ state: "failed", reason: "LOGIN_EXPIRED" }, true).catch(() => undefined);
    }, BROWSER_AUTH_TIMEOUT_MS).unref();
    this.browserFlows.set(flowId, () => finish({ state: "cancelled" }, true));
    try {
      this.requireActive();
      const result = asRecord(await peer.call("account/login/start", { type: "chatgpt" }, 30_000)
        .catch(() => { throw browserStartFailed(); }));
      loginId = asString(result?.loginId);
      const authUrl = asString(result?.authUrl);
      const parsed = authUrl && URL.canParse(authUrl) ? new URL(authUrl) : undefined;
      if (!authUrl || parsed?.protocol !== "https:" || parsed.username || parsed.password)
        throw failedPrecondition("Codex did not return a valid browser sign-in URL.", { code: DETAIL_CODES.LOGIN_FAILED });
      if (!loginId) throw browserStartFailed();

      const completed = early.get(loginId) ?? early.get(null);
      early.clear();
      if (completed) onCompleted(completed);
      if (stopping) await stopping;
      else if (browserLauncherPath?.trim())
        await runProcess(browserLauncherPath, [authUrl], { timeoutMs: 20_000 }).catch(() => undefined);
      return { flowId, kind: "browser", authUrl };
    } catch (error) {
      await finish();
      throw error;
    }
  }

  override async cancel(flowId: string) {
    const cancel = this.browserFlows.get(flowId);
    if (!cancel) return super.cancel(flowId);
    await cancel();
    return { cancelled: true };
  }

  override async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.allSettled([super.dispose(), ...Array.from(this.browserFlows.values(), cancel => cancel())]);
    await Promise.allSettled(this.starts);
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions) {
    const home = await isolatedAuthDirectory(environment.configDir, join(homedir(), ".codex"));
    if (!installation?.entryPath)
      throw failedPrecondition("Codex installation is unavailable.", { code: DETAIL_CODES.HARNESS_UNAVAILABLE });
    const env = buildIsolatedEnv(process.env, { HOME: homedir(), CODEX_HOME: home, TMPDIR: environment.tempDir });
    await runProcess(resolveCodexEntryPath(installation.entryPath), ["-c", FILE_AUTH, "logout"], { env });
    await Promise.all(["auth.json", "auth.lock"].map(name => rm(join(home, name), { force: true })));
    return { loggedOut: true };
  }
}
