import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@hikoo-core/ai-law-contracts";

export {
  CHANNEL_BRIDGE_CAPABILITY, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS,
} from "@hikoo-core/ai-law-contracts";

export const PLUGIN_ID = "hikoo.channel-telegram";
export const PLUGIN_NAME = "Telegram 渠道 · Telegram Channel";

export const TELEGRAM_API_HOST = "api.telegram.org";
export const BOT_TOKEN_SECRET_KEY = "bot-token";
export const MAIN_APP_PLUGIN_ID = "hikoo.as-ai-has-written";

export const PLUGIN_MANIFEST = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: "0.3.17",
  kind: "capability",
  description:
    "External Telegram Bot channel plugin with Vault credentials, private pairing allowlist, and async secretary routing.",
  platforms: ["any"],
  capabilities: [
    {
      name: CHANNEL_PROVIDER_CAPABILITY,
      version: 1,
      methods: [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS],
    },
  ],
  egressHosts: [TELEGRAM_API_HOST],
  entry: { module: "./dist/index.js" },
} satisfies PluginManifest & { egressHosts: string[] };
