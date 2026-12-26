// In-memory mock of the Slack Web API methods the plugin calls, for tests and QA without a workspace.
//
//   node test/mock-slack.mjs [port]   -> serves http://0.0.0.0:<port>/api/<method> (default 8090)
//   GET /_state                       -> the stored messages and app manifest
//
// Tokens are not checked beyond their prefix: xoxb-… is the app's bot (U0BOT), xoxp-… the person Anna (U0ANNA)
// with every user scope, xoxp-noscope-… Anna with search:read only, xoxe… an app configuration token; any other
// or no token answers invalid_auth / not_authed. Each identity sees only the conversations it is a member of.
// xoxb-ratelimited-… and xoxp-ratelimited-… get HTTP 429 with Retry-After: 60 from RATE_LIMITED methods,
// xoxb-ratelimited-noheader-… the 429 without Retry-After.

import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const APP_ID = "A123";
const RATE_LIMITED = new Set(["conversations.history", "conversations.replies", "users.list"]);

function freshState() {
  return {
    seq: 0,
    messages: [], // { channel, ts, thread_ts?, user, bot_id?, text, reply_count?, reactions? }
    manifest: {
      display_information: { name: "WorkMux mock" },
      features: { bot_user: { display_name: "workmux-bot" } },
      oauth_config: { scopes: { bot: ["chat:write", "channels:history"], user: ["search:read"] } },
      settings: {},
    },
  };
}

// members: which identities (bot, user) are in the conversation.
const CHANNELS = [
  { id: "C123", name: "general", is_private: false, num_members: 3, members: ["bot", "user"] },
  { id: "G456", name: "secret", is_private: true, num_members: 2, members: [] },
  { id: "C789", name: "team-anna", is_private: false, num_members: 2, members: ["user"] },
  { id: "D0BOB", is_im: true, user: "U0BOB", members: ["user"] },
  { id: "D0APP", is_im: true, members: ["bot", "user"] },
];
const BOT_DM = "D0APP";
const USERS = [
  { id: "U0BOT", name: "workmux-bot", real_name: "WorkMux", is_bot: true, deleted: false },
  { id: "U0ANNA", name: "anna", real_name: "Anna Example", is_bot: false, deleted: false },
  { id: "U0BOB", name: "bob", real_name: "Bob Example", is_bot: false, deleted: false },
];
const IDENTITY = {
  bot: { user: "workmux-bot", user_id: "U0BOT", bot_id: "B0BOT" },
  user: { user: "anna", user_id: "U0ANNA" },
};
const BOT_SCOPES = ["chat:write", "channels:read", "channels:history", "groups:read", "groups:history", "im:read", "im:history", "im:write", "mpim:history", "users:read"];
const USER_SCOPES = ["chat:write", "channels:read", "channels:history", "groups:read", "groups:history", "im:read", "im:history", "mpim:read", "mpim:history", "reactions:write", "users:read", "search:read"];

// Granted scopes for the x-oauth-scopes header, as Slack sends it.
function scopesOf(token) {
  if (token.startsWith("xoxb-")) return BOT_SCOPES;
  if (token.startsWith("xoxp-noscope-")) return ["search:read"];
  if (token.startsWith("xoxp-")) return USER_SCOPES;
  return null;
}

function kindOf(token) {
  if (!token) return null;
  if (token.startsWith("xoxb-")) return "bot";
  if (token.startsWith("xoxp-")) return "user";
  if (token.startsWith("xoxe")) return "config";
  return "invalid";
}

function handle(state, method, p, kind, scopes) {
  const fail = (error, extra) => ({ ok: false, error, ...extra });
  if (!kind) return fail("not_authed");
  if (kind === "invalid") return fail("invalid_auth");
  if (method.startsWith("apps.manifest.") !== (kind === "config")) return fail("not_allowed_token_type");
  if (scopes && !scopes.includes("chat:write") && !["auth.test", "search.messages"].includes(method)) return fail("missing_scope", { needed: "chat:write", provided: scopes.join(",") });
  const find = (channel, ts) => state.messages.find((m) => m.channel === channel && m.ts === ts);
  const me = IDENTITY[kind];
  // Like Slack: a public channel the identity is not in answers not_in_channel, anything else it cannot see is unknown.
  const access = (channel) => {
    const c = CHANNELS.find((x) => x.id === channel);
    if (c?.members.includes(kind)) return null;
    return c && !c.is_private && !c.is_im ? "not_in_channel" : "channel_not_found";
  };

  switch (method) {
    case "auth.test":
      return { ok: true, url: "https://mock.slack.com/", team: "Mock Team", team_id: "T123", ...me };
    case "chat.postMessage": {
      if (access(p.channel)) return fail(access(p.channel));
      if (!p.text) return fail("no_text");
      if (p.thread_ts && !find(p.channel, p.thread_ts)) return fail("thread_not_found");
      const ts = `${1_700_000_000 + ++state.seq}.000100`;
      const m = { channel: p.channel, type: "message", ts, user: me.user_id, text: p.text };
      if (me.bot_id) m.bot_id = me.bot_id;
      if (p.thread_ts) {
        m.thread_ts = p.thread_ts;
        const parent = find(p.channel, p.thread_ts);
        parent.thread_ts = parent.ts;
        parent.reply_count = (parent.reply_count || 0) + 1;
      }
      state.messages.push(m);
      return { ok: true, channel: p.channel, ts, message: m };
    }
    case "conversations.history": {
      if (access(p.channel)) return fail(access(p.channel));
      const top = state.messages.filter((m) => m.channel === p.channel && (!m.thread_ts || m.thread_ts === m.ts));
      return { ok: true, messages: top.reverse().slice(0, Number(p.limit) || 100), has_more: false };
    }
    case "conversations.replies": {
      if (access(p.channel)) return fail(access(p.channel));
      if (!find(p.channel, p.ts)) return fail("thread_not_found");
      const thread = state.messages.filter((m) => m.channel === p.channel && (m.ts === p.ts || m.thread_ts === p.ts));
      return { ok: true, messages: thread, has_more: false };
    }
    case "conversations.list": {
      const types = (p.types || "public_channel").split(",");
      const typeOf = (c) => (c.is_im ? "im" : c.is_private ? "private_channel" : "public_channel");
      const channels = CHANNELS.filter((c) => types.includes(typeOf(c)) && (!c.is_im || c.members.includes(kind))).map(({ members, ...c }) => ({ ...c, is_member: members.includes(kind) }));
      return { ok: true, channels, response_metadata: { next_cursor: "" } };
    }
    case "conversations.open":
      if (kind !== "bot" || p.users !== "U0ANNA") return fail("user_not_found");
      return { ok: true, channel: { id: BOT_DM } };
    case "users.list":
      return { ok: true, members: USERS, response_metadata: { next_cursor: "" } };
    case "reactions.add": {
      const m = find(p.channel, p.timestamp);
      if (!m) return fail("message_not_found");
      m.reactions ??= [];
      if (m.reactions.some((r) => r.name === p.name && r.users.includes(me.user_id))) return fail("already_reacted");
      m.reactions.push({ name: p.name, count: 1, users: [me.user_id] });
      return { ok: true };
    }
    case "search.messages": {
      if (kind !== "user") return fail("not_allowed_token_type");
      const matches = state.messages
        .filter((m) => m.text.includes(p.query))
        .map((m) => ({ channel: { id: m.channel, name: CHANNELS.find((c) => c.id === m.channel)?.name }, ts: m.ts, user: m.user, text: m.text, permalink: `https://mock.slack.com/archives/${m.channel}/p${m.ts.replace(".", "")}` }));
      return { ok: true, messages: { total: matches.length, matches, paging: { page: 1, pages: 1 } } };
    }
    case "apps.manifest.export":
      if (p.app_id !== APP_ID) return fail("app_not_found");
      return { ok: true, manifest: structuredClone(state.manifest) };
    case "apps.manifest.update": {
      if (p.app_id !== APP_ID) return fail("app_not_found");
      let manifest;
      try {
        manifest = JSON.parse(p.manifest);
      } catch {
        return fail("invalid_manifest");
      }
      const granted = (m) => JSON.stringify(["bot", "user"].map((k) => [...(m.oauth_config?.scopes?.[k] || [])].sort()));
      const permissions_updated = granted(manifest) !== granted(state.manifest);
      state.manifest = manifest;
      return { ok: true, app_id: APP_ID, permissions_updated };
    }
    default:
      return fail("unknown_method");
  }
}

async function readParams(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");
  if ((req.headers["content-type"] || "").startsWith("application/json")) return raw ? JSON.parse(raw) : {};
  return Object.fromEntries(new URLSearchParams(raw));
}

export function startMock(port = 0, host = "0.0.0.0") {
  const state = freshState();
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const send = (obj, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === "/_state") return send({ messages: state.messages, manifest: state.manifest, calls });
    if (!url.pathname.startsWith("/api/")) {
      res.writeHead(404).end();
      return;
    }
    const method = url.pathname.slice("/api/".length);
    const params = await readParams(req);
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const scopes = scopesOf(token);
    calls.push({ method, contentType: req.headers["content-type"], kind: kindOf(token) });
    if (scopes) res.setHeader("x-oauth-scopes", scopes.join(","));
    if (/^xox[bp]-ratelimited-/.test(token) && RATE_LIMITED.has(method)) {
      if (!token.includes("-noheader-")) res.setHeader("retry-after", "60");
      return send({ ok: false, error: "ratelimited" }, 429);
    }
    send(handle(state, method, params, kindOf(token), scopes));
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve({ server, state, calls, port: server.address().port })));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { port } = await startMock(Number(process.argv[2] || 8090));
  console.log(`mock Slack API on http://0.0.0.0:${port}/api/ (state: /_state)`);
}
