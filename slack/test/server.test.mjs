// npm test: the MCP server against the mock Slack API (test/mock-slack.mjs).
import { spawn } from "node:child_process";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { startMock } from "./mock-slack.mjs";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const BOT_TOKEN = "xoxb-test-dummy-token";
const USER_TOKEN = "xoxp-test-anna-token";
const CONFIG_TOKEN = "xoxe.xoxp-1-dummy";
const HOOK_URL = "https://app.workmux.com/api/hooks/test-token";

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function startPlugin(mockPort, extraEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, PORT: String(port), HOST: "127.0.0.1", SLACK_API_BASE: `http://127.0.0.1:${mockPort}/api/`, ...extraEnv },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let logs = "";
  child.stderr.on("data", (c) => (logs += c));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  return { url: `http://127.0.0.1:${port}/mcp`, child, logs: () => logs };
}

async function connect(url, headers = {}) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}

const json = (r) => JSON.parse(r.content[0].text);

describe("slack plugin", () => {
  let mock;
  let plugin;
  let client;
  before(async () => {
    mock = await startMock(0, "127.0.0.1");
    plugin = await startPlugin(mock.port);
    client = await connect(plugin.url, { "x-workmux-oauth-token": `Bearer ${BOT_TOKEN}` });
  });
  after(async () => {
    await client?.close();
    plugin?.child.kill("SIGTERM");
    mock?.server.close();
  });

  test("lists the tools", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["add_reaction", "auth_status", "events_subscribe", "events_unsubscribe", "list_channels", "list_users", "read_channel", "read_thread", "search", "send_message"]);
  });

  test("unknown session answers 404", async () => {
    const res = await fetch(plugin.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": "nope" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 404);
  });

  test("auth_status uses the header token without returning it", async () => {
    const r = await client.callTool({ name: "auth_status", arguments: {} });
    const s = json(r);
    assert.equal(s.active, "header");
    assert.equal(s.user_id, "U0BOT");
    assert.equal(s.team_id, "T123");
    assert.ok(!r.content[0].text.includes(BOT_TOKEN));
  });

  test("sends a message, replies in its thread and reads the thread", async () => {
    const first = json(await client.callTool({ name: "send_message", arguments: { channel: "C123", text: "hello from QA" } }));
    assert.equal(first.thread_ts, first.ts);
    const reply = json(await client.callTool({ name: "send_message", arguments: { channel: "C123", text: "reply", thread_ts: first.ts } }));
    assert.equal(reply.thread_ts, first.ts);
    const thread = json(await client.callTool({ name: "read_thread", arguments: { channel: "C123", thread_ts: first.ts } }));
    assert.deepEqual(thread.messages.map((m) => m.text), ["hello from QA", "reply"]);
    const history = json(await client.callTool({ name: "read_channel", arguments: { channel: "C123" } }));
    assert.equal(history.messages[0].reply_count, 1);
    assert.equal(mock.calls.find((c) => c.method === "chat.postMessage").contentType, "application/json; charset=utf-8");
    assert.equal(mock.calls.find((c) => c.method === "conversations.history").contentType, "application/x-www-form-urlencoded");
  });

  test("adds a reaction twice without an error", async () => {
    const { ts } = json(await client.callTool({ name: "send_message", arguments: { channel: "C123", text: "react to me" } }));
    for (const name of [":eyes:", "eyes"]) {
      const r = await client.callTool({ name: "add_reaction", arguments: { channel: "C123", timestamp: ts, name } });
      assert.ok(!r.isError, r.content[0].text);
    }
  });

  test("lists channels and users", async () => {
    const { channels } = json(await client.callTool({ name: "list_channels", arguments: {} }));
    assert.equal(channels[0].id, "C123");
    const { users } = json(await client.callTool({ name: "list_users", arguments: {} }));
    assert.ok(users.some((u) => u.id === "U0ANNA"));
  });

  test("Slack errors come back with a hint", async () => {
    const r = await client.callTool({ name: "read_channel", arguments: { channel: "C999" } });
    assert.ok(r.isError);
    assert.match(r.content[0].text, /channel_not_found/);
  });

  test("search without a user token explains search:read", async () => {
    const r = await client.callTool({ name: "search", arguments: { query: "hello" } });
    assert.ok(r.isError);
    assert.match(r.content[0].text, /search:read/);
  });

  test("search with a user token header", async () => {
    const userClient = await connect(plugin.url, { "x-workmux-oauth-token": BOT_TOKEN, "x-workmux-slack-user-token": "xoxp-test-user" });
    const r = json(await userClient.callTool({ name: "search", arguments: { query: "hello" } }));
    assert.equal(r.matches[0].text, "hello from QA");
    await userClient.close();
  });

  test("events_subscribe without a config token returns steps with the url", async () => {
    const r = await client.callTool({ name: "events_subscribe", arguments: { url: HOOK_URL, kinds: ["app_mention", "message"] } });
    assert.ok(!r.isError);
    assert.equal(r.structuredContent.registered, false);
    const steps = r.structuredContent.steps.join("\n");
    for (const s of [HOOK_URL, "app_mention", "message.im", "message.mpim"]) assert.ok(steps.includes(s), s);
    for (const s of ["reaction_added", "message.channels", "on behalf of users"]) assert.ok(!steps.includes(s), s);
    assert.deepEqual(r.structuredContent.state, { user_id: null, bot_user_id: "U0BOT", bot_dm: null });
    assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
  });

  test("events_subscribe refuses a non-https url", async () => {
    const r = await client.callTool({ name: "events_subscribe", arguments: { url: "http://example.com/hook", kinds: ["message"] } });
    assert.ok(r.isError);
  });

  test("events_unsubscribe without a config token is ok with steps", async () => {
    const r = await client.callTool({ name: "events_unsubscribe", arguments: { url: HOOK_URL, subscription: null } });
    assert.ok(!r.isError);
    assert.equal(r.structuredContent.ok, true);
    assert.equal(r.structuredContent.unregistered, false);
    assert.ok(r.structuredContent.steps[0].includes(HOOK_URL));
  });

  test("no token: tools explain how to connect Slack", async () => {
    const bare = await connect(plugin.url);
    const s = json(await bare.callTool({ name: "auth_status", arguments: {} }));
    assert.equal(s.active, "none");
    const r = await bare.callTool({ name: "send_message", arguments: { channel: "C123", text: "x" } });
    assert.ok(r.isError);
    assert.match(r.content[0].text, /SLACK_BOT_TOKEN/);
    await bare.close();
  });

  test("logs never contain the token", () => {
    assert.ok(!plugin.logs().includes(BOT_TOKEN));
  });
});

describe("slack plugin with an app configuration token", () => {
  let mock;
  let plugin;
  let client;
  before(async () => {
    mock = await startMock(0, "127.0.0.1");
    plugin = await startPlugin(mock.port, { SLACK_BOT_TOKEN: BOT_TOKEN, SLACK_APP_CONFIG_TOKEN: CONFIG_TOKEN, SLACK_APP_ID: "A123" });
    client = await connect(plugin.url);
  });
  after(async () => {
    await client?.close();
    plugin?.child.kill("SIGTERM");
    mock?.server.close();
  });

  test("auth_status falls back to SLACK_BOT_TOKEN", async () => {
    const s = json(await client.callTool({ name: "auth_status", arguments: {} }));
    assert.equal(s.active, "env");
    assert.equal(s.available.app_config_token, true);
  });

  test("events_subscribe registers the url in the app manifest", async () => {
    const r = await client.callTool({ name: "events_subscribe", arguments: { url: HOOK_URL, kinds: ["app_mention", "message", "reaction_added"] } });
    assert.equal(r.structuredContent.registered, true, r.content[0].text);
    assert.equal(r.structuredContent.subscription, "A123");
    assert.match(r.structuredContent.note, /reinstall/);
    const es = mock.state.manifest.settings.event_subscriptions;
    assert.equal(es.request_url, HOOK_URL);
    assert.deepEqual(es.bot_events, ["app_mention", "message.im", "message.mpim", "reaction_added"]);
    assert.equal(es.user_events, undefined);
    assert.ok(mock.state.manifest.oauth_config.scopes.bot.includes("app_mentions:read"));
  });

  test("events_unsubscribe of another url leaves the app alone", async () => {
    const r = await client.callTool({ name: "events_unsubscribe", arguments: { url: "https://app.workmux.com/api/hooks/other", subscription: "A123" } });
    assert.equal(r.structuredContent.unregistered, false);
    assert.equal(mock.state.manifest.settings.event_subscriptions.request_url, HOOK_URL);
  });

  test("events_unsubscribe removes the subscription", async () => {
    const r = await client.callTool({ name: "events_unsubscribe", arguments: { url: HOOK_URL, subscription: "A123" } });
    assert.equal(r.structuredContent.unregistered, true, r.content[0].text);
    assert.equal(mock.state.manifest.settings.event_subscriptions, undefined);
  });

  test("a refused config token falls back to steps", async () => {
    const bad = await startPlugin(mock.port, { SLACK_BOT_TOKEN: BOT_TOKEN, SLACK_APP_CONFIG_TOKEN: "bogus-config", SLACK_APP_ID: "A123" });
    const c = await connect(bad.url);
    const r = await c.callTool({ name: "events_subscribe", arguments: { url: HOOK_URL, kinds: ["message"] } });
    assert.equal(r.structuredContent.registered, false);
    assert.match(r.structuredContent.note, /invalid_auth/);
    assert.ok(r.structuredContent.steps.some((s) => s.includes(HOOK_URL)));
    await c.close();
    bad.child.kill("SIGTERM");
  });
});

describe("slack plugin acting as the connected person", () => {
  let mock;
  let plugin;
  let both;
  let botOnly;
  before(async () => {
    mock = await startMock(0, "127.0.0.1");
    plugin = await startPlugin(mock.port);
    both = await connect(plugin.url, { "x-workmux-oauth-token": BOT_TOKEN, "x-workmux-slack-user-token": USER_TOKEN });
    botOnly = await connect(plugin.url, { "x-workmux-oauth-token": BOT_TOKEN });
  });
  after(async () => {
    await both?.close();
    await botOnly?.close();
    plugin?.child.kill("SIGTERM");
    mock?.server.close();
  });

  const posted = (ts) => mock.state.messages.find((m) => m.ts === ts);

  test("send_message posts as the person by default and as the app with as: app", async () => {
    const mine = json(await both.callTool({ name: "send_message", arguments: { channel: "C123", text: "as anna" } }));
    assert.equal(mine.as, "user");
    assert.equal(posted(mine.ts).user, "U0ANNA");
    assert.equal(posted(mine.ts).bot_id, undefined);
    const app = json(await both.callTool({ name: "send_message", arguments: { channel: "C123", text: "as app", as: "app" } }));
    assert.equal(app.as, "app");
    assert.equal(posted(app.ts).user, "U0BOT");
    assert.equal(posted(app.ts).bot_id, "B0BOT");
  });

  test("without a user token the default is the app and as: user explains what to connect", async () => {
    const r = json(await botOnly.callTool({ name: "send_message", arguments: { channel: "C123", text: "default app" } }));
    assert.equal(r.as, "app");
    const refused = await botOnly.callTool({ name: "send_message", arguments: { channel: "C123", text: "x", as: "user" } });
    assert.ok(refused.isError);
    assert.match(refused.content[0].text, /connect Slack in WorkMux.*chat:write.*im:history.*SLACK_USER_TOKEN/);
  });

  test("reads a channel and a DM the app is not in as the person", async () => {
    const { ts } = json(await both.callTool({ name: "send_message", arguments: { channel: "C789", text: "only anna is here" } }));
    const history = json(await both.callTool({ name: "read_channel", arguments: { channel: "C789" } }));
    assert.equal(history.messages[0].text, "only anna is here");
    const thread = json(await both.callTool({ name: "read_thread", arguments: { channel: "C789", thread_ts: ts } }));
    assert.equal(thread.messages[0].ts, ts);
    const dm = await both.callTool({ name: "read_channel", arguments: { channel: "D0BOB" } });
    assert.ok(!dm.isError, dm.content[0].text);
    const app = await both.callTool({ name: "read_channel", arguments: { channel: "C789", as: "app" } });
    assert.ok(app.isError);
    assert.match(app.content[0].text, /not_in_channel.*as: "user"/);
  });

  test("list_channels as the person includes DMs", async () => {
    const { channels } = json(await both.callTool({ name: "list_channels", arguments: {} }));
    assert.ok(channels.some((c) => c.id === "D0BOB" && c.user === "U0BOB"));
    assert.equal(channels.find((c) => c.id === "C789").is_member, true);
    const app = json(await both.callTool({ name: "list_channels", arguments: { as: "app" } }));
    assert.ok(!app.channels.some((c) => c.id === "D0BOB"));
    assert.equal(app.channels.find((c) => c.id === "C789").is_member, false);
  });

  test("add_reaction reacts as the person and as the app", async () => {
    const { ts } = json(await both.callTool({ name: "send_message", arguments: { channel: "C123", text: "react" } }));
    assert.equal(json(await both.callTool({ name: "add_reaction", arguments: { channel: "C123", timestamp: ts, name: "eyes" } })).as, "user");
    assert.equal(json(await both.callTool({ name: "add_reaction", arguments: { channel: "C123", timestamp: ts, name: "eyes", as: "app" } })).as, "app");
    assert.deepEqual(posted(ts).reactions.map((r) => r.users[0]), ["U0ANNA", "U0BOT"]);
  });

  test("auth_status shows both identities and missing user scopes", async () => {
    const r = await both.callTool({ name: "auth_status", arguments: {} });
    const s = json(r);
    assert.equal(s.default_as, "user");
    assert.equal(s.app.user_id, "U0BOT");
    assert.equal(s.app.bot_id, "B0BOT");
    assert.equal(s.user.user_id, "U0ANNA");
    assert.deepEqual(s.user.missing_scopes, []);
    assert.ok(!r.content[0].text.includes(USER_TOKEN));
    const narrow = await connect(plugin.url, { "x-workmux-slack-user-token": "xoxp-noscope-anna-token" });
    const n = json(await narrow.callTool({ name: "auth_status", arguments: {} }));
    assert.equal(n.active, "none");
    assert.equal(n.app, null);
    assert.ok(n.user.missing_scopes.includes("chat:write"));
    assert.ok(!n.user.missing_scopes.includes("search:read"));
    await narrow.close();
  });

  test("a rate limited read says when to try again and offers an own app", async () => {
    const limited = await connect(plugin.url, { "x-workmux-oauth-token": "xoxb-ratelimited-dummy", "x-workmux-slack-user-token": "xoxp-ratelimited-dummy" });
    const reads = [
      ["conversations.history", { name: "read_channel", arguments: { channel: "C123" } }],
      ["conversations.replies", { name: "read_thread", arguments: { channel: "C123", thread_ts: "1700000001.000100", as: "app" } }],
    ];
    for (const [method, call] of reads) {
      const before = Date.now();
      const r = await limited.callTool(call);
      const text = r.content[0].text;
      assert.ok(r.isError);
      assert.ok(text.includes(`Slack ${method} is rate limited; try again in 60 s`), text);
      const at = Date.parse(text.match(/\(at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\)/)[1]);
      assert.ok(at > before + 58_000 && at <= Date.now() + 60_000, text);
      assert.match(text, /at most 15 messages.*own internal Slack app/);
      assert.ok(!text.includes("ratelimited-dummy"));
    }
    await limited.close();
  });

  test("other rate limited methods give the time without the advice about an own app", async () => {
    const limited = await connect(plugin.url, { "x-workmux-oauth-token": "xoxb-ratelimited-dummy" });
    const r = await limited.callTool({ name: "list_users", arguments: {} });
    assert.ok(r.isError);
    assert.match(r.content[0].text, /^Slack users\.list is rate limited; try again in 60 s \(at \S+Z\), not sooner\.$/);
    await limited.close();
  });

  test("a rate limit without Retry-After still gives a time", async () => {
    const limited = await connect(plugin.url, { "x-workmux-oauth-token": "xoxb-ratelimited-noheader-dummy" });
    const r = await limited.callTool({ name: "read_channel", arguments: { channel: "C123" } });
    assert.match(r.content[0].text, /try again in 60 s \(at \d{4}-/);
    await limited.close();
  });

  test("events_subscribe without a config token adds the user events to the steps", async () => {
    const r = await both.callTool({ name: "events_subscribe", arguments: { url: HOOK_URL, kinds: ["app_mention", "message", "user_dm", "user_mention"] } });
    const { registered, steps, state } = r.structuredContent;
    assert.equal(registered, false);
    const userStep = steps.find((s) => s.includes("on behalf of users"));
    for (const e of ["message.im", "message.mpim", "message.channels", "message.groups", "search:read"]) assert.ok(userStep.includes(e), e);
    assert.deepEqual(state, { user_id: "U0ANNA", bot_user_id: "U0BOT", bot_dm: "D0APP" });
  });

  test("events_subscribe without a user token says what to connect", async () => {
    const r = await botOnly.callTool({ name: "events_subscribe", arguments: { url: HOOK_URL, kinds: ["message", "user_dm", "user_mention"] } });
    const { steps, note, state } = r.structuredContent;
    assert.ok(!steps.some((s) => s.includes("on behalf of users")));
    assert.match(note, /Connect Slack in WorkMux \(.*\) and allow the person's scopes chat:write/);
    assert.ok(steps.some((s) => s.startsWith("Connect Slack in WorkMux")));
    assert.equal(state.user_id, null);
  });

  test("logs never contain the tokens", () => {
    for (const t of [BOT_TOKEN, USER_TOKEN]) assert.ok(!plugin.logs().includes(t));
  });
});

describe("slack plugin subscribing user events with an app configuration token", () => {
  let mock;
  let plugin;
  before(async () => {
    mock = await startMock(0, "127.0.0.1");
    plugin = await startPlugin(mock.port, { SLACK_APP_CONFIG_TOKEN: CONFIG_TOKEN, SLACK_APP_ID: "A123" });
  });
  after(async () => {
    plugin?.child.kill("SIGTERM");
    mock?.server.close();
  });

  const subscribe = async (headers) => {
    const c = await connect(plugin.url, headers);
    const r = await c.callTool({ name: "events_subscribe", arguments: { url: HOOK_URL, kinds: ["app_mention", "message", "reaction_added", "user_dm", "user_mention"] } });
    await c.close();
    return r.structuredContent;
  };

  test("without a user token only bot events are registered", async () => {
    const r = await subscribe({ "x-workmux-oauth-token": BOT_TOKEN });
    assert.equal(r.registered, true);
    assert.match(r.steps[0], /^Connect Slack in WorkMux/);
    assert.equal(mock.state.manifest.settings.event_subscriptions.user_events, undefined);
  });

  test("with a user token the user events and scopes are registered", async () => {
    const r = await subscribe({ "x-workmux-oauth-token": BOT_TOKEN, "x-workmux-slack-user-token": USER_TOKEN });
    assert.equal(r.registered, true);
    assert.equal(r.steps, undefined);
    assert.match(r.note, /user events message\.im, message\.mpim, message\.channels, message\.groups/);
    assert.match(r.note, /reinstall/);
    assert.deepEqual(r.state, { user_id: "U0ANNA", bot_user_id: "U0BOT", bot_dm: "D0APP" });
    const { settings, oauth_config } = mock.state.manifest;
    assert.deepEqual(settings.event_subscriptions.user_events, ["message.im", "message.mpim", "message.channels", "message.groups"]);
    assert.deepEqual(settings.event_subscriptions.bot_events, ["app_mention", "message.im", "message.mpim", "reaction_added"]);
    for (const s of ["chat:write", "im:history", "mpim:history", "channels:history", "groups:history", "search:read"]) assert.ok(oauth_config.scopes.user.includes(s), s);
    assert.ok(oauth_config.scopes.bot.includes("im:write"));
  });

  test("a user token with missing scopes still registers and asks to reconnect", async () => {
    const r = await subscribe({ "x-workmux-oauth-token": BOT_TOKEN, "x-workmux-slack-user-token": "xoxp-noscope-anna-token" });
    assert.equal(r.registered, true);
    assert.equal(r.state.user_id, "U0ANNA");
    assert.match(r.steps[0], /^Connect Slack again in WorkMux.*missing scopes chat:write/);
  });

  test("logs never contain the tokens", () => {
    for (const t of [BOT_TOKEN, USER_TOKEN, CONFIG_TOKEN]) assert.ok(!plugin.logs().includes(t));
  });
});
