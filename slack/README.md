# Slack — WorkMux plugin

Slack for WorkMux bots through the [Slack Web API](https://api.slack.com/web): send messages and thread replies,
read channels and threads, search, react, list channels and users — as the connected person (user token) or as the
app's bot. Slack events — a mention of the app, a DM to the app, a reaction, and a DM to or a mention of the connected
person — wake the bot: WorkMux creates the webhook and subscribes it through the plugin's `events` section, no
hand-made monitor. Bots see the tools as `slack__<tool>`.

## Two identities

`send_message`, `add_reaction`, `read_channel`, `read_thread` and `list_channels` take `as`:

- `"user"` — the connected person (user token `xoxp-…`): messages and reactions go out under their name, and the
  tools see every channel, DM and group DM they are in, without inviting the app. The default when a user token is
  connected.
- `"app"` — the app's bot (bot token `xoxb-…`): it sees only the channels it was invited to. The default without a
  user token.

`as: "user"` without a user token fails with the scopes to connect; `list_users` takes the bot token and falls back
to the user token; `search` always takes the user token.

## Why a server of its own

Slack's official MCP server only accepts user tokens of clients Slack has approved. It cannot act as the app's bot
(`xoxb` token) and has no way to set up Event Subscriptions, so it covers neither "the bot answers in Slack" nor
"a mention wakes the bot". This plugin is a thin Node server over the Web API (`fetch`, no other binary) with the few
methods a bot needs, plus the `events_subscribe` / `events_unsubscribe` tools WorkMux calls.

## Tools

| Tool | What it does |
| --- | --- |
| `send_message` | `chat.postMessage`: `{channel, text, thread_ts?, reply_broadcast?, as?}` → `{channel, ts, thread_ts, as}`. Text is Slack mrkdwn. |
| `read_channel` | `conversations.history`: newest messages first, `{channel, limit?, cursor?, oldest?, latest?, as?}`. |
| `read_thread` | `conversations.replies`: `{channel, thread_ts, limit?, cursor?, as?}`, the parent first. |
| `list_channels` | `conversations.list`: id, name, is_private, is_member, num_members; `{types?, as?}`, as the person also DMs and group DMs by default. |
| `list_users` | `users.list`: id, name, real_name, is_bot, deleted. |
| `search` | `search.messages` with Slack query syntax. Needs a user token with `search:read`; with a bot token only it says so. |
| `add_reaction` | `reactions.add`: `{channel, timestamp, name, as?}`, emoji name without colons; an existing reaction is success. |
| `auth_status` | `auth.test` with each token: workspace, `default_as`, `app {user_id, bot_id}` of the bot, `user {user_id, scopes, missing_scopes}` of the person, and whether an app configuration token is set (never token values). The top-level `user_id` / `bot_id` stay the bot's. |
| `events_subscribe` | Called by WorkMux with `{url, kinds}`. See [Events](#events). |
| `events_unsubscribe` | Called by WorkMux with `{url, subscription}` when the plugin is detached. See [Events](#events). |

Messages come back trimmed to `ts`, `thread_ts`, `user`, `bot_id`, `subtype`, `text`, `reply_count`, `reactions`
and file names; lists page with `cursor` → `next_cursor`. The plugin works with no files.

## Set up the Slack app

1. [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** → **From a manifest** → pick the
   workspace → paste:

   ```yaml
   display_information:
     name: WorkMux
   features:
     bot_user:
       display_name: WorkMux
       always_online: true
   oauth_config:
     redirect_urls:
       - https://app.workmux.com/api/bot-connections/oauth/callback   # your WorkMux address; only for the OAuth connection
     scopes:
       bot:
         - chat:write
         - channels:read
         - channels:history
         - groups:read
         - groups:history
         - im:read
         - im:history
         - im:write
         - mpim:history
         - app_mentions:read
         - reactions:read
         - reactions:write
         - users:read
       user:
         - chat:write
         - channels:read
         - channels:history
         - groups:read
         - groups:history
         - im:read
         - im:history
         - mpim:read
         - mpim:history
         - reactions:write
         - users:read
         - search:read
   settings:
     org_deploy_enabled: false
     socket_mode_enabled: false
     token_rotation_enabled: false
   ```

   Event Subscriptions are not in it on purpose: Slack checks the Request URL as soon as it is saved, and the URL
   exists only after the plugin is attached to a bot. `events_subscribe` adds them (see below).
2. **Install to Workspace**.
3. Invite the app to the channels where it should act as the app and hear `@WorkMux`: `/invite @WorkMux`. Acting as the
   person needs no invitation.

## Connect it to WorkMux

Add the plugin (Project settings → Plugins → Add from repository, subdirectory `slack`), then:

- **Bot token** — either the Slack OAuth connection (provider `slack`, WorkMux sends the token in the
  `x-workmux-oauth-token` header of every call) or the secret `SLACK_BOT_TOKEN` with the **Bot User OAuth Token**
  (`xoxb-…`, OAuth & Permissions). The header wins when both are set.
- **Signing Secret** — the secret `SLACK_SIGNING_SECRET` (Basic Information → App Credentials → Signing Secret).
  WorkMux checks the `slack-v0` signature of every incoming event and answers Slack's `url_verification` with it; the
  plugin never reads it. It is optional, so the tools work without it (for sending and reading only); until it is
  set WorkMux shows the events as waiting for a secret and refuses incoming events (fail closed).
- **The person (optional)** — the Slack (user token) connection (provider `slack-user`, header
  `x-workmux-slack-user-token`) or the secret `SLACK_USER_TOKEN` (`xoxp-…`) with the user scopes above. With it
  the tools act as that person by default, `search` works, and their DMs and mentions wake the bot (`user_dm`,
  `user_mention`). `auth_status` lists the scopes the token is missing; reconnect to grant them.
- **Automatic event registration (optional)** — the secrets `SLACK_APP_CONFIG_TOKEN` and `SLACK_APP_ID`. The
  token is an *app configuration token* (api.slack.com/apps → **Your App Configuration Tokens** → Generate Token): it
  can edit every app its creator manages in the workspace and **expires after 12 hours**, so it is meant for setting
  things up, not for keeping. Without it `events_subscribe` returns the steps for a person instead.

Tokens are never logged or returned; outputs are scrubbed of anything that looks like a Slack token
(`xox…`, `xapp-…`).

## Events

| Kind | Slack events | What wakes the bot |
| --- | --- | --- |
| `app_mention` | bot event `app_mention` | `@app` in a channel the app is in |
| `message` | bot events `message.im`, `message.mpim` | a DM or group DM with the app |
| `reaction_added` | bot event `reaction_added` | a reaction in a channel the app is in |
| `user_dm` | user events `message.im`, `message.mpim` | someone else's DM or group DM to the connected person |
| `user_mention` | user events `message.channels`, `message.groups` | `<@person>` in any channel the person is in, with or without the app |

User events are Slack's events on behalf of users: they come to the same Request URL for every conversation the
person who authorized the app is in, with no invitation of the app. When the plugin is attached to a bot, WorkMux
creates a webhook URL for it and calls `events_subscribe {url, kinds}`. The plugin first finds the ids the filter needs
— `auth.test` with the user token (the person), `auth.test` with the bot token (the bot) and `conversations.open` of
their DM (bot scope `im:write`) — and returns them as `state: {user_id, bot_user_id, bot_dm}` in every answer. User
events are registered only when the person's id is known; without a user token, or with missing scopes, `note` and
`steps` say "Connect Slack (user token) in WorkMux with the scopes …", which WorkMux shows in the bot's plugin
settings. Then:

- **With `SLACK_APP_CONFIG_TOKEN` + `SLACK_APP_ID`:** `apps.manifest.export` → sets
  `settings.event_subscriptions.request_url` to `url`, adds the bot events and the bot scopes they need, the user events
  (`user_events`) and the user scopes (`oauth_config.scopes.user`) → `apps.manifest.update`
  → `{registered: true, subscription: "<app id>", state}`. When Slack reports new scopes, `note` asks to reinstall the
  app.
- **Otherwise, or when Slack refuses the change** (expired config token, invalid manifest):
  `{registered: false, steps, note, state}`. Slack has no API to turn on Event Subscriptions with a bot token, so
  WorkMux shows the steps and the URL in the bot's plugin settings: Event Subscriptions → Enable Events → paste the
  URL as Request URL → Subscribe to bot events → Subscribe to events on behalf of users → Save Changes → reinstall
  when asked.

`events_unsubscribe {url, subscription}` is best effort: with the config token it removes `event_subscriptions` (bot
and user events) from the app when they still point at `url`; otherwise it answers `ok` with the step to turn them
off by hand. WorkMux stops accepting the URL either way.

The event filter reads the subscription state from `.workmux.state` of the payload and:

- drops messages with a `bot_id` (the bot's own replies as the app) and edits, deletions and other message subtypes;
- drops the person's own messages (`user` equals `state.user_id`), so what the bot sent as the person never wakes
  it; the DM with the app (`state.bot_dm`) is the exception, there the person talks to the bot;
- keeps DMs: a bot event (`authorizations[0].is_bot`) as `message`, a user event as `user_dm`;
- keeps a channel message only when it mentions the person (`user_mention`). A plain channel message, also in a
  channel of the app, does not wake the bot; a mention of the app arrives as `app_mention`;
- drops `user_mention` when the message mentions the app too (`<@state.bot_user_id>`), so it wakes the bot once, as
  `app_mention`. When the app is not in that channel, Slack sends no `app_mention` and such a message wakes nothing.

`dedupKey` is `team:type:channel:ts` (`team:r:channel:ts:user:reaction` for reactions) instead of `event_id`: Slack
sends one message heard by both the app and the person as a bot event and a user event with different `event_id`s,
and the bot wakes once. The line the bot gets is
`<kind> channel=<id> ts=<ts> thread_ts=<ts> user=<id>: <text or reaction>`; the plugin's instructions tell the bot to
answer `user_dm` / `user_mention` as the person (`as: "user"`) only what the person asked for, otherwise to tell them
in WorkMux, and to answer the other kinds as the app.

Slack names only one authorization per event, which can be the bot's, so the filter cannot learn the person's id from
the payload; a message in a group DM with both the app and the person can arrive as `message` instead of `user_dm`.

The `events` section needs WorkMux with WOR-756 deployed; an older WorkMux rejects the manifest. `user_dm` and
`user_mention` additionally need WorkMux with WOR-1011 deployed: it keeps `state` from the `events_subscribe` result
(a plain object of at most 4 KB) and passes it to `filter`, `extract`, `dedupKey` and `conversationKey` as
`.workmux.state`. Without it the filter drops them and the other kinds work as described.

## Tests

`npm test` runs the server against `test/mock-slack.mjs`, an in-memory mock of the Slack methods above, and
`test/events.test.mjs` runs the manifest's `filter`, `extract` and `dedupKey` over Slack payloads with
[jq-wasm](https://www.npmjs.com/package/jq-wasm) (a dev dependency, not in the image).
`SLACK_API_BASE` points the server at another API base, e.g. the mock for a manual try:

```bash
node test/mock-slack.mjs 8090 &
SLACK_API_BASE=http://127.0.0.1:8090/api/ SLACK_BOT_TOKEN=xoxb-test-dummy node server.mjs
```

The mock takes any `xoxb-…` token as the bot `U0BOT`, `xoxp-…` as the person `U0ANNA` (`xoxp-noscope-…` with
`search:read` only) and `xoxe…` as a config token (app `A123`). `C123` has the app and the person, `C789` and the DM
`D0BOB` only the person; `GET /_state` shows its messages and app manifest. The tests are not part of the image.
