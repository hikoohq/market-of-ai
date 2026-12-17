import type { Agent } from "node:https";
import type { ChannelConnectionState } from "./types.js";

export interface LarkMention {
  key: string;
  openId?: string;
  userId?: string;
  unionId?: string;
  name?: string;
}

export interface LarkInboundMessage {
  eventId?: string;
  messageId: string;
  chatId: string;
  chatType: string;
  senderOpenId: string;
  senderType: string;
  messageType: string;
  text?: string;
  content?: string;
  mentions?: LarkMention[];
}

export interface LarkConnectionOptions {
  baseUrl: string;
  appId: string;
  appSecret: string;
  signal: AbortSignal;
  agent?: Agent;
  onState(state: ChannelConnectionState, reason?: string): void;
  onMessage(message: LarkInboundMessage): void;
}

export interface LarkConnectionHandle {
  close(): void | Promise<void>;
}

export interface LarkTransport {
  connect(options: LarkConnectionOptions): LarkConnectionHandle;
}
