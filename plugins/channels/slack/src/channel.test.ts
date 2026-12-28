import { strict as assert } from "node:assert";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { frame, mockChannel, until } from "@hikoo-ext/channel-shared/testing";
import { alreadyExists, notFound } from "@hikoo-core/ai-law-contracts";
import { createSlackPlugin } from "./index.js";

const appToken = "xapp-fixture-slack-app-secret", botToken = "xoxb-fixture-slack-bot-secret";
const bot = "UBOT", dm = "DDIRECT", channel = "CCHANNEL", root = "1700000000.000100";

test("Slack reports an unavailable bridge or binding in the source conversation and deduplicates accepted messages", async t => {
  let bridgeReady = false;
  const acks: string[] = [];
  const f: Awaited<ReturnType<typeof mockChannel>> = await mockChannel(t, {
    http: ({ url }) => {
      if (url.pathname === "/api/auth.test") return { body: { ok: true, user_id: bot, team_id: "TOWNER" } };
      if (url.pathname === "/api/apps.connections.open") return { body: { ok: true, url: f.gatewayUrl + "?ticket=fixture" } };
      return { body: { ok: true, channel: dm, ts: root } };
    },
    connect: socket => {
      frame(socket, { type: "hello" });
      socket.on("message", data => { acks.push(JSON.parse(data.toString()).envelope_id); });
    },
  });
  const plugin = createSlackPlugin({ apiBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl });
  await f.activate({
    ...plugin,
    activate(context) {
      const host = context.host;
      return plugin.activate({
        ...context,
        host: {
          ...host,
          listCapabilityProviders: name => name === "channel.bridge" && !bridgeReady ? [] : host.listCapabilityProviders(name),
          async callCapability<T>(name: string, method: string, params?: Record<string, unknown>, options?: { pluginId?: string }) {
            if (name === "channel.bridge") {
              if (String(params?.externalMessageId).includes("000300")) throw alreadyExists("Accepted");
              throw notFound("Fixture target unavailable");
            }
            return host.callCapability<T>(name, method, params, options);
          },
        },
      });
    },
  }, { appToken, botToken });
  await f.call("channel.auth.action", { action: "test" });
  await f.bind(dm);
  const event = (envelope_id: string, ts: string) => frame(f.current(), {
    type: "events_api", envelope_id, payload: { type: "event_callback", team_id: "TOWNER",
      event: { type: "message", user: "UHUMAN", channel: dm, ts, text: "hello" } },
  });
  const posts = () => f.requests.filter(row => row.url.pathname.endsWith("chat.postMessage")).map(row => row.json);
  event("no-bridge", root);
  await until(() => posts().length === 1);
  assert.match(String(posts()[0].text), /主应用.*未就绪/);
  bridgeReady = true;
  event("no-target", "1700000000.000200");
  event("duplicate", "1700000000.000300");
  event("next", "1700000000.000400");
  await until(() => posts().some(row => row.thread_ts === "1700000000.000400"));
  assert.deepEqual(posts().map(row => [row.channel, row.thread_ts]), [
    [dm, root], [dm, "1700000000.000200"], [dm, "1700000000.000400"],
  ]);
  assert.match(String(posts()[1].text), /绑定的目标不可用/);
  assert.deepEqual(acks, ["no-bridge", "no-target", "duplicate", "next"]);
});

test("Slack Socket Mode acks envelopes, renews tickets and posts split replies to the original Thread", async t => {
  const acks: string[] = [];
  let pings = 0, tickets = 0, sends = 0, limitedAt = 0, missingScope = false;
  const media = [Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('OggS audio'), Buffer.from('%PDF- file')];
  const f: Awaited<ReturnType<typeof mockChannel>> = await mockChannel(t, {
    http: request => {
      if (request.url.pathname === "/api/apps.connections.open") {
        assert.equal(request.headers.authorization, "Bearer " + appToken);
        return { body: { ok: true, url: f.gatewayUrl + "?ticket=slack-ws-ticket-" + ++tickets } };
      }
      const path = request.url.pathname;
      if (path.startsWith("/upload/")) {
        assert.equal(request.headers.authorization, undefined);
        assert.ok(media[Number(path.slice(8))].equals(request.body));
        return { body: Buffer.from("OK") };
      }
      assert.equal(request.headers.authorization, "Bearer " + botToken);
      if (path.startsWith("/media/")) return { body: media[Number(path.slice(7))] };
      if (path === "/api/files.getUploadURLExternal") {
        if (missingScope) return { body: { ok: false, error: "missing_scope" } };
        assert.match(String(request.headers["content-type"]), /^application\/x-www-form-urlencoded/);
        const params = new URLSearchParams(request.body.toString());
        const index = ["photo.png", "voice.ogg", "spec.pdf"].indexOf(params.get("filename")!);
        assert.equal(params.get("length"), String(media[index].length));
        return { body: { ok: true, upload_url: f.apiBaseUrl + "/upload/" + index, file_id: "NEW" + index } };
      }
      if (path === "/api/files.completeUploadExternal") {
        assert.equal(request.json.thread_ts, root);
        assert.equal(request.json.channel_id, channel);
        assert.equal(request.json.initial_comment, "Media caption");
        return { body: { ok: true, files: request.json.files } };
      }
      if (request.url.pathname === "/api/auth.test") return { body: { ok: true, user_id: bot, team_id: "TOWNER" } };
      if (request.url.pathname === "/api/files.info") {
        assert.equal(request.method, "GET");
        assert.equal(request.url.searchParams.get("file"), "FFILE");
        return { body: { ok: true, file: { name: "spec.pdf", url_private_download: f.apiBaseUrl + "/media/2" } } };
      }
      if (request.url.pathname === "/api/conversations.open") {
        if (request.json.users === "WUNKNOWN") return { body: { ok: true, channel: { id: channel } } };
        assert.equal(request.json.users, "UHUMAN");
        return { body: { ok: true, channel: { id: dm } } };
      }
      if (request.url.pathname === "/api/chat.postMessage") {
        if (request.json.text === "revoke during backoff") return { status: 429, headers: { "Retry-After": "0.1" } };
        if (++sends === 1) { limitedAt = performance.now(); return { status: 429, headers: { "Retry-After": "0.02" } }; }
        if (sends === 2) assert.ok(performance.now() - limitedAt >= 18);
        return { body: { ok: true, channel: request.json.channel, ts: "1700000001.00000" + sends } };
      }
      return { status: 500 };
    },
    connect: socket => {
      frame(socket, { type: "hello", num_connections: 1 });
      socket.on("ping", () => { pings++; });
      socket.on("message", data => { acks.push(JSON.parse(data.toString()).envelope_id); });
    },
  });
  await f.activate(createSlackPlugin({ apiBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl, heartbeatMs: 20, reconnectMs: 100 }), { appToken, botToken });
  await f.call("channel.auth.action", { action: "test" });
  await f.bind("UHUMAN");
  assert.deepEqual((await f.config()).bindings.map(row => row.externalChatId), [dm]);
  await assert.rejects(f.call("channel.bindings.set", { bindings: [{ externalChatId: "WUNKNOWN", target: { kind: "secretary" } }] }), /配对/);
  assert.deepEqual((await f.config()).bindings.map(row => row.externalChatId), [dm]);
  await f.bind(channel);
  await f.call("channel.pairing.manage", { action: "addSender", senderId: "UHUMAN", privateChatId: dm });
  const event = (envelope_id: string, content: object, team_id = "TOWNER") => frame(f.current(), {
    type: "events_api", envelope_id, payload: { type: "event_callback", team_id, event: { user: "UHUMAN", ...content } },
  });
  event("direct", { type: "message", channel: dm, ts: root, text: "hello" });
  event("thread", { type: "app_mention", channel, thread_ts: root, ts: "1700000000.000200", text: "<@UBOT> thread", files: [{ name: 'photo.png', url_private_download: f.apiBaseUrl + '/media/0' },
    { name: 'voice.ogg', url_private_download: f.apiBaseUrl + '/media/1' }, { id: 'FFILE' }] });
  event("bot", { type: "message", channel: dm, user: bot, ts: "1700000000.000300", text: "ignore" });
  event("ordinary", { type: "message", channel, ts: "1700000000.000400", text: "ignore" });
  event("foreign", { type: "app_mention", channel, ts: "1700000000.000500", text: "ignore" }, "TOTHER");
  await until(() => f.inbound.length === 2 && acks.length === 5 && pings > 0);
  assert.deepEqual(acks, ["direct", "thread", "bot", "ordinary", "foreign"]);
  assert.equal(f.inbound[0].text, "hello");
  assert.equal(f.inbound[1].text, "thread");
  assert.deepEqual(f.inbound[1].attachments?.map(file => file.dataBase64), media.map(bytes => bytes.toString("base64")));
  const replyToExternalId = f.inbound[1].externalMessageId;

  frame(f.current(), { type: "disconnect", reason: "refresh_requested" });
  await until(() => f.upgrades.length === 2);
  await f.call("channel.auth.action", { action: "test" });
  assert.deepEqual(f.upgrades.map(url => url.searchParams.get("ticket")), ["slack-ws-ticket-1", "slack-ws-ticket-2"]);
  const text = "x".repeat(3999) + "😀 thread reply";
  const delivered = await f.call("channel.deliver", { externalChatId: channel, replyToExternalId, text });
  assert.deepEqual(delivered, {
    delivered: true, externalMessageIds: [channel + ":" + root + ":1700000001.000002", channel + ":" + root + ":1700000001.000003"],
  });
  const posts = f.requests.filter(row => row.url.pathname.endsWith("chat.postMessage")).map(row => row.json);
  assert.equal(posts.slice(1).map(row => row.text).join(""), text);
  assert.ok(posts.every(row => row.thread_ts === root && row.unfurl_links === false));
  await assert.rejects(f.call("channel.deliver", { externalChatId: dm, replyToExternalId, text: "wrong chat" }), { code: "INVALID_ARGUMENT" });
  await f.call("channel.sendTest", { externalChatId: "UHUMAN", text: "open a DM" });
  assert.equal(f.requests.at(-1)?.json.channel, dm);
  await f.call("channel.deliver", { externalChatId: f.inbound[0].externalChatId, text: "DM reply" });
  assert.equal(f.requests.at(-1)?.json.channel, dm);
  await f.bind(dm);
  const attachments = f.inbound[1].attachments;
  assert.deepEqual(await f.call("channel.deliver", { externalChatId: channel, replyToExternalId, text: "Media caption", attachments }),
    { delivered: true, externalMessageIds: ["NEW0", "NEW1", "NEW2"] });
  missingScope = true;
  const fallback = await f.call<{ warnings: string[] }>("channel.deliver", {
    externalChatId: channel, replyToExternalId, text: "", attachments: attachments?.slice(0, 1),
  });
  assert.match(fallback.warnings[0], /files:write/);
  assert.match(String(f.requests.at(-1)?.json.text), /photo\.png.*files:write/);
  const revoked = () => f.requests.filter(row => row.json.text === "revoke during backoff").length;
  const rejected = assert.rejects(f.call("channel.deliver", { externalChatId: channel, text: "revoke during backoff" }),
    { code: "FAILED_PRECONDITION" });
  await until(revoked);
  await f.call("channel.bindings.remove", { externalChatId: channel });
  await rejected;
  assert.equal(revoked(), 1);
  await f.call("channel.accounts.create", { accountId: "isolated" });
  const credentialFields = (await f.config("isolated")).fields.filter(field => field.kind === "secret");
  assert.deepEqual(Object.fromEntries(credentialFields.map(({ key, configured }) => [key, configured])), { appToken: false, botToken: false });
  await f.privateState([botToken, appToken, "slack-ws-ticket-1", "slack-ws-ticket-2"]);
  frame(f.current(), { type: "disconnect", reason: "refresh_requested" });
  await until(async () => (await f.config()).state === "reconnecting");
  await f.call("channel.config.save", { enabled: false });
  assert.equal((await f.config()).state, "stopped");
  await f.free();
  assert.equal(tickets, 2);
});

test("Slack rejects a Socket Mode endpoint outside the allowlist and holds app credentials in Vault", async t => {
  const f = await mockChannel(t, {
    http: request => request.url.pathname === "/api/auth.test"
      ? { body: { ok: true, user_id: bot, team_id: "TOWNER" } }
      : { body: { ok: true, url: "wss://wss-primary.slack.com.invalid/?ticket=" + appToken } },
  });
  await f.activate(createSlackPlugin({ apiBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl }), { appToken, botToken });
  await until(async () => (await f.config()).state === "error");
  let failure: unknown;
  await assert.rejects(f.call("channel.auth.action", { action: "test" }), error => {
    failure = error;
    return (error as { code: string }).code === "FAILED_PRECONDITION";
  });
  assert.equal(f.upgrades.length, 0);
  await f.privateState([appToken, botToken], failure);
  await f.free();
});

test("Slack defaults existing accounts to paired group senders and supports opting in to any sender", async t => {
  const f: Awaited<ReturnType<typeof mockChannel>> = await mockChannel(t, {
    http: ({ url }) => {
      if (url.pathname === "/api/auth.test") return { body: { ok: true, user_id: bot, team_id: "TOWNER" } };
      if (url.pathname === "/api/apps.connections.open") return { body: { ok: true, url: f.gatewayUrl + "?ticket=fixture" } };
      return { status: 404 };
    },
    connect: socket => frame(socket, { type: "hello" }),
  });
  const accountId = "legacy";
  const plugin = createSlackPlugin({ apiBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl });
  await f.activate({
    ...plugin,
    async activate(context) {
      assert.ok(context.homeDir);
      const channels = join(context.homeDir, "channels");
      await mkdir(channels, { recursive: true });
      await writeFile(join(channels, "slack.json"), JSON.stringify({
        specVersion: "1", accounts: [{ accountId, secretaryId: "legacy-secretary", config: {
          specVersion: "1", enabled: false, allowedSenders: [],
          bindings: [channel, dm].map(externalChatId => ({ externalChatId, target: { kind: "secretary" } })),
        } }],
      }));
      return plugin.activate(context);
    },
  }, {}, false);
  const policyField = async () => (await f.config(accountId)).fields.find(field => field.key === "groupSenderPolicy");
  assert.equal((await policyField())?.value, "allowlist");
  await f.call("channel.config.save", { accountId, enabled: true, secrets: { appToken, botToken } });
  await f.call("channel.auth.action", { accountId, action: "test" });
  await f.call("channel.pairing.manage", { accountId, action: "addSender", senderId: "UPAIRED" });

  const event = (id: number, user: string, text: string, fields: object = {}) => frame(f.current(), {
    type: "events_api", envelope_id: "policy-" + id, payload: { type: "event_callback", team_id: "TOWNER",
      event: { type: "app_mention", channel, ts: "1700000000.00000" + id, user, text, ...fields } },
  });
  event(1, "UOUTSIDE", "<@UBOT> blocked", { files: [{ name: "blocked.png", url_private_download: f.apiBaseUrl + "/blocked-media" }] });
  event(2, "UPAIRED", "<@UBOT> paired group");
  await until(() => f.inbound.some(row => row.text === "paired group"));
  assert.deepEqual(f.inbound.map(({ senderId, text }) => [senderId, text]), [["UPAIRED", "paired group"]]);
  assert.ok(!f.requests.some(({ url }) => url.pathname === "/blocked-media"));

  event(3, "UOUTSIDE", "bound DM", { type: "message", channel: dm });
  await until(() => f.inbound.some(row => row.externalChatId === dm && row.text === "bound DM"));
  await assert.rejects(f.call("channel.config.save", { accountId, fields: { unknownField: true } }), { code: "INVALID_ARGUMENT" });
  await f.call("channel.config.save", { accountId, fields: { groupSenderPolicy: "any" } });
  const field = await policyField();
  assert.deepEqual([field?.kind, field?.value], ["select", "any"]);
  event(4, "UOUTSIDE", "<@UBOT> open group");
  await until(() => f.inbound.some(row => row.text === "open group"));
  assert.deepEqual(f.inbound.map(({ senderId, text }) => [senderId, text]), [
    ["UPAIRED", "paired group"], ["UOUTSIDE", "bound DM"], ["UOUTSIDE", "open group"],
  ]);
  assert.equal(f.upgrades.length, 1);
});

test("Slack preserves arrival order during a slow download without blocking a different chat", async t => {
  let releaseDownload!: () => void;
  const pendingDownload = new Promise<void>(resolve => { releaseDownload = resolve; });
  t.after(releaseDownload);
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const f: Awaited<ReturnType<typeof mockChannel>> = await mockChannel(t, {
    http: async request => {
      if (request.url.pathname === "/api/auth.test") return { body: { ok: true, user_id: bot, team_id: "TOWNER" } };
      if (request.url.pathname === "/api/apps.connections.open") return { body: { ok: true, url: f.gatewayUrl + "?ticket=fixture" } };
      await pendingDownload;
      return { body: png };
    },
    connect: socket => frame(socket, { type: "hello" }),
  });
  await f.activate(createSlackPlugin({ apiBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl }), { appToken, botToken });
  await f.call("channel.auth.action", { action: "test" });
  await f.bind(dm);
  const secondChat = "DOTHER";
  await f.bind(secondChat);
  const event = (id: number, channel: string, data: object) => frame(f.current(), {
    type: "events_api", envelope_id: "env-" + id, payload: { type: "event_callback", team_id: "TOWNER",
      event: { type: "message", channel, ts: "1700000000.00000" + id, user: "UHUMAN", ...data } },
  });
  event(1, dm, { files: [{ name: "slow.png", url_private_download: f.apiBaseUrl + "/slow" }] });
  await until(() => f.requests.some(request => request.url.pathname === "/slow"));
  event(2, dm, { text: "later text" });
  event(3, secondChat, { text: "other chat" });
  await until(() => f.inbound.some(row => row.externalChatId === secondChat));
  assert.equal(f.inbound.some(row => row.externalChatId === dm), false);
  releaseDownload();
  await until(() => f.inbound.filter(row => row.externalChatId === dm).length === 2);
  const [image, text] = f.inbound.filter(row => row.externalChatId === dm);
  assert.equal(image.attachments?.[0].dataBase64, png.toString("base64"));
  assert.equal(text.text, "later text");
});
