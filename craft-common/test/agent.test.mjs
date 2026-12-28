// The window of an application that only its own AI agent can drive (gui/agent.mjs), with the fakes of
// fake-agent-engine.mjs: what the bot does reaches the window once, and both sides know what the other one did.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { SIZE_ENCODINGS, InputFilter } from "../gui/rfb.mjs";
import { AGENT, EDITOR, HANDSHAKE, KEY, VIEWER, delay, running, socket, waitFor, withPlugin } from "./plugin.mjs";

const prepare = ({ work }) => {
  fs.writeFileSync(path.join(work, "a.txt"), "short");
  fs.writeFileSync(path.join(work, "long.txt"), "x".repeat(40_000));
};
const test = (name, run) => it(name, withPlugin({ gui: AGENT, prepare }, run));

// Calls the application has run, without those that only read its state.
const LOOKS = /^(core_session_show|core_investigation_show|native_cursor_show|core_evidence_export|core_evidence_import) /;
const calls = ({ state }) => (fs.existsSync(path.join(state, "home", "calls")) ? fs.readFileSync(path.join(state, "home", "calls"), "utf8") : "").split("\n").filter((line) => line && !LOOKS.test(line));
const count = (plugin, text) => calls(plugin).filter((line) => line.includes(text)).length;

const show = async (session) => (await session.call("core_investigation_show")).json.result;
const claims = async (session) => (await show(session)).hypotheses.map((h) => h.claim);
const inTheWindow = async (plugin) => (await plugin.person("core_investigation_show")).result;

// The person's input as the plugin sees it: through the picture.
async function touch(plugin) {
  const vnc = await socket(plugin, "vnc");
  vnc.send(Buffer.concat([HANDSHAKE, KEY]));
  await waitFor(() => fs.existsSync(path.join(plugin.state, "run", "vnc.received")) && fs.readFileSync(path.join(plugin.state, "run", "vnc.received")).length > HANDSHAKE.length + SIZE_ENCODINGS.length, "the key at the X server");
  return vnc;
}

describe("the document", () => {
  test("moves into the window and back, with evidence, notes, names and the cursor", async (plugin) => {
    const session = await plugin.session();
    await session.call("core_target_open", { path: "a.txt" });
    const evidence = (await session.call("core_text_read", { path: "a.txt" })).json;
    await session.call("core_brief_write", { question: "what is it" });
    await session.call("core_hypothesis_record", { claim: "first" });
    await session.call("core_finding_record", { statement: "text", evidence_ids: [evidence.id] });
    await session.call("native_name_set", { address: "0x1", name: "start" });
    await session.call("native_cursor_goto", { address: "0x1" });
    const before = await show(session);

    await plugin.open();
    const { revision, ...notes } = await inTheWindow(plugin);
    assert.deepEqual({ ...notes, revision: before.revision }, before);
    assert.equal((await plugin.person("core_evidence_show", { evidence_id: evidence.id })).result.records.length, 1);
    assert.equal((await plugin.person("native_name_show", { address: "0x1" })).result.name, "start");
    assert.equal((await plugin.person("native_cursor_show")).result.address, "0x1");
    assert.deepEqual((await session.call("core_evidence_show", { evidence_id: evidence.id })).json.result.records, [evidence]);

    await session.call("core_hypothesis_record", { claim: "second" });
    assert.deepEqual((await inTheWindow(plugin)).hypotheses.map((h) => h.claim), ["first", "second"]);
    const [pid] = running(plugin.dir, "fakecraft-cli");
    await plugin.close();
    assert.deepEqual(await claims(session), ["first", "second"]);
    assert.equal(running(plugin.dir, "fakecraft-cli")[0], pid, "the engine of the session has to stay");

    await plugin.open();
    assert.deepEqual((await inTheWindow(plugin)).hypotheses.map((h) => h.claim), ["first", "second"]);
  });

  test("is the same without a window as before", async (plugin) => {
    const session = await plugin.session();
    const { json } = await session.call("core_text_read", { path: "a.txt" });
    assert.deepEqual(json.result, { text: "short" });
    assert.deepEqual(plugin.processes(), []);
  });

  test("of a window without a session goes into a file in /work", async (plugin) => {
    await plugin.open();
    (await touch(plugin)).terminate();
    await plugin.person("core_unknown_add", { question: "why" });
    await plugin.close();
    const file = fs.readdirSync(plugin.work).find((name) => name.startsWith("investigation-window-"));
    assert.equal(JSON.parse(fs.readFileSync(path.join(plugin.work, file), "utf8")).unknowns[0].question, "why");
  });

  test("goes to a session that has none of its own", async (plugin) => {
    await plugin.open();
    (await touch(plugin)).terminate();
    await plugin.person("core_unknown_add", { question: "why" });
    const session = await plugin.session();
    await waitFor(async () => (await session.call("core_session_show")).json.result.unknowns === 1, "the unknown of the person");
  });
});

describe("calls of the bot", () => {
  test("run once each in a batch while the page goes away and comes back", async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    const page = [await socket(plugin, "status"), await touch(plugin)];
    const names = Array.from({ length: 10 }, (_, i) => `step ${i}.`);
    const batch = [];
    for (const [i, claim] of names.entries()) {
      batch.push(session.call("core_hypothesis_record", { claim }));
      if (i === 4) page.forEach((ws) => ws.terminate());
      await delay(20);
    }
    const answers = await Promise.all(batch);
    assert.ok(answers.every((a) => !a.error));
    for (const claim of names) assert.equal(count(plugin, claim), 1, claim);
    const back = await socket(plugin, "status");
    assert.equal(JSON.parse(await back.first).state, "open");
    const recorded = (await inTheWindow(plugin)).hypotheses;
    assert.deepEqual(await show(session).then((notes) => notes.hypotheses), recorded);
    // The ids the bot got are those of the window.
    answers.forEach((answer, i) => assert.equal(recorded.find((h) => h.id === answer.json.result.hypothesis_id).claim, names[i]));
    back.terminate();
  });

  test("go out once when the agent asks again", async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    await session.call("core_hypothesis_record", { claim: "once" });
    const pending = session.call("formats_wait", { ms: 800 });
    await waitFor(() => count(plugin, "formats_wait"), "the call in the window");
    // The connection broke and the same question comes once more: it lacks the call.
    const asked = plugin.person("again");
    const answer = await pending;
    assert.ok(answer.error);
    assert.match(answer.text, /not known whether formats_wait was done/);
    await asked;
    assert.equal(count(plugin, "formats_wait"), 1);
    assert.equal(count(plugin, "once"), 1);
    assert.deepEqual(await claims(session), ["once"]);
  });

  test("go on after a person pressed Stop, while the agent waits and in the middle of a call", async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    await plugin.person("stop");
    const first = await session.call("core_hypothesis_record", { claim: "after stop" });
    assert.ok(!first.error);
    assert.match(first.note, /pressed Stop/);

    const pending = session.call("formats_wait", { ms: 600 });
    await waitFor(() => count(plugin, "formats_wait"), "the call in the window");
    await plugin.person("stop");
    assert.deepEqual((await pending).json.result, { waited: 600 });
    assert.equal(count(plugin, "formats_wait"), 1);
    assert.equal(count(plugin, "after stop"), 1);
  });

  // The agent gets several seconds to answer, longer than what a call has in the other tests.
  it("say that nothing was done when the agent does not listen", withPlugin({ gui: AGENT, prepare, env: { CRAFT_CALL_TIMEOUT_MS: "60000" } }, async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    await plugin.person("deafen");
    const answer = await session.call("core_hypothesis_record", { claim: "not done" });
    assert.ok(answer.error);
    assert.match(answer.text, /does not take calls.*Nothing was done/);
    assert.equal(count(plugin, "not done"), 0);
    assert.deepEqual((await inTheWindow(plugin)).hypotheses, []);
  }));

  // The window is busy for longer than the 20 s that reading its state may take.
  it("that go on in the window after their time are taken over later", withPlugin({ gui: AGENT, prepare, env: { CRAFT_CALL_TIMEOUT_MS: "1000" } }, async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    assert.match((await session.call("core_brief_write", { question: "slow", ms: 24_000 })).text, /did not finish within 1 s/);
    const next = await session.call("core_session_show");
    assert.ok(next.error);
    assert.match(next.text, /does not answer.*Nothing was done/);
    await plugin.close();
    assert.equal((await show(session)).brief?.question, "slow");
    assert.equal(count(plugin, "slow"), 1);
  }));

  test("bring what a person wrote to the agent", async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    await plugin.person("stop");
    await plugin.person("type", "look at main");
    await plugin.person("send");
    const { note } = await session.call("core_session_show");
    assert.match(note, /A person wrote to you .*"look at main"/);
    assert.equal((await session.call("core_session_show")).note, "");
  });

  test("answer in full what the agent shortens", async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    const { json } = await session.call("core_text_read", { path: "long.txt" });
    assert.equal(json.result.text.length, 40_000);
    assert.equal(json.operation, "core_text_read");
  });

  test("write a file once", async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    const { json } = await session.call("core_report_write", { path: "report.md" });
    assert.equal(json.result.path, path.join(plugin.work, "report.md"));
    assert.equal(fs.readFileSync(path.join(plugin.work, "report.md"), "utf8"), "\n");
  });

  test("are refused for hidden tools and for files outside /work", async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    assert.match((await session.call("ui")).text, /ui is not available/);
    assert.match((await session.call("core_target_open", { path: "/etc/passwd" })).text, /outside/);
    assert.equal(count(plugin, "ui "), 0);
    assert.equal(count(plugin, "passwd"), 0);
  });

  test("give the error of the window and change nothing", async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    const answer = await session.call("core_target_open", { path: "missing.txt" });
    assert.ok(answer.error);
    assert.equal((await session.call("core_session_show")).json.result.targets.length, 0);
  });
});

describe("a person's change", () => {
  test("comes to the bot with its next call", async (plugin) => {
    const session = await plugin.session();
    await session.call("core_target_open", { path: "a.txt" });
    await plugin.open();
    assert.equal((await session.call("core_session_show")).changed, undefined);
    const vnc = await touch(plugin);
    await plugin.person("core_unknown_add", { question: "why" });
    const next = await session.call("core_session_show");
    assert.match(next.changed, /A person changed/);
    assert.equal(next.json.result.unknowns, 1);
    assert.equal((await session.call("core_session_show")).changed, undefined);
    vnc.terminate();
  });

  test("of a name comes along when the window closes", async (plugin) => {
    const session = await plugin.session();
    await session.call("core_target_open", { path: "a.txt" });
    await plugin.open();
    (await touch(plugin)).terminate();
    await plugin.person("native_name_set", { address: "0x2", name: "of_a_person" });
    await plugin.close();
    const answer = await session.call("native_name_show", { address: "0x2" });
    assert.equal(answer.json.result.name, "of_a_person");
    assert.match(answer.changed, /A person changed/);
    await plugin.open();
    assert.equal((await plugin.person("native_name_show", { address: "0x2" })).result.name, "of_a_person");
  });

  test("is refused to a viewer, and everything to somebody without the token", async (plugin) => {
    await plugin.open();
    assert.equal((await fetch(plugin.ui)).status, 401);
    await assert.rejects(socket(plugin, "vnc", {}), /401/);
    const vnc = await socket(plugin, "vnc", VIEWER);
    vnc.send(Buffer.concat([HANDSHAKE, KEY]));
    const received = path.join(plugin.state, "run", "vnc.received");
    await waitFor(() => fs.existsSync(received), "the handshake");
    await delay(200);
    assert.ok(!fs.readFileSync(received).includes(KEY));
    vnc.terminate();
  });
});

describe("the end of the application", () => {
  test("in the middle of a call leaves the session with everything before it", async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    await session.call("core_hypothesis_record", { claim: "kept" });
    const pending = session.call("formats_wait", { ms: 5_000 });
    await waitFor(() => count(plugin, "formats_wait"), "the call in the window");
    process.kill(plugin.appPid(), "SIGKILL");
    assert.match((await pending).text, /window ended during this call/);
    assert.deepEqual(await claims(session), ["kept"]);
    await plugin.reaches("error");
    await plugin.open();
    assert.deepEqual((await inTheWindow(plugin)).hypotheses.map((h) => h.claim), ["kept"]);
  });

  test("does not matter to the engine next to it, and the other way round", async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    await session.call("core_hypothesis_record", { claim: "kept" });
    process.kill(running(plugin.dir, "fakecraft-cli")[0], "SIGKILL");
    await waitFor(() => !running(plugin.dir, "fakecraft-cli").length, "the engine to end");
    assert.deepEqual(await claims(session), ["kept"]);
    await plugin.close();
    assert.deepEqual(await claims(session), ["kept"]);
  });

  it("of the engine next to it leaves none behind while the window cannot be read", withPlugin({ gui: AGENT, prepare, env: { CRAFT_CALL_TIMEOUT_MS: "60000" } }, async (plugin) => {
    const session = await plugin.session();
    await plugin.open();
    await session.call("core_hypothesis_record", { claim: "kept" });
    await plugin.person("deafen");
    process.kill(running(plugin.dir, "fakecraft-cli")[0], "SIGKILL");
    await waitFor(() => !running(plugin.dir, "fakecraft-cli").length, "the engine to end");
    for (let i = 0; i < 2; i++) {
      // The first call can come before the plugin knows that the engine ended, and then it is the window that refuses.
      const { text } = await session.call("core_session_show").catch((err) => ({ text: err.message }));
      assert.match(text, /does not take calls/);
      assert.deepEqual(running(plugin.dir, "fakecraft-cli"), []);
    }
  }));
});

it("a small screen gets a desktop the application fits into", () => {
  const resize = (width, height) => {
    const message = Buffer.alloc(24);
    message[0] = 251;
    for (const at of [2, 16]) {
      message.writeUInt16BE(width, at);
      message.writeUInt16BE(height, at + 2);
    }
    message[6] = 1;
    return message;
  };
  const filter = new InputFilter({ readOnly: false, onInput: () => {}, minSize: { width: 1_000, height: 560 } });
  filter.push(HANDSHAKE);
  assert.deepEqual(filter.push(resize(390, 780)), resize(1_000, 2_000));
  assert.deepEqual(filter.push(resize(1_600, 900)), resize(1_600, 900));
  const refusing = new InputFilter({ readOnly: false, onInput: () => {}, allowSize: (width) => width > 1_000 });
  refusing.push(HANDSHAKE);
  assert.equal(refusing.push(resize(390, 780)).length, 0);
  assert.deepEqual(refusing.push(resize(1_600, 900)), resize(1_600, 900));
});

it("a drag is never over between two pictures of the application", () => {
  const filter = new InputFilter({ readOnly: false, onInput: () => {} });
  filter.push(HANDSHAKE);
  const holds = (...events) => events.map(([buttons, x]) => (filter.push(Buffer.from([5, buttons, 0, x, 0, 10])), filter.hold));
  const [moving, down, first, second, up] = holds([0, 10], [1, 10], [1, 60], [1, 90], [0, 90]);
  assert.deepEqual([moving, down, second], [0, 0, 0]);
  assert.ok(first > 100 && first <= 120, `the first move waits ${first} ms`);
  assert.ok(up > first + 100 && up <= first + 120, `the button waits ${up} ms`);
  assert.deepEqual(holds([1, 90], [0, 90], [1, 90], [0, 92]), [0, 0, 0, 0], "a click is passed on at once");
});

it("nothing of the relay's address is logged", withPlugin({ gui: AGENT, prepare }, async (plugin) => {
  const session = await plugin.session();
  await plugin.open();
  await session.call("core_hypothesis_record", { claim: "private words" });
  const { url } = JSON.parse(fs.readFileSync(path.join(plugin.state, "home", "agent.json"), "utf8"));
  const secret = new URL(url).pathname.split("/")[1];
  assert.equal((await fetch(url.replace(secret, "0".repeat(48)) + "/models")).status, 401);
  assert.ok(!plugin.log().includes(secret) && !plugin.log().includes("private words"));
  assert.equal(spawnSync("stat", ["-c", "%a", path.join(plugin.state, "home", "agent.json")], { encoding: "utf8" }).stdout.trim(), "600");
}));
