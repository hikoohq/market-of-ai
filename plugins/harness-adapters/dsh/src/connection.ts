import { type HarnessLaunchPlan, isVortexError, timeoutError, unavailable, VortexError } from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer, LineTransport, spawnOwned, stopOwned } from "@hikoo-core/ai-tide-core";
import { asRecord } from "./shared.js";

export interface DshAcpConnection {
  peer: JsonRpcPeer;
  closeSession: boolean;
  failureContext(): string | undefined;
  stop(): Promise<void>;
  stopAndConfirmCleanup(): Promise<boolean>;
}

const stderrLimit = 4 * 1024;
const knownDiagnostics: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:SyntaxError|YAMLParseError|ConfigInvalidError)\b|invalid (?:config|patch)|failed to (?:read|parse|load) (?:the )?(?:config|patch)/i,
    "invalid or unreadable configuration"],
  [/\b(?:EACCES|EPERM|SQLITE_READONLY)\b|permission denied/i, "permission denied"],
  [/\b(?:ENOENT|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND)\b|cannot find (?:module|package)/i, "required file or dependency missing"],
  [/\bMISSING_CREDENTIAL\b|missing (?:api key|credential)/i, "missing model credential"],
  [/\b(?:SQLITE_BUSY|SQLITE_LOCKED)\b|database is locked/i, "database locked"],
  [/\b(?:ENOSPC|SQLITE_FULL)\b|no space left on device/i, "storage full"],
  [/requires Node/i, "incompatible Node.js runtime"],
];

export async function connectDshAcp(
  plan: HarnessLaunchPlan,
  timeoutMs: number,
  onStop?: () => Promise<void>,
): Promise<DshAcpConnection> {
  const child = await spawnOwned(plan.command, plan.args, { cwd: plan.cwd, env: plan.env, stdio: ["pipe", "pipe", "pipe"] });
  let stopped: Promise<boolean> | undefined;
  const stopChild = () => stopped ??= (async () => {
    const terminated = await stopOwned(child).catch(() => false);
    try { await onStop?.(); } catch { return false; }
    return terminated;
  })();

  if (!child.stdout || !child.stdin || !child.stderr) {
    await stopChild();
    throw unavailable("DeepSeek Harness (dsh) ACP did not open its stdio pipes.");
  }

  let stderr: Buffer = Buffer.alloc(0);
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = Buffer.concat([stderr, chunk.subarray(-stderrLimit)]).subarray(-stderrLimit);
  });
  child.stderr.on("error", () => {});

  const failureContext = () => {
    const tail = stderr.toString("utf8");
    // Logs may contain credential references; only fixed diagnostic labels cross the plugin boundary.
    const diagnostics = knownDiagnostics.filter(([pattern]) => pattern.test(tail)).map(([, label]) => label);
    const exit = child.exitCode !== null ? `exit code ${child.exitCode}` : child.signalCode ?? undefined;
    const parts = [...diagnostics, exit].filter(Boolean);
    return parts.length ? `dsh ACP diagnostic: ${parts.join(", ")}.` : undefined;
  };

  const peer = new JsonRpcPeer(new LineTransport({ input: child.stdout, output: child.stdin }), { defaultTimeoutMs: timeoutMs });
  const stopAndConfirmCleanup = () => {
    peer.close();
    return stopChild();
  };
  const stop = async () => { await stopAndConfirmCleanup(); };
  peer.onClose(() => void stopChild());
  child.once("error", () => peer.close());
  child.once("exit", () => peer.close());

  try {
    const info = asRecord(await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} }));
    if (info?.protocolVersion !== 1 || !asRecord(info.agentCapabilities)) {
      throw unavailable("DeepSeek Harness (dsh) did not negotiate ACP protocol version 1.");
    }
    const sessionCaps = asRecord(asRecord(info.agentCapabilities)?.sessionCapabilities);
    return {
      peer,
      stop,
      stopAndConfirmCleanup,
      failureContext,
      closeSession: asRecord(sessionCaps?.close) !== null,
    };
  } catch (error) {
    const diagnostic = failureContext();
    await stop();
    if (isVortexError(error) && error.code === "TIMEOUT" && error.details?.method === "initialize") {
      throw timeoutError(
        `DeepSeek Harness (dsh) ACP process did not respond to initialize within ${timeoutMs} ms. Check local CLI startup.`
          + (diagnostic ? ` ${diagnostic}` : ""),
        { code: "ACP_INITIALIZE_TIMEOUT", phase: "initialize", method: "initialize", timeoutMs, ...(diagnostic && { diagnostic }) },
      );
    }
    if (!diagnostic) throw error;
    if (isVortexError(error)) throw new VortexError(error.code, `${error.message} ${diagnostic}`, error.details);
    throw unavailable(`DeepSeek Harness (dsh) ACP initialization failed. ${diagnostic}`);
  }
}
