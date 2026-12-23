import { resolve } from "node:path";
import { failedPrecondition, unavailable, type HarnessSessionOptions } from "@hikoo-core/ai-law-contracts";
import {
  acpSessionPermissions, captureAcpCommands, DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS, effectiveSessionPermissionMode,
  isConfiguredAcpMcpPermission, stopAcpAfterSessionOpenFailure, withAcpColdStartRetry,
} from "@hikoo-core/ai-tide-core/adapter";
import { openCodeHostMcpNames } from "../launch.js";
import { asRecord, asString, openCodeEnv } from "../shared.js";
import { connectOpenCodeAcp } from "./connection.js";
import { isMissingOpenCodeSession, listOpenCodeV2Sessions, openCodeSessionId, readOpenCodeV2History, waitForOpenCodeMigration } from "./history.js";
import { openCodeV2Model, prepareOpenCodeV2, HIKOO_AGENT } from "./launch.js";
import { OpenCodeAcpSession } from "./session.js";

export class OpenCodeV2 {
  prepareLaunch = prepareOpenCodeV2;
  listNativeSessions = listOpenCodeV2Sessions;
  readHistory = readOpenCodeV2History;

  async openSession(options: HarnessSessionOptions) {
    return withAcpColdStartRetry(() => this.openAcpAttempt(options), { resume: options.action === "resume" });
  }

  private async openAcpAttempt(options: HarnessSessionOptions) {
    const resume = options.action === "resume";
    const requested = resume ? openCodeSessionId(options.nativeSessionId?.trim()) : undefined;
    const sessionOpenTimeoutMs = options.timeoutMs ?? DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS;
    const plan = await this.prepareLaunch(options);
    const connection = await connectOpenCodeAcp(plan, options.timeoutMs ?? 12_000);
    const { peer } = connection;
    const commands = captureAcpCommands(peer);
    try {
      const params = {
        cwd: plan.cwd, mcpServers: [],
        ...(options.extraDirs?.length ? { additionalDirectories: options.extraDirs.map(dir => resolve(dir)) } : {}),
      };
      const attach = () => resume
        ? peer.call("session/resume", { ...params, sessionId: requested }, sessionOpenTimeoutMs)
        : peer.call("session/new", params, sessionOpenTimeoutMs);
      let sessionResponse: unknown;
      try { sessionResponse = await attach(); }
      catch (error) {
        if (!resume || !(error instanceof Error) || !isMissingOpenCodeSession(error.message) ||
            !(await waitForOpenCodeMigration(plan.command, openCodeEnv(options.environment), plan.cwd,
              Date.now() + (options.timeoutMs ?? 12_000)))) throw error;
        sessionResponse = await attach();
      }
      const attached = asRecord(sessionResponse);
      const nativeSessionId = requested ?? asString(attached?.sessionId);
      if (!attached || !nativeSessionId || !Array.isArray(attached.configOptions))
        throw unavailable("OpenCode returned an invalid ACP session response.");

      let configOptions = attached.configOptions;
      const setOption = async (configId: string, value?: string) => {
        if (!value) return;
        const option = configOptions.map(asRecord).find(item => item?.id === configId);
        if (option?.currentValue === value) return;
        if (!option && configId === "effort" && value === "default") return;
        if (!option) throw failedPrecondition(`OpenCode model does not expose the ${configId} setting.`);
        const updated = asRecord(await peer.call("session/set_config_option", { sessionId: nativeSessionId, configId, value }));
        if (!Array.isArray(updated?.configOptions)) throw unavailable(`OpenCode could not configure ${configId}.`);
        configOptions = updated.configOptions;
      };

      try {
        await setOption("mode", options.systemPrompt ? HIKOO_AGENT : undefined);
        await setOption("model", openCodeV2Model(options));
        await setOption("effort", options.reasoningEffort);
      } catch (error) {
        if (connection.closeSession && !peer.isClosed) {
          await peer.call("session/close", { sessionId: nativeSessionId }, 3_000).catch(() => undefined);
        }
        throw error;
      }
      const mode = effectiveSessionPermissionMode(options);
      const hostMcpNames = new Set(openCodeHostMcpNames(options));
      const approveHostMcp = mode === "read-only" || mode === "edits" ? (request: Record<string, unknown>) => {
        if (isConfiguredAcpMcpPermission(request, hostMcpNames)) return true;
        const call = asRecord(request.toolCall);
        const name = asString(call?.name) ?? asString(asRecord(call?._meta)?.toolName) ?? asString(call?.title);
        return Boolean(name && [...hostMcpNames].some(server => name.startsWith(`${server}_`) && name.length > server.length + 1));
      } : undefined;
      return new OpenCodeAcpSession(connection, nativeSessionId, {
        entryPath: plan.command, cwd: plan.cwd, environment: options.environment, nativeSessionId,
      }, configOptions, plan.env, commands.read(nativeSessionId, attached), acpSessionPermissions(options, approveHostMcp));
    } catch (error) {
      throw await stopAcpAfterSessionOpenFailure(connection, error, {
        label: "OpenCode", sessionOpenTimeoutMs, usingGateway: Boolean(options.modelEndpoint), mcpServers: options.mcpServers,
      });
    } finally {
      commands.dispose();
    }
  }
}
