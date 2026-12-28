import { createSocketChannel, socketDeliverySchema, type SocketTiming } from "@hikoo-ext/channel-shared/socket";
import { z } from "@hikoo-core/ai-tide-core";
import { PLUGIN_MANIFEST } from "./contract.js";
import { slackTransport, user } from "./transport.js";

const chatId = z.string().regex(/^[CDGUW][A-Z0-9]{2,}$/);
const deliverSchema = socketDeliverySchema(chatId).refine(input => Boolean(input.text.trim() || input.attachments?.length), "请输入 Slack 消息。");

export function createSlackPlugin(options: SocketTiming & { apiBaseUrl?: string; gatewayUrl?: string } = {}) {
  return createSocketChannel({
    isPrivateChat: id => id.startsWith("D"), userId: user,
    manifest: PLUGIN_MANIFEST, name: "slack", displayName: "Slack", chatId, deliverSchema, textLimit: 4000,
    credentials: {
      appToken: { label: "App-Level Token", schema: z.string().trim().regex(/^xapp-[\w-]+$/).max(4096) },
      botToken: { label: "Bot Token", schema: z.string().trim().regex(/^xoxb-[\w-]+$/).max(4096) },
    },
    connect: (io, secrets) => slackTransport(io, secrets, options),
  });
}

export const slackPlugin = createSlackPlugin();
export default slackPlugin;
