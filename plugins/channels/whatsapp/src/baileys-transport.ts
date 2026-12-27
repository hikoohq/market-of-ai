import { createDecipheriv, createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Agent } from "node:https";
import type { Readable } from "node:stream";
import { channelEndpoint, decodeAttachmentData, downloadChannelMedia, rasterAttachment, sanitizeFilename,
  type ChannelFetch, type ChannelMediaSource } from "@hikoo-ext/channel-shared";
import makeWASocket, {
  DisconnectReason, generateMessageIDV2, getMediaKeys, getUrlFromDirectPath, initAuthCreds, isLidUser, isPnUser, jidNormalizedUser,
  normalizeMessageContent, proto, WAMessageStatus,
  type AnyMessageContent, type AuthenticationState, type BinaryNode, type MediaDownloadOptions, type SignalDataTypeMap, type WAMessage, type WAVersion,
} from "@whiskeysockets/baileys";
import qrcode = require("qrcode-generator");
import { failedPrecondition, invalidArgument, unavailable } from "@hikoo-core/ai-law-contracts";
import type { WhatsAppAuthStore } from "./auth-store.js";
import { abortable, type WhatsAppEvents, type WhatsAppSendOptions, type WhatsAppTransport } from "./transport.js";
import type { ChannelAttachment, QrMatrixData } from "@hikoo-core/ai-law-contracts";
import { normalizeWhatsAppJid } from "./types.js";
import { WHATSAPP_MEDIA_HOSTS } from "./contract.js";

const silentLogger = {
  level: "silent",
  child: () => silentLogger,
  trace() {}, debug() {}, info() {}, warn() {}, error() {},
};

const ACK_TIMEOUT_MS = 10_000;
const VERSION_FETCH_TIMEOUT_MS = 5_000;
const VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MEDIA_TIMEOUT_MS = 20_000;
const MEDIA_TAG_BYTES = 10;
const WA_WEB_SW_URL = "https://web.whatsapp.com/sw.js";
const WA_WEB_SW_HEADERS = {
  "sec-fetch-site": "none",
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};
const CLIENT_REVISION_RE = /\\?"client_revision\\?":\s*(\d+)/;
const CONTROL_FIELDS = new Set([
  "protocolMessage", "senderKeyDistributionMessage", "fastRatchetKeySenderKeyDistributionMessage", "messageContextInfo",
  "reactionMessage", "encReactionMessage", "keepInChatMessage", "pollUpdateMessage", "pinInChatMessage", "call",
]);

export interface BaileysTransportOptions {
  fetch?: ChannelFetch;
  versionTimeoutMs?: number;
  versionCacheTtlMs?: number;
  createSocket?: typeof makeWASocket;
  downloadMedia?: (message: WAMessage, options: MediaDownloadOptions) => Promise<Readable>;
}

export function qrMatrix(value: string): QrMatrixData {
  const qr = qrcode(0, "M");
  qr.addData(value);
  qr.make();
  const size = qr.getModuleCount();
  let modules = "";
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      modules += qr.isDark(row, col) ? "1" : "0";
    }
  }
  return { size, modules };
}

function phoneJid(jid: string | null | undefined): string | null {
  return normalizeWhatsAppJid(jidNormalizedUser(jid ?? undefined));
}

async function readMediaStream(download: (signal: AbortSignal) => Promise<Readable>, signal: AbortSignal, maxBytes: number) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(MEDIA_TIMEOUT_MS)]);
  let stream: Readable | undefined;
  const destroy = () => stream?.destroy();
  const chunks: Buffer[] = [];
  let size = 0;
  deadline.addEventListener("abort", destroy, { once: true });
  try {
    deadline.throwIfAborted();
    const pending = download(deadline).then(result => {
      stream = result;
      if (deadline.aborted) result.destroy();
      return result;
    });
    for await (const chunk of await abortable(pending, deadline)) {
      deadline.throwIfAborted();
      size += chunk.length;
      if (size > maxBytes) throw invalidArgument("WhatsApp 附件超过大小限额。");
      chunks.push(chunk);
    }
    deadline.throwIfAborted();
    return Buffer.concat(chunks, size);
  } finally {
    deadline.removeEventListener("abort", destroy);
    destroy();
  }
}

export class BaileysTransport implements WhatsAppTransport {
  private readonly fetch: ChannelFetch;
  private readonly versionTimeoutMs: number;
  private readonly versionCacheTtlMs: number;
  private readonly createSocket: typeof makeWASocket;
  private readonly downloadMedia: BaileysTransportOptions["downloadMedia"];
  private cachedVersion?: { version: WAVersion; expiresAt: number };

  constructor(
    private readonly proxyAgent: (signal: AbortSignal) => Agent | undefined,
    options: BaileysTransportOptions = {},
  ) {
    this.fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.versionTimeoutMs = options.versionTimeoutMs ?? VERSION_FETCH_TIMEOUT_MS;
    this.versionCacheTtlMs = options.versionCacheTtlMs ?? VERSION_CACHE_TTL_MS;
    this.createSocket = options.createSocket ?? makeWASocket;
    this.downloadMedia = options.downloadMedia;
  }

  private async fetchMedia(file: { url?: string | null; directPath?: string | null; mediaKey?: Uint8Array | null },
    type: "image" | "audio" | "document", signal: AbortSignal, maxBytes: number) {
    const url = file.directPath ? getUrlFromDirectPath(file.directPath) : file.url;
    if (!url || !file.mediaKey?.length) throw invalidArgument("WhatsApp 附件缺少地址或密钥。");
    const { iv, cipherKey, macKey } = await getMediaKeys(file.mediaKey, type);
    if (!macKey) throw invalidArgument("WhatsApp 附件缺少校验密钥。");
    // AES-CBC adds up to one padding block. WhatsApp appends a ten-byte media MAC.
    const { data } = await downloadChannelMedia(this.fetch, url, {
      hosts: WHATSAPP_MEDIA_HOSTS, headers: { origin: "https://web.whatsapp.com" },
      signal, maxBytes: maxBytes + 16 + MEDIA_TAG_BYTES, timeoutMs: MEDIA_TIMEOUT_MS,
    });
    if (data.length <= MEDIA_TAG_BYTES) throw invalidArgument("WhatsApp 附件内容不完整。");
    const encrypted = data.subarray(0, -MEDIA_TAG_BYTES), tag = data.subarray(-MEDIA_TAG_BYTES);
    const expected = createHmac("sha256", macKey).update(iv).update(encrypted).digest().subarray(0, MEDIA_TAG_BYTES);
    if (!timingSafeEqual(tag, expected)) throw invalidArgument("WhatsApp 附件完整性校验失败。");
    const decipher = createDecipheriv("aes-256-cbc", cipherKey, iv);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
  }

  private async resolveVersion(signal: AbortSignal): Promise<WAVersion | undefined> {
    signal.throwIfAborted();
    if (this.cachedVersion && Date.now() < this.cachedVersion.expiresAt) return this.cachedVersion.version;
    const merged = AbortSignal.any([signal, AbortSignal.timeout(this.versionTimeoutMs)]);
    try {
      const response = await abortable(this.fetch(WA_WEB_SW_URL, {
        method: "GET", headers: WA_WEB_SW_HEADERS, signal: merged,
      }), merged);
      if (!response.ok) return undefined;
      const body = await abortable(response.text(), merged);
      const rev = Number(body.match(CLIENT_REVISION_RE)?.[1]);
      if (!Number.isSafeInteger(rev) || rev <= 0) return undefined;
      const version: WAVersion = [2, 3000, rev];
      this.cachedVersion = { version, expiresAt: Date.now() + this.versionCacheTtlMs };
      return version;
    } catch {
      if (signal.aborted) throw signal.reason;
      return undefined;
    }
  }

  async connect(store: WhatsAppAuthStore, events: WhatsAppEvents, signal: AbortSignal) {
    const authError = () => {
      if (!signal.aborted) events.onDisconnected(store.relinkRequired ? "invalidAuth" : "lost");
    };
    const state = await store.loadState(initAuthCreds, signal, authError);
    signal.throwIfAborted();
    const auth: AuthenticationState = {
      creds: state.creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const keys = await state.getKeys<SignalDataTypeMap[T]>(type, ids);
          if (type === "app-state-sync-key") {
            const appKeys = keys as Record<string, proto.Message.IAppStateSyncKeyData>;
            for (const [id, key] of Object.entries(appKeys)) {
              appKeys[id] = proto.Message.AppStateSyncKeyData.fromObject(key);
            }
          }
          return keys;
        },
        set: state.setKeys,
      },
    };
    const version = await this.resolveVersion(signal);
    signal.throwIfAborted();
    const agent = this.proxyAgent(signal);
    const socket = this.createSocket({
      auth,
      agent,
      fetchAgent: agent,
      ...(version ? { version } : {}),
      logger: silentLogger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      emitOwnEvents: false,
      getMessage: async () => undefined,
    });
    let haveQr!: () => void;
    const firstQr = new Promise<void>((resolve) => { haveQr = resolve; });
    let connected!: () => void;
    const ready = new Promise<void>((resolve) => { connected = resolve; });
    let incoming = abortable(ready, signal).catch(() => undefined);
    let saved = Promise.resolve();
    let ownPhoneJid: string | null = null;
    const resolveJid = async (jid: string, alternate?: string | null) =>
      phoneJid(jid) ?? phoneJid(alternate) ??
      (isLidUser(jid) ? phoneJid(await socket.signalRepository.lidMapping.getPNForLID(jid)) : null);
    const pendingAcks = new Map<string, { resolve(): void; reject(error: Error): void }>();
    const settleAck = (id: string | null | undefined, error?: Error) => {
      if (!id) return;
      const pending = pendingAcks.get(id);
      if (!pending) return;
      pendingAcks.delete(id);
      if (error) pending.reject(error);
      else pending.resolve();
    };
    const closeAcks = () => {
      for (const { reject } of pendingAcks.values()) reject(unavailable("WhatsApp 连接已关闭。"));
      pendingAcks.clear();
    };
    const rejected = () => unavailable("WhatsApp 服务端拒绝发送消息。", { deliveryUncertain: false });
    socket.ws.on("CB:ack,class:message", ({ attrs }: BinaryNode) => settleAck(attrs?.id, attrs?.error === undefined ? undefined : rejected()));
    socket.ev.on("messages.update", (updates) => {
      for (const { key, update } of updates) {
        if (update.status === WAMessageStatus.ERROR) settleAck(key.id, rejected());
        else if (key.fromMe && update.status !== null && update.status !== undefined && update.status >= WAMessageStatus.SERVER_ACK) settleAck(key.id);
      }
    });

    socket.ev.on("creds.update", (patch) => {
      if (signal.aborted) return;
      Object.assign(state.creds, patch);
      saved = state.saveCreds().catch(authError);
    });
    socket.ev.on("connection.update", ({ qr, connection, lastDisconnect }) => {
      if (connection === "close") closeAcks();
      if (signal.aborted) return;
      if (qr) {
        haveQr();
        events.onQr(qr, qrMatrix(qr));
      }
      if (connection === "open") {
        const linkedJid = socket.user?.id;
        saved = (async () => {
          ownPhoneJid = linkedJid ? await resolveJid(linkedJid) : null;
          if (signal.aborted) return;
          if (!ownPhoneJid) {
            events.onDisconnected("invalidAuth");
            return;
          }
          state.creds.registered = true;
          await state.saveCreds();
          if (signal.aborted) return;
          events.onConnected(ownPhoneJid);
          connected();
        })().catch(authError);
      }
      if (connection === "close") {
        const err = lastDisconnect?.error as { output?: { statusCode?: number; payload?: { message?: string } }; message?: string } | undefined;
        const code = err?.output?.statusCode;
        if (code === 405) this.cachedVersion = undefined;
        const message = err?.message || err?.output?.payload?.message;
        const detail = code !== undefined || message ? { ...(code !== undefined && { statusCode: code }), ...(message && { message }) } : undefined;
        void saved.then(() => {
          if (signal.aborted) return;
          if (code === DisconnectReason.forbidden || code === DisconnectReason.multideviceMismatch) {
            events.onDisconnected("restricted", detail);
          } else {
            events.onDisconnected(code === DisconnectReason.loggedOut ? "loggedOut"
              : code === DisconnectReason.restartRequired ? "restart" : "lost", detail);
          }
        });
      }
    });

    const forward = async (wire: WAMessage) => {
      const { key, message, pushName } = wire;
      const remote = key.remoteJid;
      if (signal.aborted || !remote || (!isPnUser(remote) && !isLidUser(remote)) || !key.id) return;
      const content = normalizeMessageContent(message);
      if (!content || !Object.entries(content).some(([field, value]) => value != null && !CONTROL_FIELDS.has(field))) return;
      const chatJid = await resolveJid(remote, key.remoteJidAlt);
      const senderJid = key.fromMe ? ownPhoneJid
        : key.participant ? await resolveJid(key.participant, key.participantAlt) : chatJid;
      if (signal.aborted || !chatJid || !senderJid) return;
      const image = content.imageMessage, audio = content.audioMessage;
      const document = content.documentMessage ?? content.documentWithCaptionMessage?.message?.documentMessage;
      const file = image ?? audio ?? document;
      let media: ChannelMediaSource[] | undefined;
      if (file) {
        const bytes = file.fileLength == null ? undefined : Number(file.fileLength.toString());
        media = [{
          kind: image ? "image" : audio ? "audio" : "file", mimeType: file.mimetype ?? undefined,
          filename: document?.fileName ?? undefined, bytes,
          width: image?.width || undefined, height: image?.height || undefined, durationSec: audio?.seconds ?? undefined,
          load: async maxBytes => {
            if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > maxBytes)) {
              throw invalidArgument("WhatsApp 附件大小无效或超过限额。");
            }
            if (file.url) channelEndpoint(file.url, "https:", WHATSAPP_MEDIA_HOSTS);
            if (file.directPath && !/^\/(?!\/)[^\x00-\x20\\]+$/.test(file.directPath)) throw invalidArgument("WhatsApp 附件路径无效。");
            const downloader = this.downloadMedia;
            const data = downloader
              ? await readMediaStream(deadline => downloader({ ...wire, message: image ? { imageMessage: image }
                : audio ? { audioMessage: audio } : { documentMessage: document } }, { options: { signal: deadline, redirect: "error" } }), signal, maxBytes)
              : await this.fetchMedia(file, image ? "image" : audio ? "audio" : "document", signal, maxBytes);
            if (!data.length || data.length > maxBytes || (bytes !== undefined && data.length !== bytes)
              || (file.fileSha256?.length === 32 && !createHash("sha256").update(data).digest().equals(file.fileSha256))) {
              throw invalidArgument("WhatsApp 附件内容不完整。");
            }
            return { data, mimeType: file.mimetype ?? undefined };
          },
        }];
      }
      await events.onMessage({
        chatJid, senderJid, messageId: key.id, fromMe: key.fromMe === true,
        text: content.conversation ?? content.extendedTextMessage?.text ?? image?.caption ?? document?.caption ?? undefined, media,
        senderName: pushName ?? undefined,
      });
    };
    socket.ev.on("messages.upsert", ({ messages, type }) => {
      if ((type !== "notify" && type !== "append") || signal.aborted) return;
      for (const message of messages) incoming = incoming.then(() => forward(message)).catch(() => undefined);
    });

    const send = async (jid: string, content: AnyMessageContent, replyTo?: string, options?: WhatsAppSendOptions) => {
      const active = options ? AbortSignal.any([signal, options.signal]) : signal;
      active.throwIfAborted();
      const messageId = generateMessageIDV2(socket.user?.id);
      options?.onMessageId(messageId);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ack = new Promise<void>((resolve, reject) => { pendingAcks.set(messageId, { resolve, reject }); });
      try {
        const sent = socket.sendMessage(jid, {
          ...content, ...(replyTo ? { contextInfo: { stanzaId: replyTo, participant: jid } } : {}),
        }, { messageId, mediaUploadTimeoutMs: 60_000 }).then(result => {
          if (!result?.key.id) throw unavailable("WhatsApp 未返回发送回执。");
          const externalMessageId = result.key.id;
          if (pendingAcks.has(messageId)) timer = setTimeout(() => settleAck(messageId,
            unavailable("WhatsApp 未确认消息送达。", { deliveryUncertain: true, externalMessageId })), ACK_TIMEOUT_MS);
          return externalMessageId;
        });
        const [id] = await abortable(Promise.all([sent, ack]), active);
        return id;
      } finally {
        clearTimeout(timer);
        settleAck(messageId);
      }
    };

    return {
      async requestPairingCode(phoneDigits: string) {
        await abortable(firstQr, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
        signal.throwIfAborted();
        if (state.creds.registered) throw failedPrecondition("设备已经关联。");
        return socket.requestPairingCode(phoneDigits);
      },
      sendText(jid: string, text: string, replyTo?: string, options?: WhatsAppSendOptions) {
        return send(jid, { text, linkPreview: null }, replyTo, options);
      },
      sendMedia(jid: string, attachment: ChannelAttachment, caption?: string, replyTo?: string, options?: WhatsAppSendOptions) {
        const data = decodeAttachmentData(attachment), mimetype = attachment.mimeType;
        const content: AnyMessageContent = rasterAttachment(attachment, data) ? { image: data, mimetype, caption }
          : attachment.kind === "audio" && mimetype.startsWith("audio/") ? { audio: data, mimetype, ptt: false }
          : { document: data, mimetype, fileName: sanitizeFilename(attachment.filename, mimetype), caption };
        return send(jid, content, replyTo, options);
      },
      async logout() {
        if (state.creds.registered || state.creds.account) await socket.logout();
      },
      close: () => {
        closeAcks();
        agent?.destroy();
        return socket.end(undefined);
      },
    };
  }
}
