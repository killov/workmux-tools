// npm test: the manifest's events filter, extract and dedupKey (jq) over Slack payloads, as WorkMux runs them.
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import * as jq from "jq-wasm";

const { access, events } = JSON.parse(readFileSync(new URL("../workmux-plugin.json", import.meta.url), "utf8"));
// What WorkMux keeps from the events_subscribe result and puts into the payload as .workmux.state.
const STATE = { user_id: "U0ANNA", bot_user_id: "U0BOT", bot_dm: "D0APP" };
const TS = "1700000001.000100";

let seq = 0;
// asBot: the authorization Slack names is the app's bot (bot event), otherwise the person's (user event).
function payload(event, { asBot = false, state = STATE } = {}) {
  return {
    type: "event_callback",
    team_id: "T123",
    event_id: `Ev${++seq}`,
    authorizations: [{ team_id: "T123", user_id: asBot ? "U0BOT" : "U0ANNA", is_bot: asBot }],
    event: { type: "message", ts: TS, ...event },
    ...(state && { workmux: { state } }),
  };
}

// The line that wakes the bot, or null when the filter drops the event.
async function line(p) {
  const kept = await jq.json(p, events.filter);
  return kept.length ? jq.first(p, events.extract) : null;
}

const dedupKey = (p) => jq.first(p, events.dedupKey);

test("the signing secret of the events is a secret field only WorkMux uses", () => {
  const field = access.fields.find((f) => f.name === events.verify.secretEnv);
  assert.equal(field.use, "workmux");
  assert.notEqual(field.secret, false);
});

describe("slack event filter", () => {
  test("a DM to the person wakes the bot as user_dm", async () => {
    const p = payload({ channel: "D0BOB", channel_type: "im", user: "U0BOB", text: "hi Anna" });
    assert.equal(await line(p), `user_dm channel=D0BOB ts=${TS} thread_ts=${TS} user=U0BOB: hi Anna`);
  });

  test("a group DM with the person wakes the bot as user_dm", async () => {
    const p = payload({ channel: "G0MPIM", channel_type: "mpim", user: "U0BOB", text: "all of us", thread_ts: "1700000000.000100" });
    assert.equal(await line(p), `user_dm channel=G0MPIM ts=${TS} thread_ts=1700000000.000100 user=U0BOB: all of us`);
  });

  test("a mention of the person in a channel without the app wakes the bot as user_mention", async () => {
    const p = payload({ channel: "C789", channel_type: "channel", user: "U0BOB", text: "<@U0ANNA> can you look?" });
    assert.equal(await line(p), `user_mention channel=C789 ts=${TS} thread_ts=${TS} user=U0BOB: <@U0ANNA> can you look?`);
  });

  test("a channel message without a mention does not wake the bot", async () => {
    assert.equal(await line(payload({ channel: "C789", channel_type: "channel", user: "U0BOB", text: "lunch?" })), null);
    assert.equal(await line(payload({ channel: "C123", channel_type: "channel", user: "U0BOB", text: "lunch?" }, { asBot: true })), null);
    assert.equal(await line(payload({ channel: "G456", channel_type: "group", user: "U0BOB", text: "<@U0OTHER> lunch?" })), null);
  });

  test("the person's own messages do not wake the bot", async () => {
    assert.equal(await line(payload({ channel: "D0BOB", channel_type: "im", user: "U0ANNA", text: "sent for Anna" })), null);
    assert.equal(await line(payload({ channel: "C123", channel_type: "channel", user: "U0ANNA", text: "me <@U0ANNA>" }, { asBot: true })), null);
  });

  test("bot messages and edits do not wake the bot", async () => {
    assert.equal(await line(payload({ channel: "D0BOB", channel_type: "im", user: "U0BOT", bot_id: "B0BOT", text: "x" })), null);
    assert.equal(await line(payload({ channel: "D0BOB", channel_type: "im", subtype: "message_changed" })), null);
  });

  test("a mention heard by both the app and the person has one dedupKey", async () => {
    const event = { channel: "C123", channel_type: "channel", user: "U0BOB", text: "<@U0ANNA> ping" };
    const asApp = payload(event, { asBot: true });
    const asPerson = payload(event);
    assert.equal(await line(asApp), await line(asPerson));
    assert.notEqual(asApp.event_id, asPerson.event_id);
    assert.equal(await dedupKey(asApp), await dedupKey(asPerson));
    assert.equal(await dedupKey(asApp), `T123:message:C123:${TS}`);
  });

  test("a mention of both the app and the person wakes the bot once, as app_mention", async () => {
    const event = { channel: "C123", channel_type: "channel", user: "U0BOB", text: "<@U0BOT> <@U0ANNA> look" };
    assert.equal(await line(payload(event)), null);
    assert.equal(await line(payload(event, { asBot: true })), null);
    const mention = payload({ ...event, type: "app_mention" }, { asBot: true });
    assert.equal(await line(mention), `app_mention channel=C123 ts=${TS} thread_ts=${TS} user=U0BOB: <@U0BOT> <@U0ANNA> look`);
  });

  test("without bot_user_id in the state a mention of both stays user_mention", async () => {
    const p = payload({ channel: "C789", channel_type: "channel", user: "U0BOB", text: "<@U0BOT> <@U0ANNA> look" }, { state: { user_id: "U0ANNA" } });
    assert.match(await line(p), /^user_mention /);
  });

  test("filter and extract share one definition of the kind", () => {
    const def = (expr) => expr.slice(0, expr.indexOf("; "));
    assert.equal(def(events.filter), def(events.extract));
  });

  test("a DM to the app wakes the bot as message, once", async () => {
    const event = { channel: "D0APP", channel_type: "im", user: "U0ANNA", text: "hello app" };
    const expected = `message channel=D0APP ts=${TS} thread_ts=${TS} user=U0ANNA: hello app`;
    assert.equal(await line(payload(event, { asBot: true })), expected);
    assert.equal(await line(payload(event)), expected);
    assert.equal(await dedupKey(payload(event, { asBot: true })), await dedupKey(payload(event)));
    assert.equal(await line(payload({ ...event, user: "U0BOB", channel: "D0BOBAPP" }, { asBot: true })), `message channel=D0BOBAPP ts=${TS} thread_ts=${TS} user=U0BOB: hello app`);
  });

  test("app_mention and reaction_added pass with their own keys", async () => {
    const mention = payload({ type: "app_mention", channel: "C123", user: "U0BOB", text: "<@U0BOT> help" }, { asBot: true });
    assert.equal(await line(mention), `app_mention channel=C123 ts=${TS} thread_ts=${TS} user=U0BOB: <@U0BOT> help`);
    assert.equal(await dedupKey(mention), `T123:app_mention:C123:${TS}`);
    const reaction = payload({ type: "reaction_added", ts: undefined, user: "U0BOB", reaction: "eyes", item: { type: "message", channel: "C123", ts: TS } }, { asBot: true });
    assert.equal(await line(reaction), `reaction_added channel=C123 ts=${TS} thread_ts=${TS} user=U0BOB: eyes`);
    assert.equal(await dedupKey(reaction), `T123:r:C123:${TS}:U0BOB:eyes`);
  });

  test("without the subscription state user events are dropped and app events still pass", async () => {
    const bare = { state: null };
    assert.equal(await line(payload({ channel: "D0BOB", channel_type: "im", user: "U0BOB", text: "hi" }, bare)), null);
    assert.equal(await line(payload({ channel: "C789", channel_type: "channel", user: "U0BOB", text: "<@U0ANNA>" }, bare)), null);
    assert.match(await line(payload({ type: "app_mention", channel: "C123", user: "U0BOB", text: "<@U0BOT>" }, { ...bare, asBot: true })), /^app_mention /);
    assert.match(await line(payload({ channel: "D0APP", channel_type: "im", user: "U0BOB", text: "hi app" }, { ...bare, asBot: true })), /^message /);
  });

  test("other Slack requests do not wake the bot", async () => {
    assert.equal(await line({ type: "url_verification", challenge: "x" }), null);
  });
});
