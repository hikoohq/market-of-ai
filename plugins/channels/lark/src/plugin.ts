import { failedPrecondition, registerErrorRefs } from "@hikoo-core/ai-law-contracts";
import { definePlugin } from "@hikoo-core/ai-tide-core/plugin";
import { channelProvider } from "@hikoo-ext/channel-shared";
import { APP_SECRET_KEY, PLUGIN_MANIFEST } from "./contract.js";
import { PLUGIN_ERROR_REGISTRY } from "./error-registry.js";
import { LarkApi } from "./lark-api.js";
import { larkWsTransport } from "./lark-ws-transport.js";
import { LarkService } from "./service.js";
import type { LarkTransport } from "./transport.js";
import {
  authActionInputSchema, bindingSchemas,
  channelDeliverInputSchema, configSaveInputSchema, pairingManageInputSchema, secretRevealInputSchema, sendTestInputSchema,
} from "./types.js";

import { configSchema, DEFAULT_CONFIG } from "./store.js";

registerErrorRefs(PLUGIN_ERROR_REGISTRY);

export function createLarkPlugin({ transport = larkWsTransport, apiBaseUrl }: { transport?: LarkTransport; apiBaseUrl?: string } = {}) {
  return definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
    const provider = await channelProvider(context, kit, {
      name: "lark", displayName: "Lark / 飞书", config: DEFAULT_CONFIG, schema: configSchema, bindingSchemas,
      credentials: [APP_SECRET_KEY],
      create: account => new LarkService(context, kit.events, account, new LarkApi(apiBaseUrl, account.fetch), transport),
    });
    return {
      methods: kit.rpc({
        ...provider.methods,
        "channel.deliver": provider.byAccount(channelDeliverInputSchema, (service, input) => service.deliver(input)),
        "channel.config.save": provider.save(configSaveInputSchema, (service, input) => service.saveConfiguration(input)),
        "channel.secret.reveal": provider.byAccount(secretRevealInputSchema, (service, { key }) => service.revealSecret(key)),
        "channel.auth.action": provider.byAccount(authActionInputSchema, (service) => service.testConnection()),
        "channel.pairing.manage": provider.byAccount(pairingManageInputSchema, async (service, input) => {
            if (input.action === "start") return service.startPairing();
            if (input.action === "revoke") return service.revokeSender(input.senderId);
            return service.addSender(input.senderId, input.label, input.privateChatId);
          }),
        "channel.sendTest": provider.byAccount(sendTestInputSchema, async (service, { externalChatId, text }) => {
          const { enabled, fields } = await service.configuration();
          if (!enabled) throw failedPrecondition("请先启用 Lark 账号。", { code: "LARK_ACCOUNT_DISABLED" });
          const field = (key: string) => fields.find(field => field.key === key);
          if (!field("appId")?.value || !field("appSecret")?.configured ||
              (field("domain")?.value === "custom" && !field("customBaseUrl")?.value)) {
            throw failedPrecondition("请配置 Lark 服务域、App ID 与 Vault 中的 App Secret。", { code: "LARK_CREDENTIALS_MISSING" });
          }
          return service.deliver({
            externalChatId, text: text ?? "Lark 渠道测试消息。",
          }, { skipRouteCheck: true });
        }),
      }),
    };
  });
}

export const larkPlugin = createLarkPlugin();
export default larkPlugin;
