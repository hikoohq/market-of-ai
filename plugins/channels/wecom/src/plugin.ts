import { createSocketChannel, socketDeliverySchema, type SocketTiming } from "@hikoo-ext/channel-shared/socket";
import { z } from "@hikoo-core/ai-tide-core";
import { PLUGIN_MANIFEST } from "./contract.js";
import { wecomChatId, wecomTransport } from "./transport.js";

const chatId = z.string().regex(wecomChatId);
const deliverSchema = socketDeliverySchema(chatId).refine(input => Boolean(input.text.trim() || input.attachments?.length), "请输入企业微信消息。");

export function createWecomPlugin(options: SocketTiming & { gatewayUrl?: string } = {}) {
  return createSocketChannel({
    isPrivateChat: id => id.startsWith("dm:"),
    manifest: PLUGIN_MANIFEST, name: "wecom", displayName: "企业微信", chatId, deliverSchema, textLimit: 20_480, utf8Limit: true,
    credentials: { botId: { label: "Bot ID" }, secret: { label: "长连接 Secret" } },
    connect: (io, secrets) => wecomTransport(io, secrets, options),
  });
}

export const wecomPlugin = createWecomPlugin();
export default wecomPlugin;
