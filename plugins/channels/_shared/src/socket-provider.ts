import { definePlugin, type PluginEventBus } from "@hikoo-core/ai-tide-core/plugin";
import { SerialQueue, z } from "@hikoo-core/ai-tide-core";
import {
  alreadyExists, CHANNEL_BRIDGE_CAPABILITY, CHANNEL_STATE_CHANGED_EVENT, failedPrecondition, invalidArgument,
  isVortexError, unavailable, VortexError, type ChannelAttachment, type ChannelBinding, type ChannelConnectionState, type ChannelDeliverInput,
  type ChannelDeliverResponse, type PluginContext, type PluginManifest,
} from "@hikoo-core/ai-law-contracts";
import type { ChannelAccount } from "./accounts.js";
import { ChannelBindingRegistry } from "./bindings.js";
import { channelProvider, type ProviderConfiguration } from "./provider.js";
import { channelAttachmentsSchema, type collectInboundMedia } from "./media.js";
import { ChannelPairing } from "./pairing.js";
import { channelBindingSchemas, channelPairingInputSchema } from "./schemas.js";
import type { ChannelSocket } from "./socket.js";
import { abortable, remember } from "./socket-http.js";

const mainApp = "hikoo.as-ai-has-written";
const id = z.string().trim().min(1).max(300);
const label = z.string().trim().max(120).optional();
const pairedSender = z.object({ senderId: id, label, privateChatId: id.optional() });
const groupSenderPolicy = z.enum(["allowlist", "any"]);

export interface SocketInbound {
  chatId: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  privateChat: boolean;
  text: string;
  attachments?: ChannelAttachment[];
}

type LoadMedia = () => ReturnType<typeof collectInboundMedia>;

export interface SocketChannelIO {
  fetch: ChannelAccount<SocketConfig>["fetch"];
  agent: ChannelAccount<SocketConfig>["proxyAgent"];
  state(state: ChannelConnectionState, error?: string): void;
  receive(message: SocketInbound, loadMedia?: LoadMedia): Promise<void>;
  isBound(chatId: string): boolean;
}

export type SocketDelivery<D extends ChannelDeliverInput = ChannelDeliverInput> = (D | ChannelDeliverInput) & { first: boolean };

type Credential = { label: string; required?: false; schema?: z.ZodType<string>; description?: string };
type Credentials = Record<string, Credential>;
type Secrets<C extends Credentials> = Partial<Record<keyof C & string, string>>;

interface SocketAdapter<C extends Credentials, D extends ChannelDeliverInput> {
  manifest: PluginManifest;
  name: string;
  displayName: string;
  credentials: C;
  chatId: z.ZodType<string>;
  isPrivateChat?(chatId: string): boolean;
  userId?: RegExp;
  deliverSchema: z.ZodType<D>;
  textLimit: number;
  utf8Limit?: boolean;
  connect(io: SocketChannelIO, secrets: Secrets<C>): Transport<D>;
}

interface Transport<D extends ChannelDeliverInput> {
  socket: ChannelSocket;
  openDirect?(userId: string, signal: AbortSignal): Promise<string>;
  send(input: SocketDelivery<D>, signal: AbortSignal, beforeSend: () => void):
    Promise<string | { messageId: string; externalMessageIds?: string[]; warnings?: string[] }>;
}

function socketSchemas(chatId: z.ZodType<string>) {
  const bindingSchemas = channelBindingSchemas(chatId, "渠道会话绑定已存在。");
  const configSchema = z.object({
    specVersion: z.literal("1"), enabled: z.boolean(),
    bindings: bindingSchemas.storedBindingsSchema, allowedSenders: z.array(pairedSender).default([]),
    groupSenderPolicy: groupSenderPolicy.default("allowlist"),
  });
  return { bindingSchemas, configSchema };
}

type SocketConfig = z.infer<ReturnType<typeof socketSchemas>["configSchema"]>;
type SaveCredentials = {
  enabled?: boolean;
  fields?: { groupSenderPolicy?: z.infer<typeof groupSenderPolicy> };
  secrets?: Record<string, string | null>;
};

export function socketDeliverySchema(chatId: z.ZodType<string>) {
  return z.object({ externalChatId: chatId, text: z.string(), replyToExternalId: id.optional(), attachments: channelAttachmentsSchema.optional() });
}

export function createSocketChannel<C extends Credentials, D extends ChannelDeliverInput>(adapter: SocketAdapter<C, D>) {
  const { manifest, chatId, displayName, credentials } = adapter;
  const { bindingSchemas, configSchema } = socketSchemas(chatId);
  const keys = Object.keys(credentials);
  const secrets = z.strictObject(Object.fromEntries(keys.map(key =>
    [key, (credentials[key].schema ?? z.string().trim().min(1).max(4096)).nullable().optional()])));
  const configSave = z.object({
    enabled: z.boolean().optional(), fields: z.strictObject({ groupSenderPolicy: groupSenderPolicy.optional() }).optional(),
    secrets: secrets.optional(),
  });
  const pairing = channelPairingInputSchema({ senderId: id, label, privateChatId: chatId.optional() });
  return definePlugin(manifest, async (context, kit) => {
    const provider = await channelProvider(context, kit, {
      name: adapter.name, displayName, credentials: keys, bindingSchemas, schema: configSchema,
      config: { specVersion: "1", enabled: false, bindings: [], allowedSenders: [], groupSenderPolicy: "allowlist" },
      create: account => new SocketAccountService(context, kit.events, account, adapter),
    });
    return { methods: kit.rpc({
      ...provider.methods,
      ...(adapter.userId && {
        "channel.bindings.upsert": provider.byAccount(bindingSchemas.bindingUpsertInputSchema, async (service, input) =>
          service.bindings.upsert({ ...input, binding: await service.resolveBinding(input.binding) })),
        "channel.bindings.set": provider.byAccount(bindingSchemas.bindingsSetInputSchema, async (service, { bindings }) => {
          const rows = await Promise.all(bindings.map(binding => service.resolveBinding(binding)));
          if (new Set(rows.map(row => row.externalChatId)).size !== rows.length) throw alreadyExists("渠道会话绑定已存在。");
          return service.bindings.set(rows);
        }),
      }),
      "channel.deliver": provider.byAccount(adapter.deliverSchema, (service, input) => service.deliver(input)),
      "channel.config.save": provider.save(configSave, (service, input) => service.save(input as SaveCredentials)),
      "channel.secret.reveal": provider.byAccount(z.object({ key: id }), (service, { key }) => service.reveal(key)),
      "channel.auth.action": provider.byAccount(z.object({ action: z.literal("test") }), service => service.test()),
      "channel.pairing.manage": provider.byAccount(pairing, async (service, input) => {
        if (input.action === "start") return service.startPairing();
        if (input.action === "revoke") return service.revoke(input.senderId);
        return service.addSender(input);
      }),
      "channel.sendTest": provider.byAccount(z.object({ externalChatId: chatId, text: z.string().refine(text => Boolean(text.trim())).optional() }),
        (service, { externalChatId, text }) => service.deliver({ externalChatId, text: text ?? displayName + " 渠道测试消息。" }, true)),
    }) };
  });
}

function* split(text: string, limit: number, utf8: boolean) {
  if (!text.trim()) {
    yield "";
    return;
  }
  let offset = 0, start = 0, size = 0;
  for (const character of text) {
    const length = utf8 ? Buffer.byteLength(character) : character.length;
    if (size + length > limit) {
      const chunk = text.slice(start, offset);
      if (chunk.trim()) yield chunk;
      start = offset;
      size = 0;
    }
    size += length;
    offset += character.length;
  }
  const chunk = text.slice(start);
  if (chunk.trim()) yield chunk;
}

class SocketAccountService<C extends Credentials, D extends ChannelDeliverInput> {
  readonly bindings: ChannelBindingRegistry<SocketConfig>;
  private readonly changes = new SerialQueue();
  private readonly sends = new SerialQueue();
  private readonly pairing = new ChannelPairing();
  private readonly seen = new Map<string, true>();
  private readonly receiving = new Set<string>();
  private readonly inboundByChat = new Map<string, Promise<void>>();
  private lifetime = new AbortController();
  private active?: Transport<D>;
  private temporary?: Transport<D>;
  private disposed = false;
  private connection: Pick<ProviderConfiguration, "state" | "lastError"> = { state: "stopped" };

  constructor(private readonly context: PluginContext, private readonly events: PluginEventBus,
    private readonly account: ChannelAccount<SocketConfig>, private readonly adapter: SocketAdapter<C, D>) {
    this.bindings = new ChannelBindingRegistry(account, events, {
      run: work => this.changes.run(work), changed: () => this.bindings.emitChanged(),
      duplicate: "渠道会话绑定已存在。", missing: "渠道会话绑定不存在。",
    });
  }

  status() { return this.connection; }

  isPrivateChat(chatId: string) {
    return this.adapter.isPrivateChat?.(chatId) ?? this.account.config.allowedSenders.some(sender => sender.privateChatId === chatId);
  }

  async configuration(): Promise<ProviderConfiguration> {
    const { account, adapter } = this;
    const { config } = account;
    return {
      pluginId: adapter.manifest.id, displayName: adapter.displayName, nodeId: "local",
      ...this.connection, enabled: config.enabled, bindings: config.bindings,
      fields: [
        ...await Promise.all(Object.entries(adapter.credentials).map(async ([key, field]) => ({
          key, kind: "secret" as const, label: field.label, required: field.required !== false,
          description: field.description, configured: await this.vault(() => account.vault.configured(key)),
        }))),
        { key: "groupSenderPolicy", label: "群聊发件人", kind: "select", value: config.groupSenderPolicy, options: [
          { value: "allowlist", label: "仅白名单成员（推荐）" }, { value: "any", label: "群内任意成员" },
        ] },
      ],
      authFlow: { mode: "token", status: this.connection.state }, actions: ["test"],
      pairing: { ...this.pairing.current, allowlist: config.allowedSenders },
    };
  }

  private async vault<T>(operation: () => Promise<T>) {
    try { return await operation(); } catch { throw unavailable("暂时无法访问渠道 Vault 凭据。"); }
  }

  private async credentials(): Promise<Secrets<C>> {
    const { vault } = this.account;
    return Object.fromEntries(await Promise.all(Object.keys(this.adapter.credentials).map(async key =>
      [key, await this.vault(async () => await vault.configured(key) ? vault.read(key) : undefined)])));
  }

  private checkCredentials(values: Secrets<C>) {
    return !Object.entries(this.adapter.credentials).some(([key, field]) =>
      field.required !== false && !values[key as keyof C & string]);
  }

  reveal(key: string) {
    if (!Object.hasOwn(this.adapter.credentials, key)) throw invalidArgument("未知的渠道凭据字段。");
    return this.vault(async () => ({ key, value: await this.account.vault.read(key) }));
  }

  async start() {
    if (this.disposed || !this.account.config.enabled) return;
    try {
      const keys = await this.credentials();
      if (this.disposed) return;
      if (!this.checkCredentials(keys)) throw failedPrecondition("请先配置渠道 Vault 凭据。");
      this.active = this.transport(keys, false);
    } catch (error) {
      this.setState("error", isVortexError(error) && error.code === "FAILED_PRECONDITION"
        ? error.message : "渠道无法启动，请检查账号配置。");
    }
  }

  private setState(state: ChannelConnectionState, lastError?: string) {
    if (state === this.connection.state && lastError === this.connection.lastError) return;
    this.connection = { state, ...(lastError ? { lastError } : {}) };
    this.events.emit(CHANNEL_STATE_CHANGED_EVENT, { accountId: this.account.accountId, ...this.connection });
  }

  private transport(keys: Secrets<C>, temporary: boolean) {
    const { signal } = this.lifetime;
    return this.adapter.connect({
      fetch: this.account.fetch, agent: request => this.account.proxyAgent(request),
      state: (state, error) => { if (!temporary && !signal.aborted) this.setState(state, error); },
      receive: (message, loadMedia) => temporary ? Promise.resolve() : this.receive(message, signal, loadMedia),
      isBound: chatId => !temporary && !signal.aborted && Boolean(this.bindings.find(chatId)),
    }, keys);
  }

  private async stop() {
    this.lifetime.abort(unavailable("渠道已停止或账号配置已更改。"));
    const sockets = [this.active?.socket, this.temporary?.socket];
    this.active = this.temporary = undefined;
    this.pairing.clear();
    this.seen.clear();
    await Promise.all(sockets.map(socket => socket?.stop()));
    this.setState("stopped");
    this.lifetime = new AbortController();
  }

  dispose() {
    this.disposed = true;
    return this.changes.run(() => this.stop());
  }

  egressChanged() {
    return this.changes.run(async () => { await this.stop(); await this.start(); });
  }

  save({ enabled, fields, secrets }: SaveCredentials) {
    return this.changes.run(async () => {
      const config = this.account.config;
      const updates = Object.entries(secrets ?? {});
      const previous = await this.credentials();
      const next = { ...previous, ...Object.fromEntries(updates) };
      const configured = this.checkCredentials(next);
      if (enabled === true && !configured) throw failedPrecondition("启用渠道前须配置 Vault 凭据。");
      const on = (enabled ?? config.enabled) && configured;
      const policy = fields?.groupSenderPolicy ?? config.groupSenderPolicy;
      const rotate = updates.length > 0 || on !== config.enabled || (on && this.connection.state === "error");
      if (rotate) await this.stop();
      const applied: string[] = [];
      try {
        for (const [key, value] of updates) {
          await this.writeSecret(key, value);
          applied.push(key);
        }
        if (on !== config.enabled || policy !== config.groupSenderPolicy) {
          await this.account.saveConfig({ ...config, enabled: on, groupSenderPolicy: policy });
        }
      } catch (error) {
        await Promise.all(applied.map(key => this.writeSecret(key, previous[key as keyof C & string] ?? null)));
        throw error;
      } finally {
        if (rotate) await this.start();
      }
    });
  }

  private writeSecret(key: string, value: string | null) {
    const { vault } = this.account;
    return this.vault(() => value === null ? vault.delete(key) : vault.set(key, value));
  }

  private withTransport<T>(allowTemporary: boolean, work: (transport: Transport<D>, signal: AbortSignal) => Promise<T>) {
    const { signal } = this.lifetime;
    return this.sends.run(async () => {
      let transport = this.active;
      let ready = false;
      try {
        signal.throwIfAborted();
        if (this.disposed) throw unavailable("渠道已停止。");
        if (!transport) {
          if (!allowTemporary || this.account.config.enabled) throw failedPrecondition("请先启用渠道并配置 Vault 凭据。");
          const keys = await this.credentials();
          signal.throwIfAborted();
          if (!this.checkCredentials(keys)) throw failedPrecondition("请先配置渠道 Vault 凭据。");
          this.temporary = transport = this.transport(keys, true);
        }
        await transport.socket.ready(signal);
        ready = true;
        return await work(transport, signal);
      } catch (error) {
        if (ready) throw error;
        const cause = isVortexError(error) ? error : unavailable("渠道长连接未就绪。");
        throw new VortexError(cause.code, cause.message, { ...cause.details, deliveryUncertain: false });
      } finally {
        if (transport && this.temporary === transport) {
          this.temporary = undefined;
          await transport.socket.stop();
        }
      }
    });
  }

  async resolveBinding(binding: ChannelBinding) {
    if (!this.adapter.userId?.test(binding.externalChatId)) return binding;
    try {
      const externalChatId = await this.withTransport(true, (transport, signal) => transport.openDirect!(binding.externalChatId, signal));
      return { ...binding, externalChatId };
    } catch (error) {
      const cause = isVortexError(error) ? error : unavailable("无法打开私聊。");
      throw new VortexError(cause.code, cause.message + " 请通过私聊配对后再试。", cause.details);
    }
  }

  async test() {
    await this.changes.run(async () => {
      if (!this.disposed && this.account.config.enabled && this.connection.state === "error") {
        await this.stop();
        await this.start();
      }
    });
    return this.withTransport(true, async () => ({ ok: true, accountLabel: this.adapter.displayName }));
  }

  deliver(input: D | ChannelDeliverInput, test = false): Promise<ChannelDeliverResponse> {
    if (!input.text.trim() && !input.attachments?.length && !("approvalId" in input && input.approvalId)) {
      return Promise.reject(invalidArgument("需要正文或附件。", { deliveryUncertain: false }));
    }
    return this.withTransport(test, async (transport, signal) => {
      const externalMessageIds: string[] = [], warnings = new Set<string>();
      const { attachments, ...rest } = input;
      let first = true;
      const beforeSend = () => {
        if (signal.aborted) throw unavailable("渠道发送已取消。", { deliveryUncertain: false });
        if (!test && !this.bindings.find(input.externalChatId)) {
          throw failedPrecondition("请先绑定渠道会话。", { deliveryUncertain: false });
        }
      };
      try {
        for (const text of split(input.text, this.adapter.textLimit, this.adapter.utf8Limit ?? false)) {
          beforeSend();
          const result = await transport.send({ ...rest, text, first, ...(first && attachments?.length && { attachments }) } as SocketDelivery<D>, signal, beforeSend);
          first = false;
          if (typeof result === "string") externalMessageIds.push(result);
          else {
            externalMessageIds.push(...(result.externalMessageIds ?? [result.messageId]));
            for (const warning of result.warnings ?? []) warnings.add(warning);
          }
        }
      } catch (error) {
        if (!externalMessageIds.length && isVortexError(error)) throw error;
        throw new VortexError(isVortexError(error) ? error.code : "UNAVAILABLE", "渠道消息未能完整送达。",
          { ...(isVortexError(error) && error.details), deliveredExternalMessageIds: [
            ...externalMessageIds, ...(isVortexError(error) && Array.isArray(error.details?.deliveredExternalMessageIds)
              ? error.details.deliveredExternalMessageIds : []),
          ] });
      }
      return { delivered: true, externalMessageIds, ...(warnings.size && { warnings: [...warnings] }) };
    });
  }

  startPairing() {
    return this.changes.run(async () => {
      if (!this.account.config.enabled) throw failedPrecondition("请先启用渠道。");
      return this.pairing.start(600_000);
    });
  }

  addSender(sender: z.infer<typeof pairedSender>) {
    return this.changes.run(() => this.saveSender(sender));
  }

  private async saveSender(sender: z.infer<typeof pairedSender>) {
    const { config } = this.account;
    const prior = config.allowedSenders.find(row => row.senderId === sender.senderId);
    const current = { ...prior, ...sender };
    const bindings = this.bindings.withDefault(current.privateChatId);
    await this.account.saveConfig({ ...config, bindings,
      allowedSenders: [...config.allowedSenders.filter(row => row !== prior), current] });
    this.bindings.emitChanged();
  }

  revoke(senderId: string) {
    return this.changes.run(async () => {
      const { config } = this.account;
      const sender = config.allowedSenders.find(row => row.senderId === senderId);
      if (!sender) return;
      await this.account.saveConfig({ ...config, bindings: this.bindings.without(sender.privateChatId),
        allowedSenders: config.allowedSenders.filter(row => row !== sender) });
      this.bindings.emitChanged();
    });
  }

  private async receive(message: SocketInbound, signal: AbortSignal, loadMedia?: LoadMedia) {
    const { chatId, messageId, text } = message;
    if (signal.aborted || (!text.trim() && !message.attachments?.length && !loadMedia)) return;
    const key = chatId + "\0" + messageId;
    if (this.seen.has(key) || this.receiving.has(key)) return;
    this.receiving.add(key);
    const previous = this.inboundByChat.get(chatId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => this.routeInbound(message, signal, key, loadMedia));
    this.inboundByChat.set(chatId, current);
    try {
      await current;
    } finally {
      this.receiving.delete(key);
      if (this.inboundByChat.get(chatId) === current) this.inboundByChat.delete(chatId);
    }
  }

  private async routeInbound(message: SocketInbound, signal: AbortSignal, key: string, loadMedia?: LoadMedia) {
    if (signal.aborted) return;
    const { chatId, messageId, senderId, senderName, privateChat, text } = message;
    try {
      const command = /^\/pair(?:\s+(\d{6}))?\s*$/.exec(text.trim());
      if (privateChat && (command || this.account.config.allowedSenders.some(row => row.senderId === senderId && !row.privateChatId))) {
        await this.changes.run(async () => {
          if (signal.aborted) return;
          const pending = this.account.config.allowedSenders.find(row => row.senderId === senderId && !row.privateChatId);
          if (pending || (command?.[1] && this.pairing.check(command[1], key) === "accepted")) {
            await this.saveSender({ senderId, label: pending?.label ?? senderName, privateChatId: chatId });
            if (!pending) this.pairing.clear();
          }
        });
      }
      if (command) return;
      const { groupSenderPolicy, allowedSenders } = this.account.config;
      if (!privateChat && groupSenderPolicy !== "any" && !allowedSenders.some(row => row.senderId === senderId)) return;
      if (signal.aborted || !this.bindings.find(chatId)) return;
      if (!this.context.host.listCapabilityProviders(CHANNEL_BRIDGE_CAPABILITY).some(({ pluginId }) => pluginId === mainApp)) {
        await this.notifyInbound(message, "主应用渠道桥接尚未就绪，消息暂未送达。", signal);
        return;
      }
      const media = await loadMedia?.();
      const binding = this.bindings.find(chatId);
      if (signal.aborted || !binding) return;
      const attachments = media?.attachments ?? message.attachments;
      const body = media?.notices.length ? [text, ...media.notices].filter(Boolean).join("\n") : text;
      if (!body.trim() && !attachments?.length) return;
      await abortable(this.context.host.callCapability(CHANNEL_BRIDGE_CAPABILITY, "channelBridge.inbound", {
        channelPluginId: this.adapter.manifest.id, accountId: this.account.accountId, externalChatId: chatId,
        externalMessageId: messageId, senderId, senderName, text: body, ...(attachments?.length && { attachments }), target: binding.target,
      }, { pluginId: mainApp }), signal);
      if (!signal.aborted) remember(this.seen, key, true);
    } catch (error) {
      if (!signal.aborted) {
        if (isVortexError(error) && error.code === "ALREADY_EXISTS") remember(this.seen, key, true);
        else {
          this.context.logger.warn("渠道入站消息暂未送达。");
          const rejected = isVortexError(error) && ["NOT_FOUND", "FAILED_PRECONDITION", "FORBIDDEN"].includes(error.code);
          await this.notifyInbound(message, rejected ? "当前绑定的目标不可用，请在 Hikoo 中检查路由绑定。"
            : "主应用暂时不可用，请稍后重试。", signal);
        }
      }
    }
  }

  private async notifyInbound({ chatId, messageId }: SocketInbound, text: string, signal: AbortSignal) {
    if (signal.aborted) return;
    await this.deliver({ externalChatId: chatId, replyToExternalId: messageId, text }).catch(() => undefined);
  }
}
