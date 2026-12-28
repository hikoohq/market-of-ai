import { createSocketChannel, socketDeliverySchema, type SocketTiming } from "@hikoo-ext/channel-shared/socket";
import { z } from "@hikoo-core/ai-tide-core";
import { PLUGIN_MANIFEST } from "./contract.js";
import { dingtalkTransport, dingChatId } from "./transport.js";

const chatId = z.string().regex(dingChatId);
const deliverSchema = socketDeliverySchema(chatId).refine(input => Boolean(input.text.trim() || input.attachments?.length), "请输入钉钉消息。");

export function createDingtalkPlugin(options: SocketTiming & { apiBaseUrl?: string; gatewayUrl?: string; webhookBaseUrl?: string } = {}) {
  return createSocketChannel({
    isPrivateChat: id => id.startsWith("dm:"),
    manifest: PLUGIN_MANIFEST, name: "dingtalk", displayName: "钉钉", chatId, deliverSchema, textLimit: 4000, utf8Limit: true,
    credentials: { clientId: { label: "Client ID / AppKey" }, clientSecret: { label: "Client Secret / AppSecret" } },
    connect: (io, secrets) => dingtalkTransport(io, secrets, options),
  });
}

export const dingtalkPlugin = createDingtalkPlugin();
export default dingtalkPlugin;
