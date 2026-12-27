// Tests of the plugin window (gui/) with server.mjs and a fake desktop (fake-desktop.mjs): no X server needed.
//
//   npm ci --prefix craft-common && npm ci --prefix craft-common/gui && node --test craft-common/test/window.test.mjs

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { renderBlocks } from "../blocks.mjs";
import { loadContract } from "../gui/contract.mjs";
import { personChanged, replaced, takeChange } from "../gui/documents.mjs";
import { InputFilter, SIZE_ENCODINGS } from "../gui/rfb.mjs";
import { COMMON, EDITOR, GUI, HANDSHAKE, KEY, TOKEN, UI_TOKEN, VIEWER, WEB, delay, running, socket, startPlugin, waitFor, withPlugin } from "./plugin.mjs";

const SOCKETS = ["/vnc", "/audio", "/status"];

describe("switching", () => {
  test("there and back: same session, path and file, work of both sides", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    const id = s.mcp.sessionId;
    const file = path.join(plugin.work, "p.fake");
    await s.call("add", { item: "saved" });
    await s.call("save", { path: file });
    await s.call("add", { item: "agent" });
    const saved = fs.readFileSync(file, "utf8");
    const { mtimeMs, ino } = fs.statSync(file);
    assert.deepEqual(plugin.processes(), [], "nothing of the window runs without it");

    await plugin.open();
    const shown = await s.inspect();
    assert.deepEqual([shown.items, shown.path, shown.dirty], [["saved", "agent"], file, true]);
    assert.equal(shown.pid, plugin.appPid(), "the agent works in the desktop application");
    await plugin.person("add", { item: "person" });
    const seen = await s.call("inspect");
    assert.match(seen.changed, /A person changed the project/);
    assert.equal(seen.note, "", "not told twice");
    assert.equal((await s.call("inspect")).changed, undefined, "told once");
    await s.call("add", { item: "agent in window" });

    await plugin.close();
    const back = await s.inspect();
    assert.deepEqual([back.items, back.path, back.dirty], [["saved", "agent", "person", "agent in window"], file, true]);
    assert.equal(s.mcp.sessionId, id);
    assert.equal(fs.readFileSync(file, "utf8"), saved, "the saved file is as it was");
    assert.deepEqual([fs.statSync(file).mtimeMs, fs.statSync(file).ino], [mtimeMs, ino]);
    assert.deepEqual(fs.readdirSync(plugin.work), ["p.fake"]);
    await s.call("save");
    assert.equal((await s.inspect()).dirty, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).items, back.items, "saving goes to the same path");
  }));

  test("a saved project opens as saved, an unsaved one keeps having no path", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    let shown = await s.inspect();
    assert.deepEqual([shown.items, shown.path, shown.dirty], [["a"], null, true]);
    await plugin.close();
    shown = await s.inspect();
    assert.deepEqual([shown.items, shown.path, shown.name, shown.dirty], [["a"], null, "Untitled", true]);
    await s.call("save", { path: path.join(plugin.work, "a.fake") });
    await plugin.open();
    assert.equal((await s.inspect()).dirty, false);
    await plugin.close();
    assert.equal((await s.inspect()).dirty, false);
  }));

  test("an untouched project stays empty", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    assert.equal((await s.inspect()).revision, 1);
    await plugin.close();
    assert.equal((await s.inspect()).revision, 1);
  }));

  test("a project the person saved outside /work continues without a path", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    await plugin.person("add", { item: "x" });
    await plugin.person("save", { path: path.join(plugin.dir, "elsewhere.fake") });
    await plugin.close();
    const seen = await s.call("inspect");
    assert.deepEqual([seen.json.items, seen.json.path], [["x"], null]);
    assert.equal(seen.json.dirty, true);
    assert.match(seen.note, /outside/);
  }));

  for (const wait of [true, false]) {
    test(`a running export ${wait ? "in a call" : "in the background"} finishes before the switch`, withPlugin({}, async (plugin) => {
      const s = await plugin.session();
      await s.call("add", { item: "a" });
      const out = path.join(plugin.work, "out.fake");
      const engine = (await s.inspect()).pid;
      const exported = s.call("export", { path: out, ms: 1_500, wait });
      await delay(200);
      await plugin.post("open");
      assert.equal((await s.inspect()).pid, engine, "the agent can work while the switch waits");
      await exported;
      await plugin.open();
      assert.ok(fs.existsSync(out));
      assert.notEqual((await s.inspect()).pid, engine);
    }));
  }

  test("a quick open and close ends closed", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.post("open");
    await plugin.post("close");
    await waitFor(() => /window closed/.test(plugin.log()) && !plugin.processes().length, "the window to close");
    assert.deepEqual((await s.inspect()).items, ["a"]);
  }));

  test("an open right after a close opens again", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    // A connection that does not end by itself keeps the page closing for its whole grace time.
    const { hostname, port } = new URL(plugin.ui);
    const slow = net.connect(Number(port), hostname).on("error", () => {});
    slow.write("GET / HTTP/1.1\r\n");
    await delay(100);
    await plugin.post("close");
    await waitFor(() => /window closed/.test(plugin.log()), "the page to start closing");
    await plugin.post("open");
    await waitFor(() => plugin.log().split("window open\n").length === 3, "the window to open again");
    assert.equal((await s.inspect()).pid, plugin.appPid());
    assert.equal((await fetch(plugin.ui, { headers: TOKEN })).status, 200);
    slow.destroy();
  }));

  test("a window nobody looks at closes whole and can be opened again", withPlugin({ env: { SESSION_IDLE_MINUTES: "0.05" } }, async (plugin) => {
    await plugin.open();
    await waitFor(() => /window closed/.test(plugin.log()) && !plugin.processes().length, "the window to close", 15_000);
    await waitFor(() => fetch(plugin.ui, { headers: TOKEN }).then(() => false, () => true), "the page to stop");
    await plugin.post("open");
    await waitFor(() => plugin.log().split("window open\n").length === 3, "the window to open again");
  }));

  test("when the application does not start, the agent goes on", withPlugin({ prepare: ({ dir }) => fs.rmSync(path.join(dir, "bin", "fakecraft")) }, async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.post("open");
    await waitFor(() => /window failed/.test(plugin.log()), "the failure");
    assert.deepEqual((await s.inspect()).items, ["a"]);
    const ws = await socket(plugin, "status");
    assert.equal(JSON.parse(await ws.first).state, "failed");
    ws.terminate();
    const { state, error } = await plugin.uiState();
    assert.equal(state, "error");
    assert.match(error, /fakecraft did not start/);
    await plugin.close();
    assert.equal((await plugin.uiState()).error, undefined);
  }));
});

describe("crash", () => {
  test("of the application: the session continues with the last copy", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    const file = path.join(plugin.work, "p.fake");
    await s.call("save", { path: file });
    await plugin.open();
    await s.call("add", { item: "agent" });
    await delay(3_000);
    const call = s.call("export", { path: path.join(plugin.work, "x.fake"), ms: 5_000, wait: true });
    await delay(200);
    process.kill(plugin.appPid(), "SIGKILL");
    const lost = await call;
    assert.ok(lost.error);
    assert.match(lost.text, /window ended during this call/);
    assert.match(lost.text, /copy taken \d+ s earlier/);
    const back = await s.inspect();
    assert.deepEqual([back.items, back.path], [["agent"], file]);
    await waitFor(() => !plugin.processes().length, "the display to stop");
    assert.match(plugin.log(), /window lost: fakecraft ended \(SIGKILL\)/);
    await plugin.open();
    assert.deepEqual((await s.inspect()).items, ["agent"], "it can be opened again");
  }));

  test("during input without a pause: a copy was taken all the same", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    const vnc = await socket(plugin, "vnc");
    vnc.send(HANDSHAKE);
    await plugin.person("add", { item: "person" });
    for (const end = Date.now() + 12_000; Date.now() < end; await delay(200)) vnc.send(KEY);
    process.kill(plugin.appPid(), "SIGKILL");
    await waitFor(() => /window crashed/.test(plugin.log()), "the crash");
    assert.deepEqual((await s.inspect()).items, ["person"]);
    vnc.terminate();
  }));

  const swapped = ({ work, state }) => {
    fs.writeFileSync(path.join(work, "p.fake"), "moved state");
    fs.writeFileSync(path.join(work, "p.fake.workmux-1"), "original");
    fs.writeFileSync(path.join(state, "swap.json"), JSON.stringify({ target: path.join(work, "p.fake"), backup: path.join(work, "p.fake.workmux-1"), existed: true }));
  };
  test("of the plugin in the middle of a switch: the original file returns", withPlugin({ prepare: swapped }, async (plugin) => {
    assert.equal(fs.readFileSync(path.join(plugin.work, "p.fake"), "utf8"), "original");
    assert.deepEqual(fs.readdirSync(plugin.work), ["p.fake"]);
  }));

  for (const [what, text] of [["cut off", '{"target":"/wo'], ["without paths", "{}"], ["that is no object", "null"]]) {
    test(`a journal ${what} does not stop the plugin`, withPlugin({ prepare: ({ state }) => fs.writeFileSync(path.join(state, "swap.json"), text) }, async (plugin) => {
      assert.match(plugin.log(), /ignoring .*swap\.json/);
      assert.deepEqual(fs.readdirSync(plugin.state), ["swap.json.broken"]);
      await plugin.open();
    }));
  }

  test("shows as an error, and open starts the application again", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    process.kill(plugin.appPid(), "SIGKILL");
    const { error } = await plugin.reaches("error");
    assert.match(error, /FakeCraft ended \(fakecraft ended \(SIGKILL\)\)/);
    assert.equal((await (await plugin.post("open")).json()).state, "opening");
    await plugin.reaches("open");
    assert.deepEqual((await s.inspect()).items, ["a"]);
  }));

  test("an open during the recovery is not lost", withPlugin({ env: { FAKECRAFT_START_MS: "1000" } }, async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    process.kill(plugin.appPid(), "SIGKILL");
    await waitFor(() => /window lost/.test(plugin.log()), "the crash");
    assert.equal((await plugin.uiState()).state, "error");
    await plugin.post("open");
    assert.equal((await plugin.uiState()).state, "opening");
    await plugin.reaches("open");
    assert.equal((await s.inspect()).pid, plugin.appPid());
  }));

  // The slow start of the headless engine leaves time to end the application after its project was taken over.
  const slowEngine = { env: { FAKECRAFT_START_MS: "1500" } };
  const killDuringHandOver = async (plugin, act) => {
    const engines = running(plugin.dir, "fakecraft-cli").length;
    await act();
    await waitFor(() => running(plugin.dir, "fakecraft-cli").length > engines, "the headless engine to start", 25_000);
    process.kill(plugin.appPid(), "SIGKILL");
  };

  test("during a close: the session goes on with everything", withPlugin(slowEngine, async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    await plugin.person("add", { item: "person" });
    await killDuringHandOver(plugin, () => plugin.post("close"));
    await plugin.reaches("closed");
    const seen = await s.call("inspect");
    assert.deepEqual([seen.json.items, seen.note], [["a", "person"], ""]);
    assert.match(seen.changed, /A person changed the project/);
    await plugin.open();
    assert.equal((await s.inspect()).pid, plugin.appPid());
  }));

  test("while the window moves to another session: both go on and the window opens", withPlugin(slowEngine, async (plugin) => {
    const [a, b] = [await plugin.session(), await plugin.session()];
    await b.call("add", { item: "b" });
    await a.call("add", { item: "a" });
    await plugin.open();
    await killDuringHandOver(plugin, () => b.inspect());
    await plugin.reaches("open");
    const [inA, inB] = [await a.inspect(), await b.inspect()];
    assert.deepEqual([inA.items, inB.items], [["a"], ["b"]]);
    assert.equal(inB.pid, plugin.appPid());
  }));
});

describe("person and agent", () => {
  test("dialogs hold the agent out with a message", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    await plugin.person("file dialog");
    await waitFor(() => running(plugin.dir, "zenity").length, "the dialog");
    let refused = await s.call("add", { item: "a" });
    assert.ok(refused.error);
    assert.match(refused.text, /dialog open in the FakeCraft window \(a file dialog\)/);
    process.kill(running(plugin.dir, "zenity")[0]);
    await waitFor(() => !running(plugin.dir, "zenity").length, "the end of the dialog");
    await plugin.person("question");
    refused = await s.call("add", { item: "a" });
    assert.match(refused.text, /\(quit\)/);
    await plugin.close();
    assert.deepEqual((await s.inspect()).items, []);
  }));

  test("the agent cannot discard a person's unsaved work", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await s.call("save", { path: path.join(plugin.work, "p.fake") });
    await plugin.open();
    await plugin.person("add", { item: "person" });
    const opened = await s.call("open", { path: path.join(plugin.work, "p.fake") });
    assert.ok(opened.error);
    assert.match(opened.text, /it was cancelled/);
    const batch = await s.call("new_project", { steps: [{ id: "newProject" }] });
    assert.ok(batch.error);
    assert.match(batch.text, /unsaved work of a person/);
    assert.deepEqual((await s.inspect()).items, ["person"]);
    await s.call("save");
    assert.equal((await s.call("new_project", { id: "newProject" })).error, false);
  }));
});

describe("another project opened by a person", () => {
  const plain = /^A person changed the project/;
  // A session with the project "Untitled" in p.fake, shown in the window.
  const opened = async (plugin) => {
    const s = await plugin.session();
    const file = path.join(plugin.work, "p.fake");
    await s.call("add", { item: "a" });
    await s.call("save", { path: file });
    await plugin.open();
    return { s, file };
  };
  const other = (plugin) => {
    const file = path.join(plugin.work, "other.fake");
    fs.writeFileSync(file, JSON.stringify({ items: ["o"], name: "Other" }));
    return file;
  };
  const was = (from, to) => (text) => assert.ok(text?.startsWith(`The project open in the FakeCraft window was ${from}, now it is ${to}.`), text);

  test("without a file: name and path of both, once", withPlugin({}, async (plugin) => {
    const { s, file } = await opened(plugin);
    await plugin.person("open_demo");
    const seen = await s.call("inspect");
    was(`"Untitled" ("${file}")`, '"Demo" (not saved to a file)')(seen.changed);
    assert.equal((await s.call("inspect")).changed, undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).items, ["a"]);
  }));

  test("from a file, after more than one exchange", withPlugin({}, async (plugin) => {
    const { s, file } = await opened(plugin);
    await plugin.person("open_demo");
    await delay(300);
    await plugin.person("open", { path: other(plugin) });
    was(`"Untitled" ("${file}")`, `"Other" ("${other(plugin)}")`)((await s.call("inspect")).changed);
  }));

  for (const [what, end] of [
    ["a close", (plugin) => plugin.close()],
    ["a crash", async (plugin) => {
      // The next copy is taken after input or a call.
      const vnc = await socket(plugin, "vnc");
      vnc.send(Buffer.concat([HANDSHAKE, KEY]));
      await delay(3_000);
      vnc.terminate();
      process.kill(plugin.appPid(), "SIGKILL");
      await plugin.reaches("error");
    }],
  ]) {
    test(`told after ${what} of the window`, withPlugin({}, async (plugin) => {
      const { s, file } = await opened(plugin);
      await plugin.person("open_demo");
      await end(plugin);
      const seen = await s.call("inspect");
      was(`"Untitled" ("${file}")`, '"Demo" (not saved to a file)')(seen.changed);
      assert.deepEqual([seen.json.items, seen.json.path], [["demo"], null]);
      assert.equal((await s.call("inspect")).changed, undefined);
    }));
  }

  test("an empty one in place of unsaved work", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    await plugin.person("new_project");
    was('"Untitled" (not saved to a file)', '"Untitled" (not saved to a file)')((await s.call("inspect")).changed);
  }));

  test("during a call of the agent", withPlugin({}, async (plugin) => {
    const { s, file } = await opened(plugin);
    const vnc = await socket(plugin, "vnc");
    vnc.send(HANDSHAKE);
    // Takes a while and names neither a file nor a command that opens a project.
    const call = s.call("batch", { steps: [{ id: "wait", params: { ms: 1_000 } }] });
    await delay(400);
    vnc.send(KEY);
    await plugin.person("open_demo");
    was(`"Untitled" ("${file}")`, '"Demo" (not saved to a file)')((await call).changed);
    vnc.terminate();
  }));

  test("during an export that waits, which names a file", withPlugin({}, async (plugin) => {
    const { s, file } = await opened(plugin);
    const vnc = await socket(plugin, "vnc");
    vnc.send(HANDSHAKE);
    const call = s.call("export", { path: path.join(plugin.work, "out.mp4"), wait: true, ms: 1_000 });
    await delay(400);
    vnc.send(KEY);
    await plugin.person("open_demo");
    was(`"Untitled" ("${file}")`, '"Demo" (not saved to a file)')((await call).changed);
    assert.equal((await s.call("inspect")).changed, undefined);
    vnc.terminate();
  }));

  test("while calls of the agent overlap: once, unless one of them opens it", withPlugin({}, async (plugin) => {
    const { s, file } = await opened(plugin);
    const vnc = await socket(plugin, "vnc");
    vnc.send(HANDSHAKE);
    const wait = () => s.call("batch", { steps: [{ id: "wait", params: { ms: 1_500 } }] });
    let long = wait();
    await delay(400);
    vnc.send(KEY);
    await plugin.person("open_demo");
    was(`"Untitled" ("${file}")`, '"Demo" (not saved to a file)')((await s.call("inspect")).changed);
    assert.equal((await long).changed, undefined);

    long = wait();
    await delay(400);
    vnc.send(KEY);
    await delay(100);
    assert.equal((await s.call("open", { path: other(plugin) })).changed, undefined);
    assert.equal((await long).changed, undefined);
    assert.equal((await s.call("inspect")).changed, undefined);
    vnc.terminate();
  }));

  test("right before calls that overlap: once", withPlugin({}, async (plugin) => {
    const { s, file } = await opened(plugin);
    const once = (answers) => {
      const told = answers.map((a) => a.changed).filter(Boolean);
      assert.equal(told.length, 1, JSON.stringify(told));
      was(`"Untitled" ("${file}")`, '"Demo" (not saved to a file)')(told[0]);
    };
    const vnc = await socket(plugin, "vnc");
    vnc.send(Buffer.concat([HANDSHAKE, KEY]));
    await plugin.person("open_demo");
    await delay(300);
    once(await Promise.all([s.call("inspect"), s.call("inspect")]));
    assert.equal((await s.call("inspect")).changed, undefined);

    // The click comes before the calls, the project only while they run.
    await s.call("open", { path: file });
    const wait = () => s.call("batch", { steps: [{ id: "wait", params: { ms: 1_000 } }] });
    vnc.send(KEY);
    await delay(100);
    const calls = [wait(), wait()];
    await delay(400);
    await plugin.person("open_demo");
    once(await Promise.all(calls));
    assert.equal((await s.call("inspect")).changed, undefined);
    vnc.terminate();
  }));

  test("a crash during an export does not lose it", withPlugin({}, async (plugin) => {
    const { s, file } = await opened(plugin);
    const vnc = await socket(plugin, "vnc");
    vnc.send(HANDSHAKE);
    const call = s.call("export", { path: path.join(plugin.work, "out.mp4"), wait: true, ms: 8_000 });
    await delay(400);
    vnc.send(KEY);
    await plugin.person("open_demo");
    await delay(3_000);
    vnc.terminate();
    process.kill(plugin.appPid(), "SIGKILL");
    const seen = await call;
    assert.match(seen.text, /ended during this call/);
    was(`"Untitled" ("${file}")`, '"Demo" (not saved to a file)')(seen.changed);
  }));

  test("saving under another name and the agent's own steps are none", withPlugin({}, async (plugin) => {
    const { s, file } = await opened(plugin);
    await plugin.person("save", { path: path.join(plugin.work, "renamed.fake") });
    assert.match((await s.call("inspect")).changed, plain);
    await plugin.person("add", { item: "b" });
    assert.match((await s.call("inspect")).changed, plain);
    await s.call("save");
    for (const [name, args] of [["open", { path: file }], ["new_project", { id: "newProject" }], ["open", { path: other(plugin) }]]) {
      assert.equal((await s.call(name, args)).changed, undefined, name);
      assert.equal((await s.call("inspect")).changed, undefined, name);
    }
  }));

  test("how it is told apart and described", () => {
    const a = { name: "a", path: "/work/a.fake", revision: 5, dirty: true };
    assert.equal(replaced(a, { ...a, name: "b", path: "/work/b.fake", dirty: false }), false, "saved as");
    assert.equal(replaced({ ...a, name: "stored" }, { ...a, revision: 6 }), false, "saved again, now named after its file");
    assert.equal(replaced({ ...a, path: null }, { ...a, path: null, revision: 6 }), false, "edited");
    assert.equal(replaced({ ...a, path: null, dirty: false }, { ...a, path: null, revision: 6, dirty: false }), false, "edited and undone");

    const link = {};
    assert.equal(takeChange(link, "X"), null);
    const long = { ...a, name: `"${"n".repeat(500)}`, path: null, draft: "/work/a-window.fake" };
    personChanged(link, long, { ...a, name: "two\nlines", path: null }, true);
    const text = takeChange(link, "X");
    assert.ok(text.includes(`was "\\"${"n".repeat(99)}…" (not saved, kept in "/work/a-window.fake"), now it is "two\\nlines" (not saved to a file).`), text);
    // There and back again.
    personChanged(link, a, long, true);
    personChanged(link, long, a, true);
    assert.match(takeChange(link, "X"), plain);
    assert.equal(takeChange(link, "X"), null);
  });
});

describe("sessions", () => {
  test("the window moves to the session that works, but not away from a person", withPlugin({}, async (plugin) => {
    const [a, b] = [await plugin.session(), await plugin.session()];
    await a.call("add", { item: "a" });
    await b.call("add", { item: "b" });
    await a.call("add", { item: "a2" });
    await plugin.open();
    assert.equal((await a.inspect()).pid, plugin.appPid(), "opens with the session active last");
    await waitFor(async () => (await b.inspect()).pid === plugin.appPid(), "the window to move", 25_000);
    assert.deepEqual([(await b.inspect()).items, (await a.inspect()).items], [["b"], ["a", "a2"]]);

    const vnc = await socket(plugin, "vnc");
    vnc.send(Buffer.concat([HANDSHAKE, KEY]));
    for (let i = 0; i < 16; i++) {
      await a.inspect();
      await delay(1_000);
    }
    assert.notEqual((await a.inspect()).pid, plugin.appPid(), "stays with the person");
    vnc.terminate();
  }));

  test("a window without a session is taken over by the first one", withPlugin({}, async (plugin) => {
    await plugin.open();
    await plugin.person("add", { item: "person" });
    const s = await plugin.session();
    const seen = await waitFor(async () => {
      const r = await s.call("inspect");
      return r.json.pid === plugin.appPid() && r;
    }, "the session to take the window");
    assert.deepEqual(seen.json.items, ["person"]);
    await plugin.close();
    assert.deepEqual((await s.inspect()).items, ["person"]);
  }));

  for (const [what, act] of [
    ["a close", (plugin) => plugin.post("close")],
    ["a crash", (plugin) => process.kill(plugin.appPid(), "SIGKILL")],
  ]) {
    test(`${what} while a session with its own project is offered the window is not lost`, withPlugin({}, async (plugin) => {
      const [s, first] = [await plugin.session(), await plugin.session()];
      await s.call("add", { item: "own" });
      await first.call("add", { item: "a" });
      await plugin.open();
      const vnc = await socket(plugin, "vnc");
      vnc.send(Buffer.concat([HANDSHAKE, KEY]));
      await delay(200);
      await fetch(`${plugin.url}/mcp`, { method: "DELETE", headers: { "mcp-session-id": first.mcp.sessionId } });
      // The window has no session now and asks the other one. Its slow answer leaves time for `act`; then the person at
      // the window keeps it from moving, which ends the loop.
      fs.writeFileSync(path.join(plugin.dir, "slow-jobs"), "");
      await plugin.post("open");
      await delay(300);
      await act(plugin);
      await waitFor(() => !plugin.processes().length, "the rest of the window to stop");
      await plugin.reaches(what === "a close" ? "closed" : "error");
      assert.deepEqual((await s.inspect()).items, ["own"]);
      vnc.terminate();
    }));
  }

  test("a window that cannot say whether an export runs stays with its session", withPlugin({}, async (plugin) => {
    const [a, b] = [await plugin.session(), await plugin.session()];
    await b.call("add", { item: "b" });
    await a.call("add", { item: "a" });
    await plugin.open();
    const pid = plugin.appPid();
    fs.writeFileSync(path.join(plugin.state, "home", "no-jobs"), "");
    await waitFor(async () => (await b.inspect()) && /cannot move the window to another session: jobs: jobs failed/.test(plugin.log()), "the refused move", 25_000);
    const shown = await a.inspect();
    assert.deepEqual([shown.items, shown.pid], [["a"], pid]);
    assert.equal((await plugin.uiState()).state, "open");
  }));

  test("a session that ends while the window asks it leaves the window alone", withPlugin({}, async (plugin) => {
    // The headless engine answers `jobs` slowly, so the session ends in the middle of that question.
    fs.writeFileSync(path.join(plugin.dir, "slow-jobs"), "");
    const end = async (s) => {
      await delay(500);
      await fetch(`${plugin.url}/mcp`, { method: "DELETE", headers: { "mcp-session-id": s.mcp.sessionId } });
    };
    const first = await plugin.session();
    await plugin.post("open");
    await end(first);
    await waitFor(() => /window open\n/.test(plugin.log()), "the window to open without the session");
    const pid = plugin.appPid();

    await end(await plugin.session());
    const s = await plugin.session();
    await waitFor(async () => (await s.inspect()).pid === pid, "the next session to take the window");
    assert.equal(plugin.appPid(), pid, "the same window");
    assert.doesNotMatch(plugin.log(), /window (failed|closing)/);
  }));

  test("work without a session stays as a file in /work", withPlugin({}, async (plugin) => {
    await plugin.open();
    await plugin.person("add", { item: "person" });
    await plugin.close();
    const [file] = fs.readdirSync(plugin.work);
    assert.match(file, /^Untitled-window-\d{8}-\d{6}\.fake$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plugin.work, file))).items, ["person"]);
  }));

  test("the window outlives its session and is not evicted", withPlugin({ env: { MAX_SESSIONS: "2" } }, async (plugin) => {
    const a = await plugin.session();
    await a.call("add", { item: "a" });
    await plugin.open();
    const b = await plugin.session();
    const c = await plugin.session();
    assert.deepEqual((await a.inspect()).items, ["a"]);
    assert.deepEqual((await c.inspect()).items, []);
    assert.equal((await fetch(`${plugin.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": b.mcp.sessionId }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status, 404);
  }));
});

describe("access", () => {
  let plugin;
  before(async () => {
    plugin = await startPlugin();
    await plugin.open();
  });
  after(() => plugin.stop());

  test("the page needs the token", async () => {
    for (const headers of [{}, { "x-workmux-ui-token": "wrong" }, { "x-workmux-ui-token": "" }]) assert.equal((await fetch(plugin.ui, { headers })).status, 401);
    const page = await fetch(plugin.ui, { headers: TOKEN });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /window\.js/);
    assert.equal((await fetch(`${plugin.ui}/novnc/core/rfb.js`, { headers: TOKEN })).status, 200);
    // fetch() would normalize the path.
    const status = await new Promise((resolve) => http.get(`${plugin.ui}/`, { path: "/novnc/core/../../../manager.mjs", headers: TOKEN }, (res) => resolve(res.resume().statusCode)));
    assert.equal(status, 404);
  });

  test("the WebSockets need the token", async () => {
    for (const name of ["vnc", "audio", "status"]) {
      await assert.rejects(socket(plugin, name, {}), /HTTP 401/);
      await assert.rejects(socket(plugin, name, { "x-workmux-ui-token": "wrong" }), /HTTP 401/);
    }
    await assert.rejects(socket(plugin, "other"), /HTTP 404/);
  });

  test("the calls on the MCP port need the token and the right method", async () => {
    const url = `${plugin.url}/workmux/ui`;
    for (const headers of [{}, { "x-workmux-ui-token": "wrong" }, { "x-workmux-ui-token": "" }]) {
      assert.equal((await fetch(url, { headers })).status, 401);
      for (const action of ["open", "close"]) assert.equal((await plugin.post(action, headers)).status, 401);
    }
    assert.equal((await fetch(`${url}/open`, { headers: TOKEN })).status, 405);
    assert.equal((await fetch(url, { method: "POST", headers: TOKEN })).status, 405);
    assert.equal((await plugin.uiState()).state, "open");
  });

  test("without a token in the environment nobody gets in", withPlugin({ env: { WORKMUX_UI_TOKEN: "" } }, async (closed) => {
    for (const headers of [{}, { "x-workmux-ui-token": "" }, TOKEN]) assert.equal((await closed.post("open", headers)).status, 401);
    assert.deepEqual(closed.processes(), []);
    const none = loadContract({});
    for (const value of [undefined, "undefined", ""]) assert.equal(none.allows({ headers: { "x-workmux-ui-token": value } }), false);
  }));

  test("the token stays in the plugin", async () => {
    // The fake processes end when they find it in their environment (fake-desktop.mjs).
    const env = { WORKMUX_UI_TOKEN: "t" };
    loadContract(env);
    assert.deepEqual(env, {});
    assert.ok(!plugin.log().includes(UI_TOKEN));
  });

  test("a request line without a valid path is refused", async () => {
    const { hostname, port } = new URL(plugin.ui);
    const status = (headers) =>
      new Promise((resolve, reject) => {
        const req = http.get({ hostname, port, path: "//", headers }, (res) => resolve(res.resume().statusCode));
        req.on("error", reject);
      });
    assert.equal(await status(TOKEN), 400);
    assert.equal(await status({ ...TOKEN, connection: "Upgrade", upgrade: "websocket" }), 400);
    assert.equal((await fetch(plugin.ui, { headers: TOKEN })).status, 200, "the plugin goes on");
  });

  test("only the full role sends input", async () => {
    const received = path.join(plugin.state, "run", "vnc.received");
    for (const [headers, passes] of [[TOKEN, false], [VIEWER, false], [{ ...TOKEN, "x-workmux-ui-role": "edit" }, false], [EDITOR, true]]) {
      fs.rmSync(received, { force: true });
      const vnc = await socket(plugin, "vnc", headers);
      vnc.send(HANDSHAKE);
      for (const byte of KEY) vnc.send(Buffer.from([byte]));
      const request = Buffer.from([3, 0, 0, 0, 0, 0, 0, 1, 0, 1]);
      vnc.send(request);
      const expected = Buffer.concat([HANDSHAKE, SIZE_ENCODINGS, ...(passes ? [KEY] : []), request]);
      await waitFor(() => fs.existsSync(received) && fs.statSync(received).size >= expected.length, "the messages");
      assert.deepEqual(fs.readFileSync(received), expected);
      vnc.terminate();
    }
  });

  test("sound arrives while somebody listens", async () => {
    const ws = await socket(plugin, "audio", TOKEN);
    const data = await ws.first;
    assert.ok(data.length > 0 && data.length % 4 === 0);
    assert.equal(running(plugin.dir, "parec").length, 1);
    ws.terminate();
    await waitFor(() => !running(plugin.dir, "parec").length, "the recording to stop");
  });
});

describe("state for WorkMux", () => {
  test("through a whole cycle", withPlugin({}, async (plugin) => {
    assert.deepEqual(await plugin.uiState(), { state: "closed", files: [], webSocketPaths: SOCKETS });
    const opening = await (await plugin.post("open")).json();
    assert.deepEqual(opening, { state: "opening", files: [], webSocketPaths: SOCKETS });
    await plugin.reaches("open");
    assert.equal((await (await plugin.post("close")).json()).state, "closed");
    assert.equal((await (await plugin.post("open")).json()).state, "opening", "a close on its way turns around");
    await plugin.reaches("open");
    await plugin.close();
    assert.equal((await plugin.uiState()).state, "closed");
  }));

  // A person who has pressed a key; their steps then come through plugin.person().
  const enter = async (plugin) => {
    const vnc = await socket(plugin, "vnc");
    vnc.send(Buffer.concat([HANDSHAKE, KEY]));
    await delay(200);
    vnc.terminate();
  };

  test("files a person saved, not the agent's", withPlugin({}, async (plugin) => {
    const inWork = (name) => path.join(plugin.work, name);
    const s = await plugin.session();
    await s.call("add", { item: "agent" });
    await s.call("save", { path: inWork("p.fake") });
    await plugin.open();
    await enter(plugin);
    await s.call("save");
    await s.call("write", { path: inWork("agent.txt") });
    await s.call("export", { path: inWork("background.fake"), ms: 1_500 });
    // An upload belongs to root in the container, here the test runs as root.
    fs.writeFileSync(inWork("upload.bin"), "x");
    fs.chownSync(inWork("upload.bin"), 12345, 12345);
    fs.symlinkSync("/etc/passwd", inWork("link"));
    await delay(4_000);
    let answer = await plugin.uiState();
    assert.deepEqual(answer.files.map((f) => f.path).sort(), ["agent.txt", "background.fake", "p.fake", "upload.bin"]);
    assert.deepEqual([answer.humanChangedAt, ...answer.files.map((f) => f.humanChangedAt)], Array(5).fill(undefined));
    assert.ok(!fs.existsSync(inWork(".workmux-window.json")));

    await plugin.person("add", { item: "person" });
    assert.equal((await plugin.uiState()).humanChangedAt, undefined, "not saved yet");
    await plugin.person("save");
    await waitFor(() => plugin.file("p.fake").then((f) => f.humanChangedAt), "the saved file");
    fs.mkdirSync(inWork("sub"));
    await plugin.person("write", { path: inWork("sub/person.txt") });
    await waitFor(() => plugin.file("sub/person.txt").then((f) => f?.humanChangedAt), "the other file");
    answer = await plugin.uiState();
    const changed = answer.files.filter((f) => f.humanChangedAt);
    assert.deepEqual(changed.map((f) => f.path), ["sub/person.txt", "p.fake"], "the newest first");
    assert.equal(answer.humanChangedAt, changed[0].humanChangedAt);
    assert.equal(changed[1].size, fs.statSync(inWork("p.fake")).size);
    assert.equal(changed[1].modifiedAt, fs.statSync(inWork("p.fake")).mtime.toISOString());

    // Written right before the close, and the switch itself moves p.fake there and back.
    await s.call("add", { item: "unsaved" });
    await delay(50);
    await plugin.person("write", { path: inWork("last.txt") });
    await plugin.close();
    await delay(2_100);
    assert.ok((await plugin.file("last.txt")).humanChangedAt);
    assert.equal((await plugin.file("p.fake")).humanChangedAt, changed[1].humanChangedAt);
    fs.rmSync(inWork("last.txt"));
    await waitFor(async () => (await plugin.uiState()).humanChangedAt === answer.humanChangedAt, "the deleted file to go");
  }));

  test("a person's unsaved work that the agent saves", withPlugin({}, async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    await enter(plugin);
    await plugin.person("add", { item: "person" });
    await s.call("save", { path: path.join(plugin.work, "in-window.fake") });
    assert.ok((await waitFor(() => plugin.file("in-window.fake"), "the file")).humanChangedAt);
    await plugin.person("add", { item: "more" });
    await plugin.close();
    await s.call("save", { path: path.join(plugin.work, "after.fake") });
    assert.ok((await waitFor(() => plugin.file("after.fake"), "the file")).humanChangedAt);
    await s.call("save", { path: path.join(plugin.work, "agent.fake") });
    assert.equal((await waitFor(() => plugin.file("agent.fake"), "the file")).humanChangedAt, undefined);
  }));

  const remembered = "2026-01-02T03:04:05.000Z";
  const stateFile = (text) => ({ work }) => {
    fs.writeFileSync(path.join(work, "p.fake"), "{}");
    fs.writeFileSync(path.join(work, ".workmux-window.json"), text);
  };
  test("the times survive a restart", withPlugin({ prepare: stateFile(JSON.stringify({ humanChangedAt: { "p.fake": remembered, "gone.fake": "2026-02-02T00:00:00.000Z" } })) }, async (plugin) => {
    const answer = await plugin.uiState();
    assert.deepEqual([answer.files.length, answer.files[0].humanChangedAt, answer.humanChangedAt], [1, remembered, remembered]);
  }));
  for (const text of ['{"humanCh', "null", '{"humanChangedAt":{"p.fake":"never"}}']) {
    test(`a broken state file ${text} does not matter`, withPlugin({ prepare: stateFile(text) }, async (plugin) => {
      assert.equal((await plugin.file("p.fake")).humanChangedAt, undefined);
      assert.match(plugin.log(), /ignoring what is broken/);
    }));
  }

  const many = ({ work }) => {
    const deep = path.join(work, ...Array(9).fill("d".repeat(200)));
    fs.mkdirSync(deep, { recursive: true });
    for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(deep, `${i}`), "");
    for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(work, `${i}`), "");
  };
  test("many files stay within the limits", withPlugin({ prepare: many }, async (plugin) => {
    const text = await (await fetch(`${plugin.url}/workmux/ui`, { headers: TOKEN })).text();
    const { files } = JSON.parse(text);
    assert.ok(text.length < 256 * 1024 && files.length <= 200 && files.length > 50, `${files.length} files, ${text.length} bytes`);
  }));
});

describe("input filter", () => {
  const messages = {
    setPixelFormat: Buffer.alloc(20),
    setEncodings: Buffer.from([2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 7]),
    update: Buffer.from([3, 1, 0, 0, 0, 0, 0, 9, 0, 9]),
    key: KEY,
    pointer: Buffer.from([5, 1, 0, 1, 0, 1]),
    cut: Buffer.from([6, 0, 0, 0, 0, 0, 0, 2, 4, 5]),
    extendedCut: Buffer.from([6, 0, 0, 0, 0xff, 0xff, 0xff, 0xfc, 1, 2, 3, 4]),
    continuous: Buffer.from([150, 1, 0, 0, 0, 0, 0, 9, 0, 9]),
    fence: Buffer.from([248, 0, 0, 0, 0, 0, 0, 1, 2, 4, 4]),
    resize: Buffer.concat([Buffer.from([251, 0, 0, 9, 0, 9, 1, 0]), Buffer.alloc(16)]),
    qemuKey: Buffer.concat([Buffer.from([255, 0]), Buffer.alloc(10)]),
  };
  const all = Buffer.concat([HANDSHAKE, ...Object.values(messages)]);
  const passed = Buffer.concat([HANDSHAKE, SIZE_ENCODINGS, ...Object.values(messages)]);
  const input = new Set(["key", "pointer", "cut", "extendedCut", "resize", "qemuKey"]);
  const seen = Buffer.concat([HANDSHAKE, SIZE_ENCODINGS, ...Object.entries(messages).filter(([name]) => !input.has(name)).map(([, m]) => m)]);

  for (const size of [1, 3, 7, all.length]) {
    test(`chunks of ${size} bytes`, () => {
      for (const [readOnly, expected] of [[true, seen], [false, passed]]) {
        let inputs = 0;
        const filter = new InputFilter({ readOnly, onInput: () => inputs++ });
        const out = [];
        for (let i = 0; i < all.length; i += size) out.push(filter.push(all.subarray(i, i + size)));
        assert.deepEqual(Buffer.concat(out), expected);
        assert.equal(inputs, readOnly ? 0 : 3);
      }
    });
  }

  test("the end of the handshake and the encodings leave together", () => {
    for (const readOnly of [true, false]) {
      const filter = new InputFilter({ readOnly, onInput() {} });
      assert.deepEqual(filter.push(HANDSHAKE.subarray(0, 13)), HANDSHAKE.subarray(0, 13));
      assert.deepEqual(filter.push(HANDSHAKE.subarray(13)), Buffer.concat([HANDSHAKE.subarray(13), SIZE_ENCODINGS]));
    }
  });

  test("an unknown message ends the connection", () => {
    const filter = new InputFilter({ readOnly: true, onInput() {} });
    filter.push(HANDSHAKE);
    assert.throws(() => filter.push(Buffer.from([99])), /refused/);
  });
});

describe("sync", () => {
  const sync = (root, ...args) => spawnSync(process.execPath, [path.join(COMMON, "sync.mjs"), ...args], { encoding: "utf8", env: { ...process.env, CRAFT_SYNC_ROOT: root } });

  test("a plugin without gui gets nothing of the window", () => {
    for (const file of ["server.mjs", "Dockerfile.in"]) {
      const text = renderBlocks(fs.readFileSync(path.join(COMMON, file), "utf8"), []);
      assert.doesNotMatch(text, /gui|window(?!s)/i);
    }
    assert.throws(() => renderBlocks("// gui:begin\n", ["gui"]), /without/);
    assert.throws(() => renderBlocks("// gui:end\n", ["gui"]), /unpaired/);
  });

  test("a folder with gui.json gets only gui/, and strangers in it are found", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "craftsync-"));
    try {
      fs.mkdirSync(path.join(root, "own"));
      fs.writeFileSync(path.join(root, "own", "gui.json"), JSON.stringify(GUI));
      assert.equal(sync(root, "--check").status, 1);
      assert.equal(sync(root).status, 0);
      assert.deepEqual(fs.readdirSync(path.join(root, "own")).sort(), ["gui", "gui.json"]);
      assert.equal(sync(root, "--check").status, 0);
      fs.writeFileSync(path.join(root, "own", "gui", "old.mjs"), "");
      assert.match(sync(root, "--check").stderr, /not from craft-common: own\/gui\/old\.mjs/);
      assert.equal(sync(root).status, 0);
      assert.equal(sync(root, "--check").status, 0);
      fs.writeFileSync(path.join(root, "own", "gui.json"), JSON.stringify({ ...GUI, port: 8080, extra: 1 }));
      const bad = sync(root, "--check").stderr;
      assert.match(bad, /gui\.port/);
      assert.match(bad, /gui\.extra is unknown/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("the version in the browser comes only with gui.web", () => {
    const only = ["browser.mjs", "control.mjs", "web/browser.js", "web/frame.js"];
    const text = fs.readFileSync(path.join(COMMON, "Dockerfile.in"), "utf8");
    assert.doesNotMatch(renderBlocks(text, ["gui"]), /craft-web|WEB_SHA256/);
    assert.match(renderBlocks(text, ["gui", "web"]), /sha256sum -c[\s\S]*craft-web/);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "craftsync-"));
    const has = () => only.filter((file) => fs.existsSync(path.join(root, "own", "gui", file)));
    const write = (gui) => fs.writeFileSync(path.join(root, "own", "gui.json"), JSON.stringify(gui));
    try {
      fs.mkdirSync(path.join(root, "own"));
      write({ ...GUI, web: WEB });
      assert.equal(sync(root).status, 0);
      assert.deepEqual(has(), only);
      write(GUI);
      assert.equal(sync(root, "--check").status, 1);
      assert.equal(sync(root).status, 0);
      assert.deepEqual(has(), []);
      write({ ...GUI, web: { ...WEB, sha256: "1", extra: 1 } });
      const bad = sync(root, "--check").stderr;
      assert.match(bad, /gui\.web\.sha256/);
      assert.match(bad, /gui\.web\.extra is unknown/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
