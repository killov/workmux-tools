// WorkMux plugin: Slack Web API behind a streamable HTTP MCP endpoint.
//
// A thin server over the Web API instead of a proxy to Slack's own MCP server: that one only takes
// user tokens of approved clients, so it can neither act as the app's bot nor register Event
// Subscriptions (see README.md).
//
// Tokens, first match wins, decided per call:
//   bot:    HTTP header x-workmux-oauth-token (identity "app" of the Slack access) -> env SLACK_BOT_TOKEN
//   user:   HTTP header x-workmux-slack-user-token (identity "user", the connected person) -> env SLACK_USER_TOKEN
//   config: env SLACK_APP_CONFIG_TOKEN + SLACK_APP_ID (events_subscribe / events_unsubscribe only)
// Tools that take "as" act as the person (user token) by default when one is connected, else as the app (bot token).
// Tokens are never logged or returned; outputs are scrubbed of them.

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

// ---------------------------------------------------------------------------------------------
// Configuration

const env = process.env;
const API_BASE = env.SLACK_API_BASE || "https://slack.com/api/";
const HOST = env.HOST || "0.0.0.0";
const PORT = Number(env.PORT || 8080);
const MCP_PATH = env.MCP_PATH || "/mcp";
const VERSION = "0.1.0";
const API_TIMEOUT_MS = 30_000;
const MAX_RETRY_AFTER_S = 20;
const DEFAULT_RETRY_AFTER_S = 60; // a 429 without a usable Retry-After; Slack counts its limits per minute
const SESSION_IDLE_MS = Number(env.SESSION_IDLE_MINUTES || 60) * 60_000;
const MAX_SESSIONS = Number(env.MAX_SESSIONS || 16);
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const BOT_HEADER = "x-workmux-oauth-token";
const USER_HEADER = "x-workmux-slack-user-token";

const log = (...args) => console.error(new Date().toISOString(), ...args);

// ---------------------------------------------------------------------------------------------
// Credentials

function headerToken(extra, name) {
  let v = extra?.requestInfo?.headers?.[name];
  if (Array.isArray(v)) v = v[0];
  if (typeof v !== "string") return null;
  v = v.trim().replace(/^Bearer\s+/i, "");
  return v || null;
}

function botAuth(extra) {
  const h = headerToken(extra, BOT_HEADER);
  if (h) return { source: "header", token: h };
  if (env.SLACK_BOT_TOKEN) return { source: "env", token: env.SLACK_BOT_TOKEN };
  return null;
}

function userAuth(extra) {
  const h = headerToken(extra, USER_HEADER);
  if (h) return { source: "header", token: h };
  if (env.SLACK_USER_TOKEN) return { source: "env", token: env.SLACK_USER_TOKEN };
  return null;
}

// A bot token passed as the user token cannot act as a person.
function personAuth(extra) {
  const auth = userAuth(extra);
  return auth && !auth.token.startsWith("xoxb-") ? auth : null;
}

const configAuth = () => (env.SLACK_APP_CONFIG_TOKEN && env.SLACK_APP_ID ? { token: env.SLACK_APP_CONFIG_TOKEN, appId: env.SLACK_APP_ID } : null);

// User token scopes for acting as the person and for the user_dm / user_mention events.
const USER_SCOPES = [
  "chat:write",
  "channels:read",
  "channels:history",
  "groups:read",
  "groups:history",
  "im:read",
  "im:history",
  "mpim:read",
  "mpim:history",
  "reactions:write",
  "users:read",
  "search:read",
];

const SETTINGS = "Project settings → Plugins → Slack";

const SOURCE_TEXT = {
  header: `the app's token from the Slack access WorkMux sent with this request (${BOT_HEADER} header)`,
  env: "the bot token in SLACK_BOT_TOKEN",
};

const NO_AUTH_TEXT = [
  "Slack is not connected to this plugin, so it cannot call Slack.",
  `Ask the project owner to set up the Slack access in WorkMux (${SETTINGS}):`,
  "- connect Slack (preferred): one consent connects both the app and the person,",
  "- or, under Advanced, enter tokens of an own Slack app (Slack app → OAuth & Permissions): the bot token SLACK_BOT_TOKEN (xoxb-…) and, for acting as a person and search, the user token SLACK_USER_TOKEN (xoxp-…).",
].join("\n");

const NO_USER_TEXT = `Acting as the person (as: "user") needs a connected person: connect Slack in WorkMux (${SETTINGS}) and allow the person's scopes ${USER_SCOPES.join(", ")}, or enter their user token SLACK_USER_TOKEN (xoxp-…) under Advanced there. Use as: "app" to act as the app's bot.`;

const NO_SEARCH_TEXT = `search needs a connected person with the search:read scope (Slack does not let bot tokens search). Connect Slack in WorkMux (${SETTINGS}) or enter the user token SLACK_USER_TOKEN (xoxp-…) under Advanced there.`;

// Slack tokens: xoxb/xoxp/xoxa/xoxe…, refresh tokens xoxe-…, config tokens xoxe.xoxp-…, app tokens xapp-….
const SECRET_RE = /\b(?:xox[a-z]?|xapp)[.-][A-Za-z0-9.-]{6,}/g;
const scrub = (text) => text.replace(SECRET_RE, "[redacted]");

const ERROR_HINTS = {
  not_in_channel: 'The app is not a member of the channel: invite it in Slack with /invite @app, or use as: "user" when the person is in the channel.',
  channel_not_found: "Unknown channel id, or a private channel the app is not in; list_channels shows the ids it can see.",
  thread_not_found: "No thread with this thread_ts in the channel; use the ts of the thread's first message.",
  message_not_found: "No message with this timestamp in the channel.",
  missing_scope: `Connect Slack again in WorkMux (${SETTINGS}) and allow the scope; with an own Slack app add it to the app first (OAuth & Permissions) and reinstall it.`,
  invalid_auth: `The token is not valid; connect Slack again in WorkMux (${SETTINGS}) or replace the token there.`,
  not_authed: "No token reached Slack.",
  token_revoked: `The token was revoked; connect Slack again in WorkMux (${SETTINGS}) or replace the token there.`,
  token_expired: "The token expired (app configuration tokens last 12 hours).",
  account_inactive: "The app was uninstalled or the user deactivated; reinstall the app.",
  not_allowed_token_type: "This method does not take this kind of token.",
  invalid_name: "Unknown emoji name; pass it without colons, e.g. thumbsup.",
};

class ToolError extends Error {}

class SlackError extends ToolError {
  constructor(method, data) {
    const hint = ERROR_HINTS[data.error];
    const scopes = data.needed ? ` (needs scope ${data.needed}; the token has ${data.provided || "none"})` : "";
    super(`Slack ${method} failed: ${data.error}${scopes}${hint ? `. ${hint}` : ""}`);
    this.code = data.error;
  }
}

// ---------------------------------------------------------------------------------------------
// Slack Web API

// Methods Slack limits for apps shared outside its Marketplace (README.md, "Limits of a shared app").
const SHARED_APP_LIMITED = new Set(["conversations.history", "conversations.replies"]);

function retryAfterSeconds(res) {
  const value = res.headers.get("retry-after");
  return /^\d+$/.test(value) ? Number(value) : DEFAULT_RETRY_AFTER_S;
}

// The plugin cannot tell which app a token belongs to, so the advice about an own app is conditional.
function rateLimitError(method, waitS) {
  const at = new Date(Date.now() + waitS * 1000).toISOString().replace(/\.\d+Z$/, "Z");
  const advice = SHARED_APP_LIMITED.has(method)
    ? ` Slack allows an app shared outside the Slack Marketplace, such as the shared WorkMux app, only 1 ${method} request per minute with at most 15 messages. If this plugin uses the shared app, the project owner can connect their own internal Slack app instead (${SETTINGS}), which has much higher limits.`
    : "";
  return new ToolError(`Slack ${method} is rate limited; try again in ${waitS} s (at ${at}), not sooner.${advice}`);
}

// Write methods take a JSON body; read methods ignore one, so they get form fields.
async function slackCall(method, params, token, { json = false } = {}) {
  const fields = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  const request = () =>
    fetch(new URL(method, API_BASE), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": json ? "application/json; charset=utf-8" : "application/x-www-form-urlencoded",
      },
      body: json ? JSON.stringify(fields) : new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)])),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  let res;
  try {
    res = await request();
    if (res.status === 429) {
      const wait = retryAfterSeconds(res);
      if (wait > MAX_RETRY_AFTER_S) throw rateLimitError(method, wait);
      await new Promise((r) => setTimeout(r, wait * 1000));
      res = await request();
      if (res.status === 429) throw rateLimitError(method, retryAfterSeconds(res));
    }
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(`Cannot reach Slack (${method}): ${scrub(err?.message || String(err))}`);
  }
  if (!res.ok) throw new ToolError(`Slack ${method} answered HTTP ${res.status}`);
  const data = await res.json().catch(() => null);
  if (!data) throw new ToolError(`Slack ${method} did not answer JSON`);
  if (!data.ok) throw new SlackError(method, data);
  // Not enumerable, so it never ends up in a tool result by accident.
  Object.defineProperty(data, "oauthScopes", { value: res.headers.get("x-oauth-scopes") });
  return data;
}

// as: "user" acts as the connected person, "app" as the app's bot; default is the person when connected.
function pickAuth(extra, as) {
  const person = personAuth(extra);
  const identity = as ?? (person ? "user" : "app");
  if (identity === "user") {
    if (!person) throw new ToolError(NO_USER_TEXT);
    return { as: "user", token: person.token };
  }
  if (identity !== "app") throw new ToolError('as must be "user" or "app"');
  const bot = botAuth(extra);
  if (!bot) throw new ToolError(NO_AUTH_TEXT);
  return { as: "app", token: bot.token };
}

// auth.test of one token; a refused token is reported, not thrown, so the other identity still shows.
async function whoAmI(token) {
  try {
    const r = await slackCall("auth.test", {}, token);
    const scopes = r.oauthScopes?.split(",").map((s) => s.trim()).filter(Boolean);
    return { team: r.team, team_id: r.team_id, url: r.url, user: r.user, user_id: r.user_id, bot_id: r.bot_id, scopes };
  } catch (err) {
    if (err instanceof ToolError) return { error: err.message };
    throw err;
  }
}

const missingUserScopes = (scopes) => (scopes ? USER_SCOPES.filter((s) => !scopes.includes(s)) : undefined);

// Only the fields a bot needs; full Slack messages carry blocks, attachments and more.
const message = (m) => ({
  ts: m.ts,
  thread_ts: m.thread_ts,
  user: m.user,
  bot_id: m.bot_id,
  subtype: m.subtype,
  text: m.text,
  reply_count: m.reply_count,
  reactions: m.reactions?.map((r) => ({ name: r.name, count: r.count })),
  files: m.files?.map((f) => f.name),
});

const nextCursor = (data) => data.response_metadata?.next_cursor || undefined;

const clamp = (v, def, max) => Math.min(Math.max(Number.isInteger(v) ? v : def, 1), max);

function requireString(args, key) {
  if (typeof args[key] !== "string" || !args[key].trim()) throw new ToolError(`${key} is required`);
  return args[key].trim();
}

// ---------------------------------------------------------------------------------------------
// Events (WorkMux calls events_subscribe / events_unsubscribe itself, see README.md)

// Manifest kind -> Slack events, and the scope each event needs (bot and user scopes share the names).
// A plain channel message reaches the bot only as app_mention or user_mention, so message takes DMs only.
const KIND_EVENTS = {
  app_mention: ["app_mention"],
  message: ["message.im", "message.mpim"],
  reaction_added: ["reaction_added"],
  user_dm: ["message.im", "message.mpim"],
  user_mention: ["message.channels", "message.groups"],
};
// Kinds Slack sends on behalf of the connected person (user_events), from every conversation they are in.
const USER_KINDS = new Set(["user_dm", "user_mention"]);
const EVENT_SCOPES = {
  app_mention: "app_mentions:read",
  "message.channels": "channels:history",
  "message.groups": "groups:history",
  "message.im": "im:history",
  "message.mpim": "mpim:history",
  reaction_added: "reactions:read",
};
// conversations.open of the app's DM with the person (state.bot_dm).
const BOT_DM_SCOPE = "im:write";

const union = (...lists) => [...new Set(lists.flat().filter(Boolean))];

// WorkMux passes kinds as type strings; { type } objects are accepted too.
function eventsOf(kinds) {
  const types = (Array.isArray(kinds) && kinds.length ? kinds : Object.keys(KIND_EVENTS)).map((k) => (typeof k === "string" ? k : k?.type));
  const bot = new Set();
  const user = new Set();
  for (const t of types) {
    if (typeof t !== "string" || !/^[a-z_]+(\.[a-z_]+)?$/.test(t)) throw new ToolError(`kinds: ${JSON.stringify(t)} is not a Slack event type`);
    for (const e of KIND_EVENTS[t] || [t]) (USER_KINDS.has(t) ? user : bot).add(e);
  }
  return { bot: [...bot], user: [...user] };
}

// The ids the manifest's event filter needs; WorkMux keeps them as the subscription state and puts them into
// every payload as .workmux.state (see README.md). Slack names only one authorization per event, so the filter
// cannot learn the person's id from the event itself.
async function subscriptionState(extra) {
  const bot = botAuth(extra);
  const person = personAuth(extra);
  const [app, user] = await Promise.all([bot && whoAmI(bot.token), person && whoAmI(person.token)]);
  let botDm = null;
  if (bot && user?.user_id) {
    try {
      botDm = (await slackCall("conversations.open", { users: user.user_id }, bot.token, { json: true })).channel.id;
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      log(`events_subscribe: no DM of the app with ${user.user_id}: ${err instanceof SlackError ? err.code : err.message}`);
    }
  }
  return { state: { user_id: user?.user_id ?? null, bot_user_id: app?.user_id ?? null, bot_dm: botDm }, user };
}

// What a person has to do before Slack sends user_dm / user_mention, or null when nothing.
function personStep(user) {
  if (!user?.user_id) {
    const refused = user?.error ? ` (the connected user token was refused: ${user.error})` : "";
    return `Connect Slack in WorkMux (${SETTINGS}) and allow the person's scopes ${USER_SCOPES.join(", ")}${refused}, then attach the plugin to the bot again so it subscribes the user events (user_dm, user_mention).`;
  }
  const missing = missingUserScopes(user.scopes);
  return missing?.length ? `Connect Slack again in WorkMux (${SETTINGS}) and grant the person's missing scopes ${missing.join(", ")}; until then the person's DMs and mentions do not reach the bot.` : null;
}

function checkUrl(url) {
  if (typeof url !== "string" || !/^https:\/\/\S+$/.test(url)) throw new ToolError("url must be the https:// webhook URL WorkMux created for this plugin");
  return url;
}

const subscribeSteps = (url, botEvents, userEvents) =>
  [
    "These steps are for your own Slack app (the shared WorkMux app cannot be changed): open https://api.slack.com/apps and pick the app connected in WorkMux.",
    "Event Subscriptions → turn on Enable Events.",
    `Request URL: paste ${url} — Slack checks it right away and WorkMux answers the check itself.`,
    botEvents.length && `Subscribe to bot events → add ${botEvents.join(", ")} → Save Changes.`,
    userEvents.length && `Subscribe to events on behalf of users → add ${userEvents.join(", ")} → Save Changes; OAuth & Permissions → User Token Scopes must have ${USER_SCOPES.join(", ")} and Bot Token Scopes ${BOT_DM_SCOPE}.`,
    "If Slack asks to reinstall the app (new scopes), reinstall it to the workspace.",
    "Basic Information → App Credentials → copy the Signing Secret into the Signing Secret field (SLACK_SIGNING_SECRET) of the Slack access in WorkMux, if it is not set yet.",
    "Invite the app to the channels where it should hear @app mentions (/invite @app).",
  ].filter(Boolean);

const unsubscribeSteps = (url) => [
  `With your own Slack app: open https://api.slack.com/apps → the app → Event Subscriptions → turn off Enable Events${typeof url === "string" ? ` (or replace the Request URL ${url})` : ""} → Save Changes.`,
];

const configFailure = (err) =>
  err instanceof SlackError && ["invalid_auth", "token_expired", "not_authed", "token_revoked"].includes(err.code)
    ? `SLACK_APP_CONFIG_TOKEN was refused (${err.code}); configuration tokens expire after 12 hours, so set a fresh one in the Slack access (${SETTINGS} → Advanced)`
    : `Slack refused the change (${err instanceof SlackError ? err.code : scrub(err.message)})`;

async function exportManifest(config) {
  const data = await slackCall("apps.manifest.export", { app_id: config.appId }, config.token);
  return data.manifest;
}

const updateManifest = (config, manifest) => slackCall("apps.manifest.update", { app_id: config.appId, manifest: JSON.stringify(manifest) }, config.token);

async function eventsSubscribe(args, extra) {
  const url = checkUrl(args.url);
  const wanted = eventsOf(args.kinds);
  const { state, user } = await subscriptionState(extra);
  // Without the person's id the filter cannot tell their mentions and own messages, so no user events then.
  const userEvents = state.user_id ? wanted.user : [];
  const person = wanted.user.length ? personStep(user) : null;
  const config = configAuth();
  if (!config) {
    return {
      registered: false,
      steps: [...subscribeSteps(url, wanted.bot, userEvents), person].filter(Boolean),
      note: `Slack has no API to turn on Event Subscriptions with a bot token. With an own Slack app a person has to paste the URL into it once, or set the app configuration token (SLACK_APP_CONFIG_TOKEN) and the App ID (SLACK_APP_ID) under Advanced of the Slack access so the plugin does it.${person ? ` ${person}` : ""}`,
      state,
    };
  }
  try {
    const manifest = await exportManifest(config);
    manifest.settings ??= {};
    const current = manifest.settings.event_subscriptions || {};
    const botEvents = union(current.bot_events, wanted.bot);
    const allUserEvents = union(current.user_events, userEvents);
    manifest.settings.event_subscriptions = { ...current, request_url: url, bot_events: botEvents };
    if (allUserEvents.length) manifest.settings.event_subscriptions.user_events = allUserEvents;
    manifest.oauth_config ??= {};
    const scopes = (manifest.oauth_config.scopes ??= {});
    scopes.bot = union(scopes.bot, botEvents.map((e) => EVENT_SCOPES[e]), allUserEvents.length && BOT_DM_SCOPE);
    if (allUserEvents.length) scopes.user = union(scopes.user, USER_SCOPES);
    const updated = await updateManifest(config, manifest);
    const subscribed = [botEvents.length && `bot events ${botEvents.join(", ")}`, allUserEvents.length && `user events ${allUserEvents.join(", ")}`].filter(Boolean).join(" and ");
    log(`events_subscribe: app ${config.appId} subscribed to ${subscribed}${state.user_id ? ` for user ${state.user_id}` : ""}`);
    return {
      registered: true,
      subscription: config.appId,
      ...(person && { steps: [person] }),
      note: `Subscribed app ${config.appId} to ${subscribed}.${updated.permissions_updated ? " The app got new scopes: reinstall it to the workspace (api.slack.com/apps → Install App), otherwise Slack sends no events." : ""}${person ? ` ${person}` : ""}`,
      state,
    };
  } catch (err) {
    log(`events_subscribe: app ${config.appId} not updated: ${err instanceof SlackError ? err.code : err.message}`);
    return {
      registered: false,
      steps: [...subscribeSteps(url, wanted.bot, userEvents), person].filter(Boolean),
      note: `Automatic registration failed: ${configFailure(err)}. Do the steps instead.`,
      state,
    };
  }
}

async function eventsUnsubscribe(args) {
  const { url } = args;
  const config = configAuth();
  if (!config) return { ok: true, unregistered: false, steps: unsubscribeSteps(url), note: "Without SLACK_APP_CONFIG_TOKEN the plugin cannot change the Slack app; WorkMux stops accepting the URL either way." };
  try {
    const manifest = await exportManifest(config);
    const current = manifest.settings?.event_subscriptions;
    if (!current || current.request_url !== url) return { ok: true, unregistered: false, note: `App ${config.appId} does not send events to this URL; nothing to remove.` };
    delete manifest.settings.event_subscriptions;
    await updateManifest(config, manifest);
    log(`events_unsubscribe: app ${config.appId} unsubscribed`);
    return { ok: true, unregistered: true, note: `Turned off Event Subscriptions of app ${config.appId}.` };
  } catch (err) {
    log(`events_unsubscribe: app ${config.appId} not updated: ${err instanceof SlackError ? err.code : err.message}`);
    return { ok: true, unregistered: false, steps: unsubscribeSteps(url), note: `Automatic removal failed: ${configFailure(err)}.` };
  }
}

// ---------------------------------------------------------------------------------------------
// MCP tools

const INSTRUCTIONS = [
  "Slack through the Slack Web API, as the connected person (as: \"user\", the default when a person is connected) or as the app's bot (as: \"app\").",
  "auth_status shows the workspace and both identities; list_channels and list_users give the ids the other tools take.",
  "send_message posts (thread_ts replies in a thread), read_channel and read_thread read, add_reaction reacts, search needs a connected person.",
  "The shared WorkMux Slack app may read a channel or thread once a minute and gets at most 15 messages: page with cursor, and when a call is rate limited wait until the time in the error instead of retrying in a loop.",
  "As the person, write only what they asked for or what their instructions in your memory cover; before the first message as them into a conversation they did not name, ask them in WorkMux.",
  "Answer a Slack event in its thread: send_message with channel and thread_ts from the event line; never answer the bot's own or other bots' messages.",
  "user_dm and user_mention are for the person: answer as: \"user\" only what they asked for, otherwise tell them in WorkMux. Answer message, app_mention and reaction_added as: \"app\".",
  "events_subscribe and events_unsubscribe are called by WorkMux, not by bots.",
].join("\n");

const channelProp = { type: "string", description: "Channel id (C…, G… or D…), not the name; list_channels shows them" };
const cursorProp = { type: "string", description: "next_cursor of the previous page" };
const asProp = {
  type: "string",
  enum: ["user", "app"],
  description: "user: as the connected person (their name, every conversation they are in; default when a person is connected); app: as the app's bot (default otherwise)",
};

const TOOLS = [
  {
    name: "send_message",
    title: "Send a Slack message",
    description: "Post a message to a channel or DM (chat.postMessage), or reply in a thread with thread_ts. Text is Slack mrkdwn: *bold*, _italic_, `code`, <@U123> mentions, <https://example.com|label> links. Posts as the connected person by default when there is one, as the app with as: \"app\". Returns {channel, ts, thread_ts, as}; pass thread_ts to reply in the same thread.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["channel", "text"],
      properties: {
        channel: channelProp,
        text: { type: "string", description: "Message text (mrkdwn)" },
        thread_ts: { type: "string", description: "ts of the thread's first message to reply in that thread" },
        reply_broadcast: { type: "boolean", description: "With thread_ts: also show the reply in the channel" },
        as: asProp,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "read_channel",
    title: "Read a Slack channel",
    description: "Newest messages of a channel or DM first (conversations.history): ts, user, text, thread_ts, reply_count, reactions. Page with cursor; oldest/latest are ts bounds. Replies in threads are not included: read them with read_thread. The shared WorkMux Slack app gets at most 15 messages per call, one call per minute.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["channel"],
      properties: {
        channel: channelProp,
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Messages per page (default 50)" },
        cursor: cursorProp,
        oldest: { type: "string", description: "Only messages after this ts" },
        latest: { type: "string", description: "Only messages before this ts" },
        as: asProp,
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "read_thread",
    title: "Read a Slack thread",
    description: "A thread (conversations.replies): its first message, then the replies, oldest first. Page with cursor. The shared WorkMux Slack app gets at most 15 messages per call, one call per minute.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["channel", "thread_ts"],
      properties: {
        channel: channelProp,
        thread_ts: { type: "string", description: "ts of the thread's first message" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Messages per page (default 100)" },
        cursor: cursorProp,
        as: asProp,
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "list_channels",
    title: "List Slack channels",
    description: "Channels the identity can see (conversations.list): id, name, is_private, is_member, num_members; as the person also their DMs and group DMs. The identity reads only where is_member is true.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        types: { type: "string", description: "Comma-separated: public_channel, private_channel, mpim, im (default public_channel,private_channel; as the person all four)" },
        exclude_archived: { type: "boolean", description: "Leave archived channels out (default true)" },
        limit: { type: "integer", minimum: 1, maximum: 1000, description: "Channels per page (default 200)" },
        cursor: cursorProp,
        as: asProp,
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "list_users",
    title: "List Slack users",
    description: "Members of the workspace (users.list): id, name, real_name, is_bot, deleted. Mention a user in a message as <@id>.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 1000, description: "Users per page (default 200)" },
        cursor: cursorProp,
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "search",
    title: "Search Slack messages",
    description: "Search messages (search.messages) with Slack's query syntax, e.g. \"deploy in:#ops from:@anna after:2026-01-01\". Needs a connected person with the search:read scope; finds what that person can see.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "Search query" },
        count: { type: "integer", minimum: 1, maximum: 100, description: "Results per page (default 20)" },
        page: { type: "integer", minimum: 1, description: "Page number (default 1)" },
        sort: { type: "string", enum: ["score", "timestamp"], description: "Order (default score)" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "add_reaction",
    title: "React to a Slack message",
    description: "Add an emoji reaction to a message (reactions.add), as the connected person by default when there is one, as the app with as: \"app\". An existing reaction of the same identity counts as success.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["channel", "timestamp", "name"],
      properties: {
        channel: channelProp,
        timestamp: { type: "string", description: "ts of the message" },
        name: { type: "string", description: "Emoji name without colons, e.g. eyes, white_check_mark" },
        as: asProp,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "auth_status",
    title: "Which Slack identity is used",
    description: "The workspace and both identities (auth.test): app {user_id, bot_id} of the app's bot and user {user_id, scopes, missing_scopes} of the connected person, default_as and which tokens are available (never their values). Without a token it explains how to connect Slack.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "events_subscribe",
    title: "Register the event webhook (WorkMux)",
    description: "Called by WorkMux, not by bots: points the Slack app's Event Subscriptions (bot events, and user events of the connected person) at the webhook url. With SLACK_APP_CONFIG_TOKEN and SLACK_APP_ID it edits the app manifest and returns {registered: true, subscription}; otherwise {registered: false, steps} for a person. Always returns state {user_id, bot_user_id, bot_dm} for the event filter.",
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", description: "https:// webhook URL of WorkMux" },
        kinds: { type: "array", items: { type: ["string", "object"] }, description: "Event kinds from the manifest (app_mention, message, reaction_added, user_dm, user_mention); default all" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "events_unsubscribe",
    title: "Remove the event webhook (WorkMux)",
    description: "Called by WorkMux, not by bots: turns off the Slack app's Event Subscriptions when they point at url (needs SLACK_APP_CONFIG_TOKEN and SLACK_APP_ID), otherwise returns steps for a person. Best effort, never fails because of Slack.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Webhook URL given to events_subscribe" },
        subscription: { type: ["string", "null"], description: "subscription returned by events_subscribe" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
];

const textResult = (value) => ({ content: [{ type: "text", text: scrub(JSON.stringify(value, null, 2)) }] });
const structuredResult = (value) => ({ structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] });
const errorResult = (text) => ({ content: [{ type: "text", text: scrub(text) }], isError: true });

async function callTool(name, a, extra) {
  const args = a || {};
  if (name === "send_message") {
    const channel = requireString(args, "channel");
    const text = requireString(args, "text");
    const auth = pickAuth(extra, args.as);
    const r = await slackCall("chat.postMessage", { channel, text, thread_ts: args.thread_ts, reply_broadcast: args.thread_ts ? args.reply_broadcast : undefined }, auth.token, { json: true });
    return textResult({ channel: r.channel, ts: r.ts, thread_ts: args.thread_ts || r.ts, as: auth.as });
  }
  if (name === "read_channel") {
    const channel = requireString(args, "channel");
    const r = await slackCall("conversations.history", { channel, limit: clamp(args.limit, 50, 200), cursor: args.cursor, oldest: args.oldest, latest: args.latest }, pickAuth(extra, args.as).token);
    return textResult({ channel, messages: r.messages.map(message), has_more: r.has_more, next_cursor: nextCursor(r) });
  }
  if (name === "read_thread") {
    const channel = requireString(args, "channel");
    const ts = requireString(args, "thread_ts");
    const r = await slackCall("conversations.replies", { channel, ts, limit: clamp(args.limit, 100, 200), cursor: args.cursor }, pickAuth(extra, args.as).token);
    return textResult({ channel, thread_ts: ts, messages: r.messages.map(message), has_more: r.has_more, next_cursor: nextCursor(r) });
  }
  if (name === "list_channels") {
    const auth = pickAuth(extra, args.as);
    const types = args.types || (auth.as === "user" ? "public_channel,private_channel,mpim,im" : "public_channel,private_channel");
    const r = await slackCall("conversations.list", { types, exclude_archived: args.exclude_archived ?? true, limit: clamp(args.limit, 200, 1000), cursor: args.cursor }, auth.token);
    const channels = r.channels.map((c) => ({ id: c.id, name: c.name, user: c.user, is_private: c.is_private, is_member: c.is_member, is_archived: c.is_archived || undefined, num_members: c.num_members }));
    return textResult({ channels, next_cursor: nextCursor(r) });
  }
  if (name === "list_users") {
    const auth = botAuth(extra) || personAuth(extra);
    if (!auth) throw new ToolError(NO_AUTH_TEXT);
    const r = await slackCall("users.list", { limit: clamp(args.limit, 200, 1000), cursor: args.cursor }, auth.token);
    const users = r.members.map((u) => ({ id: u.id, name: u.name, real_name: u.real_name || u.profile?.real_name, is_bot: u.is_bot, deleted: u.deleted }));
    return textResult({ users, next_cursor: nextCursor(r) });
  }
  if (name === "search") {
    const query = requireString(args, "query");
    const auth = personAuth(extra);
    if (!auth) throw new ToolError(NO_SEARCH_TEXT);
    const r = await slackCall("search.messages", { query, count: clamp(args.count, 20, 100), page: args.page, sort: args.sort }, auth.token);
    const m = r.messages;
    const matches = m.matches.map((x) => ({ channel: x.channel?.id, channel_name: x.channel?.name, ts: x.ts, user: x.user, username: x.username, text: x.text, permalink: x.permalink }));
    return textResult({ total: m.total, page: m.paging?.page, pages: m.paging?.pages, matches });
  }
  if (name === "add_reaction") {
    const channel = requireString(args, "channel");
    const timestamp = requireString(args, "timestamp");
    const emoji = requireString(args, "name").replace(/^:|:$/g, "");
    const auth = pickAuth(extra, args.as);
    try {
      await slackCall("reactions.add", { channel, timestamp, name: emoji }, auth.token, { json: true });
    } catch (err) {
      if (!(err instanceof SlackError && err.code === "already_reacted")) throw err;
    }
    return textResult({ ok: true, channel, timestamp, name: emoji, as: auth.as });
  }
  if (name === "auth_status") {
    const bot = botAuth(extra);
    const person = personAuth(extra);
    const available = { user_token: Boolean(person), app_config_token: Boolean(configAuth()) };
    if (!bot && !person) return textResult({ active: "none", description: NO_AUTH_TEXT, available });
    const [app, user] = await Promise.all([bot && whoAmI(bot.token), person && whoAmI(person.token)]);
    const team = app?.team_id ? app : user;
    // user_id and bot_id on the top level are the app's, as before the person's identity was added.
    return textResult({
      active: bot?.source ?? "none",
      description: bot ? SOURCE_TEXT[bot.source] : 'No bot token: the tools act only as the connected person; as: "app" and the app\'s events need the app connected in the Slack access or SLACK_BOT_TOKEN.',
      team: team?.team,
      team_id: team?.team_id,
      url: team?.url,
      user_id: app?.user_id,
      bot_id: app?.bot_id,
      default_as: person ? "user" : "app",
      app: app && { source: bot.source, user: app.user, user_id: app.user_id, bot_id: app.bot_id, error: app.error },
      user: user && { source: person.source, user: user.user, user_id: user.user_id, scopes: user.scopes, missing_scopes: missingUserScopes(user.scopes), error: user.error },
      available,
    });
  }
  if (name === "events_subscribe") return structuredResult(await eventsSubscribe(args, extra));
  if (name === "events_unsubscribe") return structuredResult(await eventsUnsubscribe(args));
  return errorResult(`Unknown tool ${name}`);
}

function createMcpServer() {
  const server = new Server({ name: "slack", version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    try {
      return await callTool(req.params.name, req.params.arguments, extra);
    } catch (err) {
      if (err instanceof ToolError) return errorResult(err.message);
      log(`tool ${req.params.name} failed:`, scrub(String(err?.message)));
      return errorResult(`Internal error: ${err?.message}`);
    }
  });
  return server;
}

// ---------------------------------------------------------------------------------------------
// Sessions and HTTP

const sessions = new Map(); // id -> { transport, server, lastSeen }
let shuttingDown = false;

async function closeSession(id, reason) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  log(`session ${id} closed (${reason})`);
  await Promise.allSettled([s.transport.close(), s.server.close()]);
}

async function newSession(req, res, body) {
  if (sessions.size >= MAX_SESSIONS) {
    const [oldest] = [...sessions.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    if (oldest) await closeSession(oldest[0], "too many sessions");
  }
  const s = { lastSeen: Date.now() };
  s.transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      s.id = id;
      sessions.set(id, s);
      log(`session ${id} started`);
    },
  });
  s.transport.onclose = () => s.id && closeSession(s.id, "transport closed");
  s.server = createMcpServer();
  await s.server.connect(s.transport);
  await s.transport.handleRequest(req, res, body);
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!size) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("invalid JSON"), { status: 400, rpcCode: -32700 }));
      }
    });
    req.on("error", reject);
  });
}

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  try {
    if (url.pathname === "/healthz") return sendJson(res, shuttingDown ? 503 : 200, { ok: !shuttingDown, sessions: sessions.size });
    if (url.pathname !== MCP_PATH) return sendJson(res, 404, { error: "not found" });
    if (shuttingDown) return sendJson(res, 503, { jsonrpc: "2.0", error: { code: -32000, message: "server is shutting down" }, id: null });

    const body = req.method === "POST" ? await readBody(req) : undefined;
    const sid = req.headers["mcp-session-id"];
    if (sid) {
      const s = sessions.get(Array.isArray(sid) ? sid[0] : sid);
      if (!s) return sendJson(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
      s.lastSeen = Date.now();
      return await s.transport.handleRequest(req, res, body);
    }
    if (req.method === "POST" && body && !Array.isArray(body) && isInitializeRequest(body)) return await newSession(req, res, body);
    return sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: no valid Mcp-Session-Id header (send initialize first)" }, id: null });
  } catch (err) {
    log("request failed:", err?.message);
    sendJson(res, err.status || 500, { jsonrpc: "2.0", error: { code: err.rpcCode || -32603, message: err.message }, id: null });
  }
});

const idleTimer = setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.lastSeen > SESSION_IDLE_MS) closeSession(id, "idle");
}, 60_000);
idleTimer.unref();

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal}: shutting down`);
  setTimeout(() => process.exit(0), 4_000).unref();
  httpServer.close();
  httpServer.closeAllConnections?.();
  await Promise.allSettled([...sessions.keys()].map((id) => closeSession(id, signal)));
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// ---------------------------------------------------------------------------------------------
// Start

httpServer.listen(PORT, HOST, () => log(`slack MCP on http://${HOST}:${PORT}${MCP_PATH}, Slack API ${new URL(API_BASE).origin}`));
