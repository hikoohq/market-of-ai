import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { promises as timers } from "node:timers";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setInterval as ticks } from "node:timers/promises";
import { CHANNEL_MANAGER_METHODS, type ChannelAttachment, type ChannelConfigGetResponse, CHANNEL_PROVIDER_METHODS, alreadyExists, failedPrecondition, type PluginContext, type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { APP_SECRET_KEY, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { createLarkPlugin, type LarkConnectionOptions, type LarkInboundMessage } from "./index.js";
import { LarkApi } from "./lark-api.js";
import type { PairingSessionState } from "./types.js";

const appId = "cli_0123456789abcdef", appSecret = "fixture-lark-secret";
const sender = "ou_fixture_user", outsider = "ou_other_user", botId = "ou_fixture_bot";
const mediaPayloads = { img_key: Buffer.from("89504e470d0a1a0a", "hex"), audio_key: Buffer.from("OggS audio"), file_key: Buffer.from("%PDF- file") };
const privateChat = "oc_private_chat", group = "oc_fixture_group", otherGroup = "oc_another_group";
const groupBinding = { externalChatId: group, target: { kind: "secretary" } };
const botMention = { key: "@_user_1", openId: botId, name: "Fixture" };
const messagesPath = "/open-apis/im/v1/messages";
const replyPath = (id: string) => messagesPath + "/om_" + id + "/reply";
const main: RpcCallContext = { callerKind: "plugin", callerId: MAIN_APP_PLUGIN_ID };
const ui: RpcCallContext = { callerKind: "ui", callerId: PLUGIN_ID };
const message = (id: string, text: string, chatId = privateChat, senderOpenId = sender): LarkInboundMessage => ({
  eventId: "event-" + id, messageId: "om_" + id, chatId, chatType: chatId === privateChat ? "p2p" : "group",
  senderOpenId, senderType: "user", messageType: "text", text,
});
const mentionGroup = (id: string, text: string, chatId = group, senderOpenId = sender): LarkInboundMessage => ({
  ...message(id, botMention.key + " " + text, chatId, senderOpenId), mentions: [botMention],
});

async function until(check: () => unknown | Promise<unknown>) {
  for await (const _ of ticks(10, undefined, { signal: AbortSignal.timeout(3000) })) if (await check()) return;
}

async function fixture(t: TestContext, {
  ready = true, chatName = () => "Fixture group",
}: {
  ready?: boolean;
  chatName?: (chatId: string) => string | undefined | Promise<string | undefined>;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), "hikoo-lark-"));
  const sockets: LarkConnectionOptions[] = [], closed: string[] = [];
  const inbound: Array<Record<string, unknown>> = [], sent: string[] = [], grants: string[][] = [];
  let releaseBridge!: () => void;
  const bridgeGate = new Promise<void>((resolve) => { releaseBridge = resolve; });
  const vault = new Map<string, string>(), secret = () => vault.get(`plugins/${PLUGIN_ID}/default:${APP_SECRET_KEY}`);
  let rejectBot = false, rejectMedia = false, expireMediaOnce = false, botLookups = 0;
  const sentKinds: string[] = [], requests: string[] = [], chatLookups: string[] = [];
  const received: Array<[key: string, type: string | null]> = [], sentTo: Array<[path: string, chatId?: string]> = [];
  t.mock.method(globalThis, "fetch", async (value: string | URL, init: RequestInit) => {
    const { pathname, host, search, searchParams } = new URL(value);
    requests.push(pathname + search);
    if (pathname.includes("/resources/")) {
      const key = pathname.split("/").at(-1)!;
      received.push([key, searchParams.get("type")]);
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-lark-token");
      if (expireMediaOnce) { expireMediaOnce = false; return new Response(null, { status: 401 }); }
      return new Response(mediaPayloads[key as keyof typeof mediaPayloads]);
    }
    if (pathname.endsWith("/images") || pathname.endsWith("/files")) {
      if (rejectMedia) return Response.json({ code: 99991672 }, { status: 403 });
      const form = await new Response(init.body, { headers: init.headers }).formData();
      const png = pathname.endsWith("/images"), file = form.get(png ? "image" : "file");
      assert.ok(file && typeof file !== "string");
      const type = png ? "message" : file.name.endsWith(".pdf") ? "pdf" : "stream";
      assert.equal(form.get(png ? "image_type" : "file_type"), type);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), png ? mediaPayloads.img_key : mediaPayloads.file_key);
      return Response.json({ code: 0, data: png ? { image_key: "uploaded-img" } : { file_key: "uploaded-file" } });
    }
    if (pathname.endsWith("/internal")) {
      grants.push([host, JSON.parse(String(init.body)).app_secret]);
      return Response.json({ code: 0, tenant_access_token: "fixture-lark-token", expire: 7200 });
    }
    if (pathname.endsWith("/info")) {
      botLookups++;
      return rejectBot
        ? Response.json({ code: 10003, msg: secret() + " fixture-lark-token " + secret() })
        : Response.json({ code: 0, bot: { app_name: "Fixture", open_id: botId } });
    }
    if (pathname.startsWith("/open-apis/im/v1/chats/")) {
      assert.equal(init.method, "GET");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-lark-token");
      const chatId = pathname.split("/").at(-1)!;
      chatLookups.push(chatId);
      const name = await chatName(chatId);
      return name === undefined ? Response.json({ code: 99991672 }, { status: 403 }) : Response.json({ code: 0, data: { name } });
    }
    const outgoing = JSON.parse(String(init.body));
    if (outgoing.msg_type === "text") sent.push(JSON.parse(outgoing.content).text);
    sentKinds.push(outgoing.msg_type);
    sentTo.push([pathname + search, outgoing.receive_id]);
    return Response.json({ code: 0, data: { message_id: "om_delivered" } });
  });
  const host: PluginContext["host"] = {
    async callCapability<T>(capability: string, method: string, params = {} as Record<string, unknown>, options?: { pluginId?: string }) {
      if (capability === "hikoo.core") {
        assert.equal(options?.pluginId, "vortex.core");
        const key = String(params.key);
        if (method === "secrets.status") return (params.keys as string[]).map(key => ({ key, configured: vault.has(key) })) as T;
        if (method === "secrets.set") return vault.set(key, String(params.value)) as T;
        if (method === "secrets.delete") return vault.delete(key) as T;
        if (!vault.has(key)) throw failedPrecondition("Credential missing");
        return vault.get(key) as T;
      }
      assert.deepEqual([options?.pluginId, method], [MAIN_APP_PLUGIN_ID, "channelBridge.inbound"]);
      inbound.push(params);
      if (params.externalMessageId === "om_exists") { await bridgeGate; throw alreadyExists("Already accepted"); }
      return { accepted: true, duplicate: params.externalMessageId === "om_duplicate" } as T;
    },
    listCapabilityProviders: (name) => name === "channel.bridge" ? [{ pluginId: MAIN_APP_PLUGIN_ID, capability: { name, version: 1 } }] : [],
    listCapabilities: () => [], emitEvent: () => {}, onEvent: () => () => {},
  };
  const activate = () => createLarkPlugin({ transport: { connect(options) {
    sockets.push(options);
    if (ready) options.onState("connected");
    return { close() { closed.push(options.baseUrl); } };
  } } }).activate({ pluginId: PLUGIN_ID, homeDir: home, dataDir: home, configDir: home, cacheDir: home, host, logger: console });
  let instance = await activate();
  t.after(async () => { releaseBridge(); await instance.dispose?.(); await rm(home, { recursive: true, force: true }); });
  const call = async <T = unknown>(method: string, params = {}, caller = main) => await instance.methods![method](params, caller) as T;
  await call("channel.accounts.create", { accountId: "default" });
  await call("channel.config.save", { enabled: true, fields: { appId }, secrets: { appSecret } });
  if (ready) await call("channel.auth.action", { action: "test" });
  return {
    call, home, inbound, sent, sentKinds, received, sentTo, requests, chatLookups, grants, sockets, closed, releaseBridge,
    expireMedia: () => { expireMediaOnce = true; }, rejectMedia: () => { rejectMedia = true; }, snapshot: () => call<ChannelConfigGetResponse>("channel.config.get"),
    emit: (msg: LarkInboundMessage) => sockets.at(-1)!.onMessage(msg),
    rejectBot: (rejected = true) => { rejectBot = rejected; }, botLookups: () => botLookups, secret,
    startPairing: () => call<PairingSessionState>("channel.pairing.manage", { action: "start" }),
    async reload() { await instance.dispose?.(); instance = await activate(); },
  };
}

test("S-8, S-9 and long-connection rotation on domain and Secret changes", async (t) => {
  const f = await fixture(t);
  for (const caller of [ui, { callerKind: "member", callerId: "m" }, { callerKind: "plugin", callerId: "other.plugin" }] as const)
    for (const method of [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS]) await assert.rejects(f.call(method, {}, caller), { code: "FORBIDDEN" });
  for (const output of [await readFile(join(f.home, "channels/lark.json"), "utf8"), JSON.stringify(await f.snapshot())]) assert.doesNotMatch(output, /fixture-lark-(secret|token)/);
  await f.call("channel.config.save", { fields: { domain: "feishu" } });
  await f.call("channel.config.save", { secrets: { appSecret: "fixture-lark-other-secret" } });
  assert.deepEqual(await f.call("channel.secret.reveal", { key: "appSecret" }), { key: "appSecret", value: f.secret() });
  await f.call("channel.auth.action", { action: "test" });
  assert.deepEqual(f.closed, ["https://open.larksuite.com", "https://open.feishu.cn"]);
  assert.deepEqual(f.grants.at(-1), ["open.feishu.cn", "fixture-lark-other-secret"]);
  f.rejectBot();
  await assert.rejects(f.call("channel.auth.action", { action: "test" }), (error: unknown) => {
    const err = error as { message?: string };
    assert.match(err.message ?? "", /飞书\/Lark/);
    assert.doesNotMatch(err.message ?? "", /fixture-lark-/);
    return true;
  });
  await f.call("channel.config.save", { secrets: { appSecret: null } });
  await assert.rejects(f.call("channel.secret.reveal", { key: "appSecret" }), { code: "NOT_FOUND" });
  assert.deepEqual([f.secret(), (await f.snapshot()).state], [undefined, "stopped"]);
});

test("Lark test and save recover a dead socket and reject unbound replies without sending", async t => {
  const f = await fixture(t);
  const last = () => f.sockets.at(-1)!;
  await until(() => f.sockets.length === 1);
  const original = last();
  original.onState("error", "Fixture connection lost");
  await f.call("channel.auth.action", { action: "test" });
  assert.deepEqual([f.sockets.length, f.closed.length, original.signal.aborted], [2, 1, true]);
  const replacement = last();
  replacement.onState("error", "Fixture connection lost again");
  await f.call("channel.config.save", { enabled: true });
  assert.deepEqual([f.sockets.length, f.closed.length, replacement.signal.aborted], [3, 2, true]);
  const requests = f.requests.length;
  await assert.rejects(f.call("channel.deliver", { externalChatId: "oc_unbound_fixture", text: "Blocked" }),
    { code: "FAILED_PRECONDITION", details: { deliveryUncertain: false } });
  assert.equal(f.requests.length, requests);
});

test("Lark test sends report disabled accounts and missing credentials", async t => {
  const f = await fixture(t, { ready: false });
  await f.call("channel.bindings.upsert", { binding: groupBinding });
  const send = () => f.call("channel.sendTest", { externalChatId: group });
  await f.call("channel.config.save", { enabled: false });
  await assert.rejects(send(), { code: "FAILED_PRECONDITION", details: { code: "LARK_ACCOUNT_DISABLED" } });
  await f.call("channel.config.save", { enabled: true, secrets: { appSecret: null } });
  await assert.rejects(send(), { code: "FAILED_PRECONDITION", details: { code: "LARK_CREDENTIALS_MISSING" } });
  assert.deepEqual(f.sent, []);
});

test("non-blocking private ingress, unmentioned group rejection, deduplication and revocation", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"] });
  const pair = () => f.call<PairingSessionState>("channel.pairing.manage", { action: "start" });
  assert.equal(Date.parse((await pair()).expiresAt) - Date.now(), 600_000);
  t.mock.timers.tick(600_000);
  assert.equal((await f.snapshot()).pairing?.code, undefined);
  const { code } = await pair(), wrong = "/pair " + (code === "000000" ? "000001" : "000000");
  for (const event of [message("wrong1", wrong), message("wrong2", wrong), message("group_pair", "/pair " + code, group), message("wrong3", wrong)]) f.emit(event);
  await until(async () => (await f.snapshot()).pairing?.code === undefined);
  assert.deepEqual((await f.snapshot()).pairing?.allowlist, []);
  f.emit(message("paired", "/pair " + (await pair()).code));
  await until(() => f.sent.length === 1);
  assert.equal((await f.snapshot()).pairing?.allowlist[0]?.privateChatId, privateChat);
  await assert.rejects(f.call("channel.sendTest", { externalChatId: group }), { code: "FAILED_PRECONDITION" });
  await assert.rejects(f.call("channel.deliver", { externalChatId: group, text: "group" }, main), { code: "FAILED_PRECONDITION" });
  f.emit(message("blocked", "stranger", group, outsider));
  f.emit(message("group_post", "group", group));
  assert.equal(f.emit(message("exists", "hello")), undefined);
  await until(() => f.inbound.length === 1);
  f.emit({ ...message("another", "retry"), eventId: "event-exists" });
  f.emit(message("duplicate", "duplicate"));
  f.releaseBridge();
  await until(() => f.inbound.length >= 2);
  assert.deepEqual(f.inbound.map(({ externalMessageId, text }) => [externalMessageId, text]), [["om_exists", "hello"], ["om_duplicate", "duplicate"]]);
  await f.call("channel.pairing.manage", { action: "revoke", senderId: sender });
  assert.deepEqual((await f.snapshot()).bindings, []);
  await assert.rejects(f.call("channel.deliver", { externalChatId: privateChat, text: "revoked" }, main), { code: "FAILED_PRECONDITION" });
});

test("Lark waits five seconds with the same UUID and returns longer 429 delays to the bridge", async t => {
  const waits: number[] = [], ids: string[] = [];
  const wait = t.mock.method(timers, "setTimeout", async (ms: number) => { waits.push(ms); });
  syncBuiltinESMExports();
  t.after(() => { wait.mock.restore(); syncBuiltinESMExports(); });
  const api = new LarkApi(undefined, async (url, init) => {
    if (String(url).endsWith("/internal")) return Response.json({ code: 0, tenant_access_token: "token", expire: 7200 });
    ids.push(JSON.parse(String(init?.body)).uuid);
    return new Response(null, { status: 429, headers: { "Retry-After": ids.length === 1 ? "5" : "40" } });
  });
  const send = () => api.sendText({ baseUrl: "https://example.invalid", appId, appSecret, signal: new AbortController().signal },
    { externalChatId: privateChat, text: "limited" });
  for (let i = 0; i < 2; i++) await assert.rejects(send(), (error: unknown) => {
    assert.partialDeepStrictEqual({ ...error as object }, { code: "UNAVAILABLE", details: { deliveryUncertain: false, retryAfterMs: 30_000 } });
    return true;
  });
  assert.deepEqual(waits, [5000]);
  assert.equal(ids.length, 3);
  assert.equal(ids[0], ids[1]);
});

test("token refresh preserves send IDs and UTF-16 partial delivery uses reply then push", async (t) => {
  const sent: Array<{ url: string; text: string; uuid: string }> = [];
  let grants = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/internal")) return Response.json({ code: 0, tenant_access_token: "token-" + ++grants, expire: 7200 });
    const { content, uuid } = JSON.parse(String(init.body));
    sent.push({ url, text: JSON.parse(content).text, uuid });
    if (sent.length === 1) return Response.json({ code: 99991663 });
    if (sent.length === 2) return Response.json({ code: 0, data: { message_id: "first-id" } });
    return Response.json({ code: 1 }, { status: 503 });
  });
  const first = "a".repeat(3999), rest = "😀tail", baseUrl = "http://127.0.0.1";
  await assert.rejects(new LarkApi().sendText({ baseUrl, appId, appSecret, signal: new AbortController().signal },
    { externalChatId: privateChat, text: first + rest, replyToExternalId: "om_existing" }),
  { details: { status: 503, apiCode: 1, deliveredExternalMessageIds: ["first-id"] } });
  assert.deepEqual([grants, sent[0].uuid], [2, sent[1].uuid]);
  assert.deepEqual(sent.map(({ url, text }) => [url.split("/messages")[1], text]),
    [["/om_existing/reply", first], ["/om_existing/reply", first], ["?receive_id_type=chat_id", rest]]);
});

test("Lark reads post images, audio and files after pairing, issues typed media sends and reports im:resource rejection", async t => {
  const f = await fixture(t);
  await f.call("channel.pairing.manage", { action: "addSender", senderId: sender });
  f.expireMedia();
  const incoming = (id: string, messageType: string, content: object, from = sender) => ({
    ...message(id, "", privateChat, from), messageType, content: JSON.stringify(content),
  });
  f.emit(incoming("foreign", "image", { image_key: "not-authorized" }, outsider));
  f.emit(incoming("post", "post", { zh_cn: { title: "Photo", content: [[{ tag: "img", image_key: "img_key" }, { tag: "text", text: "Caption" }]] } }));
  f.emit(incoming("voice", "audio", { file_key: "audio_key", duration: 2500 }));
  f.emit(incoming("file", "file", { file_key: "file_key", file_name: "file.pdf" }));
  await until(() => f.inbound.length === 3);
  assert.deepEqual(f.received, [["img_key", "image"], ["img_key", "image"], ["audio_key", "file"], ["file_key", "file"]]);
  assert.equal(f.grants.length, 2);
  const media = f.inbound.map(row => (row.attachments as ChannelAttachment[])[0]);
  assert.deepEqual(media.map(item => item.dataBase64), Object.values(mediaPayloads).map(data => data.toString("base64")));
  assert.equal(f.inbound[0].text, "Photo\nCaption");
  assert.equal(media[1].durationSec, 2.5);
  const result = await f.call("channel.deliver", { externalChatId: privateChat, replyToExternalId: "om_post", text: "", attachments: [media[0], media[2]] });
  assert.deepEqual(result, { delivered: true, externalMessageIds: ["om_delivered", "om_delivered"] });
  const av = [".mp4", ".opus"].map(extension => ({ ...media[2], filename: "file" + extension }));
  assert.deepEqual(await f.call("channel.deliver", { externalChatId: privateChat, text: "", attachments: av }),
    { delivered: true, externalMessageIds: ["om_delivered", "om_delivered"] });
  assert.deepEqual(f.sentKinds, ["image", "file", "file", "file"]);
  f.rejectMedia();
  const fallback = await f.call<{ warnings: string[] }>("channel.deliver",
    { externalChatId: privateChat, text: "User caption", attachments: [media[2]] });
  assert.match(fallback.warnings[0], /im:resource/);
  assert.equal(f.sent[0], "User caption");
  assert.match(f.sent[1], /file\.pdf/);
});

test("the first group mention resolves the bot and cleans only matching placeholders", async t => {
  const f = await fixture(t, { ready: false });
  await f.call("channel.bindings.upsert", { binding: groupBinding });
  await f.call("channel.pairing.manage", { action: "addSender", senderId: sender });
  f.emit({
    ...mentionGroup("first_group", "hi @_user_10 @_user_2"),
    mentions: [botMention, { key: "@_user_10", openId: outsider, name: "同事@_user_1" }, { key: "@_user_2" }],
  });
  await until(() => f.inbound.length === 1);
  assert.equal(f.botLookups(), 1);
  assert.equal(f.inbound[0].text, "hi @同事@_user_1 @_user_2");
  f.emit(message("unmentioned", "@_user_1 no metadata", group));
  f.emit({ ...message("all_members", "@_all hello", group), mentions: [{ key: "@_all", openId: "all" }] });
  f.emit({ ...message("other_member", "@_user_1 hello", group), mentions: [{ key: "@_user_1", openId: outsider, name: "Other" }] });
  f.emit(mentionGroup("empty_mention", "   "));
  f.emit(mentionGroup("self_message", "loop", group, botId));
  f.emit(mentionGroup("last_group", "请解释 @_user_10"));
  await until(() => f.inbound.some(row => row.externalMessageId === "om_last_group"));
  assert.deepEqual(f.inbound.map(row => row.externalMessageId), ["om_first_group", "om_last_group"]);
  assert.equal(f.inbound[1].text, "请解释 @_user_10");
  assert.deepEqual(f.sent, []);
});

test("group messages stay silent while bot identity lookup is failing and backs off", async t => {
  const f = await fixture(t, { ready: false });
  t.mock.timers.enable({ apis: ["Date"] });
  f.rejectBot();
  await f.call("channel.bindings.upsert", { binding: groupBinding });
  await f.call("channel.pairing.manage", { action: "addSender", senderId: sender });
  f.emit(mentionGroup("no_bot", "ignored"));
  f.emit(mentionGroup("cooldown", "ignored"));
  f.emit(message("private_barrier", "private still works"));
  await until(() => f.inbound.some(row => row.externalMessageId === "om_private_barrier"));
  assert.deepEqual(f.inbound.map(row => row.externalMessageId), ["om_private_barrier"]);
  assert.equal(f.botLookups(), 1);
  assert.deepEqual(f.sent, []);
  f.rejectBot(false);
  t.mock.timers.tick(5000);
  f.emit(mentionGroup("recovered", "accepted"));
  await until(() => f.inbound.some(row => row.externalMessageId === "om_recovered"));
  assert.equal(f.botLookups(), 2);
});

test("group pairing deduplicates attempts, resolves names and preserves private chat pairing", async t => {
  const prefix = "群".repeat(109);
  let rotatePairing: (() => Promise<void>) | undefined;
  const f = await fixture(t, { chatName: async chatId => {
    if (chatId === group) return "  " + prefix + appSecret + "😀 suffix  ";
    await rotatePairing?.();
    return undefined;
  } });
  t.mock.timers.enable({ apis: ["Date"] });
  const wrongCode = (code: string) => code === "000000" ? "000001" : "000000";
  const expired = await f.startPairing();
  for (const id of ["bad_one", "bad_two", "bad_three"]) f.emit(mentionGroup(id, "/pair " + wrongCode(expired.code)));
  await until(async () => (await f.snapshot()).pairing?.code === undefined);
  assert.deepEqual(f.chatLookups, []);
  const { code } = await f.startPairing();
  f.emit(message("naked_pair", "/pair " + code, group));
  const repeated = mentionGroup("retry_wrong", "/pair " + wrongCode(code));
  f.emit(repeated);
  f.emit(repeated);
  f.emit(mentionGroup("other_wrong", "/pair " + wrongCode(code)));
  f.emit(mentionGroup("group_paired", "/pair " + code));
  await until(() => f.sentTo.length === 1);
  let snapshot = await f.snapshot();
  assert.equal(snapshot.pairing?.code, undefined);
  assert.equal(snapshot.pairing?.allowlist[0]?.senderId, sender);
  assert.equal(snapshot.pairing?.allowlist[0]?.privateChatId, undefined);
  assert.deepEqual(snapshot.bindings, [{ ...groupBinding, label: prefix + "<redacted>" }]);
  assert.deepEqual(f.sentTo[0], [replyPath("group_paired"), undefined]);
  assert.equal(f.sent[0], "群聊配对成功，可以 @我 发送消息了。");

  f.emit(message("private_paired", "/pair " + (await f.startPairing()).code));
  await until(() => f.sentTo.length === 2);
  assert.deepEqual(f.sentTo[1], [replyPath("private_paired"), undefined]);
  const fallback = await f.startPairing();
  let replacement: PairingSessionState | undefined;
  let codeAtLookup: string | undefined;
  rotatePairing = async () => {
    codeAtLookup = (await f.snapshot()).pairing?.code;
    t.mock.timers.tick(600_001);
    replacement = await f.startPairing();
  };
  f.emit({
    ...message("fallback_pair", "", otherGroup), messageType: "post",
    content: JSON.stringify({ content: [[{ tag: "at", user_id: botId }, { tag: "text", text: "/pair " + fallback.code }]] }),
  });
  await until(() => f.sentTo.length === 3);
  snapshot = await f.snapshot();
  assert.ok(replacement);
  assert.equal(codeAtLookup, undefined);
  assert.equal(snapshot.pairing?.code, replacement.code);
  assert.equal(snapshot.pairing?.allowlist[0]?.privateChatId, privateChat);
  assert.equal(snapshot.bindings.find(binding => binding.externalChatId === otherGroup)?.label, "飞书群 " + otherGroup.slice(-6));
  assert.deepEqual(f.chatLookups, [group, otherGroup]);
  assert.deepEqual(f.sentTo[2], [replyPath("fallback_pair"), undefined]);
});

test("group name lookup honors revocation and pairing into a bound group needs no lookup", async t => {
  let duringLookup: () => Promise<void>;
  const f = await fixture(t, { chatName: async () => { await duringLookup(); return "Late group name"; } });
  const existingBinding = { ...groupBinding, externalChatId: otherGroup };
  await f.call("channel.bindings.upsert", { binding: existingBinding });
  await f.call("channel.pairing.manage", { action: "addSender", senderId: sender });
  duringLookup = async () => {
    await f.call("channel.pairing.manage", { action: "revoke", senderId: sender });
    const { code } = await f.startPairing();
    f.emit(mentionGroup("bound_group_pair", "/pair " + code, otherGroup, outsider));
  };
  f.emit(mentionGroup("revoked_group_pair", "/pair " + (await f.startPairing()).code));
  await until(() => f.sentTo.some(([path]) => path === replyPath("bound_group_pair")));
  const config = await f.snapshot();
  assert.deepEqual(config.bindings, [existingBinding]);
  assert.deepEqual(config.pairing?.allowlist.map(row => [row.senderId, row.privateChatId]), [[outsider, undefined]]);
  assert.equal(config.pairing?.code, undefined);
  assert.deepEqual(f.chatLookups, [group]);
  assert.deepEqual(f.sentTo, [[replyPath("bound_group_pair"), undefined]]);
});

test("only a plain pairing command consumes the code in a group the sender already paired", async t => {
  const f = await fixture(t);
  await f.call("channel.bindings.upsert", { binding: groupBinding });
  await f.call("channel.pairing.manage", { action: "addSender", senderId: sender });
  const { code } = await f.startPairing();
  const before = await f.snapshot();
  const wrong = code === "000000" ? "000001" : "000000";
  for (const id of ["bound_wrong_one", "bound_wrong_two", "bound_wrong_three"]) {
    f.emit(mentionGroup(id, "/pair " + wrong));
  }
  f.emit({
    ...message("code_block_pair", "", group), text: undefined, messageType: "post",
    content: JSON.stringify({ content: [[{ tag: "at", user_id: botId }, { tag: "code_block", text: "/pair " + code }]] }),
  });
  await until(() => f.inbound.some(row => row.externalMessageId === "om_code_block_pair"));
  assert.equal(f.inbound[0].text, "/pair " + code);
  assert.equal((await f.snapshot()).pairing?.code, code);
  f.emit(mentionGroup("silent_group_pair", "/pair " + code));
  await until(async () => (await f.snapshot()).pairing?.code === undefined);
  const after = await f.snapshot();
  assert.deepEqual(after.bindings, before.bindings);
  assert.deepEqual(after.pairing?.allowlist, before.pairing?.allowlist);
  assert.deepEqual(f.chatLookups, []);
  assert.deepEqual(f.sentTo, []);
});

test("manual group bindings survive reload and group membership policy never opens private ingress", async t => {
  const f = await fixture(t);
  await assert.rejects(f.call("channel.bindings.upsert", { binding: { ...groupBinding, externalChatId: "oc_short" } }), { code: "INVALID_ARGUMENT" });
  await f.call("channel.bindings.upsert", { binding: groupBinding });
  await f.call("channel.bindings.set", { bindings: [{ ...groupBinding, label: "Manual group" }] });
  const configPath = join(f.home, "channels/lark.json");
  const stored = JSON.parse(await readFile(configPath, "utf8"));
  for (const { config } of stored.accounts) {
    delete config.groupSenderPolicy;
    delete config.groupPushMode;
  }
  await writeFile(configPath, JSON.stringify(stored));
  await f.reload();
  const config = await f.snapshot();
  assert.deepEqual(config.bindings, [{ ...groupBinding, label: "Manual group" }]);
  assert.deepEqual(config.fields.filter(({ key }) => key === "groupSenderPolicy" || key === "groupPushMode")
    .map(({ key, kind, value }) => [key, kind, value]),
  [["groupSenderPolicy", "select", "allowlist"], ["groupPushMode", "select", "reply-only"]]);
  await f.call("channel.sendTest", { externalChatId: group });
  assert.deepEqual(f.sentTo[0], [messagesPath + "?receive_id_type=chat_id", group]);
  await f.call("channel.pairing.manage", { action: "addSender", senderId: sender, label: "Allowed" });
  f.emit(mentionGroup("stranger_group", "blocked", group, outsider));
  f.emit(mentionGroup("allowlisted_group", "allowed"));
  await until(() => f.inbound.some(row => row.externalMessageId === "om_allowlisted_group"));
  assert.deepEqual(f.inbound.map(row => [row.externalMessageId, row.senderName]), [["om_allowlisted_group", "Allowed"]]);
  const closes = f.closed.length;
  await f.call("channel.config.save", { fields: { groupSenderPolicy: "any" } });
  f.emit(message("stranger_private", "still blocked", privateChat, outsider));
  f.emit(mentionGroup("public_group", "now allowed", group, outsider));
  await until(() => f.inbound.some(row => row.externalMessageId === "om_public_group"));
  assert.deepEqual(f.inbound.map(row => [row.externalMessageId, row.senderId]), [["om_allowlisted_group", sender], ["om_public_group", outsider]]);
  assert.equal(f.closed.length, closes);
  await f.call("channel.bindings.remove", { externalChatId: group });
  await assert.rejects(f.call("channel.sendTest", { externalChatId: group }), { code: "FAILED_PRECONDITION" });
  await assert.rejects(f.call("channel.deliver", { externalChatId: group, text: "unbound" }), { code: "FAILED_PRECONDITION" });
});

test("group push mode gates sends and revocation preserves the group binding", async t => {
  const f = await fixture(t);
  await f.call("channel.bindings.upsert", { binding: groupBinding });
  await f.call("channel.pairing.manage", { action: "addSender", senderId: sender });
  f.emit(message("private_input", "private"));
  f.emit(message("group_without_mention", "ignored", group));
  f.emit(mentionGroup("group_input", "group"));
  await until(() => f.inbound.some(row => row.externalMessageId === "om_group_input"));
  const requests = f.requests.length;
  for (const replyToExternalId of [undefined, "om_private_input", "om_group_without_mention", "om_unknown"]) {
    await assert.rejects(f.call("channel.deliver", { externalChatId: group, text: "broadcast", replyToExternalId }),
      { code: "FAILED_PRECONDITION", details: { deliveryUncertain: false } });
  }
  assert.equal(f.requests.length, requests);
  await f.call("channel.deliver", { externalChatId: group, text: "reply", replyToExternalId: "om_group_input" });
  assert.deepEqual(f.sentTo[0], [replyPath("group_input"), undefined]);
  await f.call("channel.config.save", { fields: { groupPushMode: "all" } });
  await f.call("channel.deliver", { externalChatId: group, text: "push", replyToExternalId: "om_private_input" });
  assert.deepEqual(f.sentTo[1], [messagesPath + "?receive_id_type=chat_id", group]);
  assert.deepEqual(f.closed, []);
  await f.call("channel.pairing.manage", { action: "revoke", senderId: sender });
  assert.deepEqual((await f.snapshot()).bindings, [groupBinding]);
  await assert.rejects(f.call("channel.deliver", { externalChatId: privateChat, text: "revoked" }), { code: "FAILED_PRECONDITION" });
});

test("W19-F10 re-saving the same credentials preserves group replies, changing the app invalidates them", async t => {
  const f = await fixture(t);
  await f.call("channel.bindings.upsert", { binding: groupBinding });
  await f.call("channel.pairing.manage", { action: "addSender", senderId: sender });
  f.emit(mentionGroup("pending", "task"));
  await until(() => f.inbound.some(row => row.externalMessageId === "om_pending"));
  const reply = () => f.call("channel.deliver", { externalChatId: group, text: "done", replyToExternalId: "om_pending" });
  await f.call("channel.config.save", { secrets: { appSecret } });
  assert.deepEqual(await reply(), { delivered: true, externalMessageIds: ["om_delivered"] });
  assert.deepEqual(f.sentTo, [[replyPath("pending"), undefined]]);
  await f.call("channel.config.save", { fields: { appId: "cli_other_application" } });
  await assert.rejects(reply(), { code: "FAILED_PRECONDITION", details: { deliveryUncertain: false } });
  assert.equal(f.sentTo.length, 1);
});

test("group posts and media use typed downloads, same-chat replies and permission fallback", async t => {
  const f = await fixture(t);
  await f.call("channel.bindings.upsert", { binding: groupBinding });
  await f.call("channel.pairing.manage", { action: "addSender", senderId: sender });
  const mentions = [{ ...botMention, userId: "u_bot" }];
  const content = JSON.stringify({ zh_cn: { title: null, content: [
    [{ tag: "at", user_id: "u_bot" }, { tag: "at", user_id: "other", user_name: "群友" }, { tag: "text", text: " 看 " },
      { tag: "a", text: "说明", href: "https://example.test/doc" }, { tag: "a", text: " https://example.test", href: " https://example.test" }],
    [{ tag: "code_block", language: null, text: "const answer = 42;" }],
    [{ tag: "img", image_key: "img_key" }, { tag: "media", file_key: "file_key", image_key: "thumbnail", file_name: "file.pdf" }],
    [{ tag: "media", image_key: "img_key" }],
  ] } });
  f.emit({ ...message("unauthorized_media", "", group, outsider), messageType: "post", content, mentions });
  f.emit({ ...message("rich_group", "", group), messageType: "post", content, mentions });
  f.emit({
    ...mentionGroup("standalone_media", ""), text: undefined, messageType: "media",
    content: JSON.stringify({ file_key: "file_key", file_name: "file.pdf" }),
  });
  await until(() => f.inbound.some(row => row.externalMessageId === "om_standalone_media"));
  assert.deepEqual(f.inbound.map(row => row.externalMessageId), ["om_rich_group", "om_standalone_media"]);
  assert.deepEqual(f.received, [["img_key", "image"], ["file_key", "file"], ["img_key", "image"], ["file_key", "file"]]);
  assert.equal(f.inbound[0].text, "@群友 看 说明 (https://example.test/doc) https://example.test\nconst answer = 42;");
  const attachments = f.inbound[0].attachments as ChannelAttachment[];
  assert.deepEqual(attachments.map(item => item.dataBase64), ["img_key", "file_key", "img_key"]
    .map(key => mediaPayloads[key as keyof typeof mediaPayloads].toString("base64")));
  await f.call("channel.deliver", { externalChatId: group, text: "", attachments: attachments.slice(0, 2), replyToExternalId: "om_rich_group" });
  assert.deepEqual(f.sentKinds, ["image", "file"]);
  assert.deepEqual(f.sentTo, [[replyPath("rich_group"), undefined], [messagesPath + "?receive_id_type=chat_id", group]]);
  f.rejectMedia();
  const result = await f.call<{ warnings: string[] }>("channel.deliver", {
    externalChatId: group, text: "", attachments: [attachments[1]], replyToExternalId: "om_rich_group",
  });
  assert.match(result.warnings[0], /im:resource/);
  assert.deepEqual(f.sentTo.at(-1), [replyPath("rich_group"), undefined]);
});
