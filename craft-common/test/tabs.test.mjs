// Tests of the plugin window for an application like AniCraft (`gui.autosave`): documents in tabs, copies through the
// application's own autosave and recovery, only the streamed version. The fakes are those of window.test.mjs.
//
//   npm ci --prefix craft-common && npm ci --prefix craft-common/gui && node --test craft-common/test/tabs.test.mjs

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { COMMON, GUI, HANDSHAKE, KEY, TABS, TOKEN, VIEWER, WEB, delay, running, socket, waitFor, withPlugin } from "./plugin.mjs";

const tabs = (run) => withPlugin({ gui: TABS }, run);
const items = (file) => JSON.parse(fs.readFileSync(file, "utf8")).items;
// Files in /work without the plugin's own list of files.
const work = (plugin) => fs.readdirSync(plugin.work).filter((name) => name !== ".workmux-window.json").sort();
// A step of the agent through the tool that names its command.
const step = (s, id, params) => s.call("run", { id, params });

describe("moving the document", () => {
  test("an empty one: the sample of the application is not shown", tabs(async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    const shown = await s.inspect();
    assert.deepEqual([shown.items, shown.dirty, shown.pid], [[], false, plugin.appPid()]);
    await plugin.close();
    const back = await s.inspect();
    assert.deepEqual([back.items, back.dirty], [[], false]);
    assert.deepEqual(work(plugin), []);
  }));

  test("a saved one, there and back: path, file and no unsaved work", tabs(async (plugin) => {
    const s = await plugin.session();
    // The application takes any extension; the state names the file without it.
    const file = path.join(plugin.work, "p.other");
    await s.call("add", { item: "a" });
    await s.call("save", { path: file });
    await plugin.open();
    assert.equal((await s.inspect()).dirty, false);
    await s.call("add", { item: "b" });
    await s.call("save");
    assert.deepEqual(items(file), ["a", "b"]);
    await plugin.close();
    assert.equal((await s.inspect()).dirty, false);
    await s.call("add", { item: "c" });
    await s.call("save");
    assert.deepEqual(items(file), ["a", "b", "c"]);
    assert.deepEqual(work(plugin), ["p.other"]);
  }));

  test("an unsaved one keeps its path, and the file its content", tabs(async (plugin) => {
    const s = await plugin.session();
    const file = path.join(plugin.work, "p.fake");
    await s.call("add", { item: "saved" });
    await s.call("save", { path: file });
    await s.call("add", { item: "agent" });
    await plugin.open();
    let shown = await s.inspect();
    assert.deepEqual([shown.items, shown.name, shown.dirty], [["saved", "agent"], "p", true]);
    await plugin.person("add", { item: "person" });
    assert.match((await s.call("inspect")).changed, /A person changed the project/);
    await plugin.close();
    shown = await s.inspect();
    assert.deepEqual([shown.items, shown.name, shown.dirty], [["saved", "agent", "person"], "p", true]);
    assert.deepEqual(items(file), ["saved"]);
    assert.deepEqual(work(plugin), ["p.fake"], "no copies are left");
    await s.call("save");
    assert.deepEqual(items(file), shown.items);
  }));

  test("one saved outside /work goes on without a path", tabs(async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    await plugin.person("add", { item: "x" });
    await plugin.person("save", { path: path.join(plugin.dir, "elsewhere.fake") });
    await plugin.close();
    const seen = await s.call("inspect");
    assert.deepEqual([seen.json.items, seen.json.name, seen.json.dirty], [["x"], null, true]);
    assert.match(seen.note, /outside/);
  }));

  test("the place in the document moves along, an open part is told", tabs(async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await s.call("set_cursor", { cursor: 7 });
    await plugin.open();
    let seen = await s.call("inspect");
    assert.deepEqual([seen.json.cursor, seen.note], [7, ""]);
    await plugin.person("set_cursor", { cursor: 9 });
    await plugin.person("edit_inside", { name: "Symbol 1" });
    await plugin.close();
    seen = await s.call("inspect");
    assert.equal(seen.json.cursor, 9);
    assert.match(seen.note, /open for editing inside the project \(\["Symbol 1"\]\) was closed/);
  }));
});

describe("tabs", () => {
  test("a person's new tab is another project; unsaved ones in other tabs stay as files", tabs(async (plugin) => {
    const s = await plugin.session();
    const file = path.join(plugin.work, "p.fake");
    await s.call("add", { item: "a" });
    await s.call("save", { path: file });
    await plugin.open();
    await plugin.person("add", { item: "unsaved" });
    await s.call("inspect");
    await plugin.person("new_tab");
    await plugin.person("add", { item: "new" });
    assert.match((await s.call("inspect")).changed, /was "p" \(".*p\.fake"\), now it is "Untitled" \(not saved to a file\)/);
    await plugin.close();
    const seen = await s.call("inspect");
    assert.deepEqual(seen.json.items, ["new"], "the session goes on with the tab that was shown");
    const [kept, ...others] = work(plugin).filter((name) => name !== "p.fake");
    assert.match(kept, /^p-window-\d{8}-\d{6}\.fake$/);
    assert.deepEqual(others, []);
    assert.ok(seen.note.includes(kept));
    assert.deepEqual([items(path.join(plugin.work, kept)), items(file)], [["a", "unsaved"], ["a"]]);
    assert.ok((await waitFor(() => plugin.file(kept), "the file in the list")).humanChangedAt);
  }));

  test("without a session every unsaved tab stays, an empty one does not", tabs(async (plugin) => {
    await plugin.open();
    await plugin.person("add", { item: "one" });
    await plugin.person("new_tab");
    await plugin.person("add", { item: "two" });
    await plugin.person("new_tab");
    await plugin.close();
    assert.deepEqual(work(plugin).map((name) => items(path.join(plugin.work, name))[0]).sort(), ["one", "two"]);
  }));

  test("the agent cannot discard a person's unsaved work, also after an undo", tabs(async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    await plugin.person("add", { item: "person" });
    assert.match((await step(s, "new", { confirm: true })).text, /unsaved work of a person/);
    await s.call("add", { item: "agent" });
    // Back to a state that has been there before.
    await plugin.person("undo");
    assert.match((await s.call("inspect")).changed, /A person changed the project/);
    await s.call("save", { path: path.join(plugin.work, "p.fake") });
    assert.equal((await step(s, "new", { confirm: true })).error, false);
    assert.equal((await s.call("inspect")).changed, undefined, "its own new project is none of a person");
  }));
});

describe("the agent goes on", () => {
  test("a file dialog holds it out", tabs(async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    await plugin.person("file dialog");
    await waitFor(() => running(plugin.dir, "zenity").length, "the dialog");
    assert.match((await s.call("add", { item: "a" })).text, /a file dialog.*Nothing was done/);
    process.kill(running(plugin.dir, "zenity")[0]);
    await waitFor(() => !running(plugin.dir, "zenity").length, "the end of the dialog");
    await s.call("add", { item: "a" });
    assert.deepEqual((await s.inspect()).items, ["a"]);
  }));

  test("a file dialog a person opens during a step stays open, the step has its own answer", tabs(async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    const added = s.call("add", { item: "a", ms: 1_500 });
    await delay(300);
    await plugin.person("file dialog");
    await waitFor(() => running(plugin.dir, "zenity").length, "the dialog");
    const { error, text } = await added;
    assert.equal(error, false);
    assert.doesNotMatch(text, /cancelled/);
    assert.equal(running(plugin.dir, "zenity").length, 1);
    process.kill(running(plugin.dir, "zenity")[0]);
    await waitFor(() => !running(plugin.dir, "zenity").length, "the end of the dialog");
    assert.deepEqual((await s.inspect()).items, ["a"]);
  }));

  for (const [what, leave] of [["the page closes", (ws) => ws.close()], ["the network breaks", (ws) => ws.terminate()]]) {
    test(`${what} during its steps: each happens once`, tabs(async (plugin) => {
      const s = await plugin.session();
      await plugin.open();
      const pages = await Promise.all(["vnc", "status"].map((name) => socket(plugin, name)));
      pages[0].send(HANDSHAKE);
      const wanted = Array.from({ length: 40 }, (_, i) => `step ${i}`);
      const batch = s.call("batch", { steps: wanted.map((item) => ({ id: "add", params: { item, ms: 25 } })) });
      await delay(300);
      pages.forEach(leave);
      await delay(200);
      const again = await socket(plugin, "vnc");
      again.send(HANDSHAKE);
      assert.ok((await plugin.person("inspect")).items.length < wanted.length, "the steps were still running");
      assert.equal((await batch).error, false);
      const shown = await s.inspect();
      assert.deepEqual([shown.items, shown.pid], [wanted, plugin.appPid()], "in the window the person comes back to");
      again.terminate();
      await plugin.close();
      assert.deepEqual((await s.inspect()).items, wanted);
    }));
  }

  test("a crash: the last copy goes on, newer work stays as a file", tabs(async (plugin) => {
    const s = await plugin.session();
    const file = path.join(plugin.work, "p.fake");
    await s.call("add", { item: "a" });
    await s.call("save", { path: file });
    await plugin.open();
    const vnc = await socket(plugin, "vnc");
    vnc.send(HANDSHAKE);
    await plugin.person("add", { item: "copied" });
    vnc.send(KEY);
    await delay(3_000);
    await plugin.person("add", { item: "newer" });
    vnc.terminate();
    process.kill(plugin.appPid(), "SIGKILL");
    await plugin.reaches("error");
    const seen = await s.call("inspect");
    assert.deepEqual([seen.json.items, seen.json.name, seen.json.dirty], [["a", "copied"], "p", true]);
    assert.match(seen.note, /ended unexpectedly/);
    assert.match(seen.changed, /A person changed the project/);
    const [kept] = work(plugin).filter((name) => name !== "p.fake");
    assert.ok(seen.note.includes(kept));
    assert.deepEqual(items(path.join(plugin.work, kept)), ["a", "copied", "newer"]);
  }));

  test("an export runs beside the window on a copy", tabs(async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    const out = path.join(plugin.work, "out.bin");
    const exported = step(s, "export", { path: out, ms: 2_000 });
    await delay(700);
    const start = Date.now();
    await s.call("add", { item: "b" });
    assert.ok(Date.now() - start < 1_000, "the window is free");
    await plugin.post("close");
    await delay(300);
    assert.ok(plugin.appPid(), "the window waits for the export");
    assert.equal((await exported).json.written, out);
    const { items: copied, pid } = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.deepEqual(copied, ["a"]);
    await waitFor(() => !plugin.processes().length, "the window to close");
    const shown = await s.inspect();
    assert.deepEqual(shown.items, ["a", "b"]);
    assert.notEqual(pid, shown.pid);
    assert.deepEqual(work(plugin), ["out.bin"]);
  }));

  test("an export among other steps runs in the window", tabs(async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    const out = path.join(plugin.work, "out.bin");
    await s.call("batch", { steps: [{ id: "add", params: { item: "a" } }, { id: "export", params: { path: out } }] });
    assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).pid, plugin.appPid());
  }));
});

describe("work the application left behind", () => {
  // Two unsaved tabs in a window without a session.
  const twoTabs = async (plugin) => {
    await plugin.person("add", { item: "one" });
    await plugin.person("new_tab");
    await plugin.person("add", { item: "two" });
  };
  const contents = (plugin) => work(plugin).map((name) => items(path.join(plugin.work, name)).join(" ")).sort();
  const waiting = (plugin) => fs.readdirSync(path.join(plugin.state, "unsaved"), { recursive: true }).filter((name) => name.endsWith(".fake"));
  // What the page shows next to the state.
  const message = async (plugin) => {
    const ws = await socket(plugin, "status");
    const { message: text } = JSON.parse(await ws.first);
    ws.terminate();
    return text;
  };
  const setSpace = (plugin, copies) => (copies === undefined ? fs.rmSync(path.join(plugin.dir, "no-space")) : fs.writeFileSync(path.join(plugin.dir, "no-space"), String(copies)));
  const fullDisk = (run) => withPlugin({ gui: TABS, env: { NODE_OPTIONS: `--import=${path.join(COMMON, "test", "no-space.mjs")}` } }, run);
  const FAILED = /could not be saved into .*work: ENOSPC: no space left on device\. They stay in .*state\/unsaved/;

  for (const signal of ["SIGKILL", "SIGTERM"]) {
    for (const [when, before] of [["before", true], ["after", false]]) {
      test(`${signal}, a session ${when} the window opens again: every tab becomes a file, once`, tabs(async (plugin) => {
        await plugin.open();
        await twoTabs(plugin);
        await plugin.restart(signal);
        assert.deepEqual(work(plugin), []);
        let s = before && (await plugin.session());
        await plugin.open();
        assert.deepEqual((await plugin.person("found")).sessions, [], "the application has nothing to offer for recovery");
        const kept = work(plugin);
        assert.deepEqual(contents(plugin), ["one", "two"]);
        const shown = await message(plugin);
        s ||= await plugin.session();
        const { note, json } = await s.call("inspect");
        assert.deepEqual(json.items, []);
        for (const name of kept) {
          assert.match(name, /^Untitled-window-\d{8}-\d{6}( \(2\))?\.fake$/);
          assert.ok(note.includes(path.join(plugin.work, name)));
          assert.ok(shown.includes(path.join(plugin.work, name)));
          assert.ok((await waitFor(() => plugin.file(name), "the file in the list")).humanChangedAt);
        }
        assert.equal((await s.call("inspect")).note, "", "told once");
        await plugin.close();
        await plugin.open();
        assert.equal(await message(plugin), "");
        assert.deepEqual(work(plugin), kept);
        assert.deepEqual(waiting(plugin), []);
      }));
    }
  }

  test("a full disk: nothing is lost, and each project is saved once when there is space", fullDisk(async (plugin) => {
    await plugin.open();
    await twoTabs(plugin);
    await plugin.restart("SIGKILL");
    setSpace(plugin, 0);
    const s = await plugin.session();
    for (let i = 0; i < 2; i++) {
      await plugin.open();
      assert.match(await message(plugin), FAILED);
      assert.match((await s.call("inspect")).note, FAILED);
      assert.deepEqual((await plugin.person("found")).sessions, []);
      assert.deepEqual([work(plugin), waiting(plugin).length], [[], 2]);
      await plugin.close();
    }
    await plugin.restart("SIGKILL");
    // One of the two still fits.
    setSpace(plugin, 1);
    await plugin.open();
    assert.deepEqual([work(plugin).length, waiting(plugin).length], [1, 1]);
    setSpace(plugin);
    await plugin.close();
    assert.deepEqual([contents(plugin), waiting(plugin)], [["one", "two"], []]);
    const { note } = await (await plugin.session()).call("inspect");
    assert.doesNotMatch(note, /could not be saved/, "no longer true");
    for (const name of work(plugin)) assert.ok(note.includes(name));
    const kept = work(plugin);
    await plugin.open();
    await plugin.close();
    assert.deepEqual(work(plugin), kept);
  }));

  test("killed after the copy, before the original went: no second file", tabs(async (plugin) => {
    await plugin.open();
    await plugin.person("add", { item: "one" });
    await plugin.restart("SIGKILL");
    const tab = path.join(plugin.state, "home", "recovery");
    const again = path.join(plugin.dir, "again");
    fs.cpSync(tab, again, { recursive: true, preserveTimestamps: true });
    await plugin.open();
    await plugin.close();
    const kept = work(plugin);
    fs.cpSync(again, path.join(plugin.state, "unsaved", "again"), { recursive: true, preserveTimestamps: true });
    await plugin.open();
    assert.deepEqual([work(plugin), contents(plugin), waiting(plugin)], [kept, ["one"], []]);
  }));

  for (const [what, end] of [["closes", (plugin) => plugin.close()], ["crashes", async (plugin) => {
    process.kill(plugin.appPid(), "SIGKILL");
    const { error } = await plugin.reaches("error");
    assert.match(error, /ended/);
    await waitFor(async () => FAILED.test((await plugin.uiState()).error), "the failure in the state");
    await plugin.post("close");
    await waitFor(() => !plugin.processes().length, "the window to close");
  }]]) {
    for (const withSession of [false, true]) {
      test(`the window ${what} ${withSession ? "with" : "without"} a session on a full disk: the project in front is kept, too`, fullDisk(async (plugin) => {
        let s = withSession && (await plugin.session());
        await plugin.open();
        const vnc = await socket(plugin, "vnc");
        vnc.send(HANDSHAKE);
        await twoTabs(plugin);
        vnc.send(KEY);
        await delay(3_000);
        vnc.terminate();
        setSpace(plugin, 0);
        await end(plugin);
        assert.deepEqual([work(plugin), waiting(plugin).length], [[], 2]);
        s ||= await plugin.session();
        assert.match((await s.call("inspect")).note, FAILED);
        setSpace(plugin);
        await plugin.open();
        assert.deepEqual([contents(plugin), waiting(plugin)], [["one", "two"], []]);
        assert.match((await s.call("inspect")).note, /were saved as/);
      }));
    }
  }

  test("a window that fails to open leaves no file of the session's project", tabs(async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "agent" });
    // The application autosaves the project before it fails.
    const broken = path.join(plugin.state, "home", "broken-recover");
    fs.mkdirSync(path.dirname(broken));
    fs.writeFileSync(broken, "");
    await plugin.post("open");
    await plugin.reaches("error");
    fs.rmSync(broken);
    await plugin.open();
    assert.deepEqual((await s.inspect()).items, ["agent"]);
    await plugin.close();
    assert.deepEqual(work(plugin), []);
  }));
});

describe("access and versions", () => {
  test("only the streamed version, nobody without the token, a viewer sends nothing", tabs(async (plugin) => {
    await plugin.open();
    assert.equal((await fetch(plugin.ui)).status, 401);
    await assert.rejects(socket(plugin, "vnc", {}), /401/);
    const status = await socket(plugin, "status", TOKEN);
    assert.deepEqual(JSON.parse(await status.first).versions, ["cloud"]);
    status.terminate();
    assert.deepEqual((await plugin.uiState()).webSocketPaths, ["/vnc", "/audio", "/status"]);
    const vnc = await socket(plugin, "vnc", VIEWER);
    vnc.send(HANDSHAKE);
    vnc.send(KEY);
    await delay(300);
    assert.ok(!fs.readFileSync(path.join(plugin.state, "run", "vnc.received")).includes(KEY));
    vnc.terminate();
  }));

  test("copies of a killed plugin are cleaned up", withPlugin({ gui: TABS, prepare: ({ work: dir }) => fs.mkdirSync(path.join(dir, ".workmux-window-abc123")) }, (plugin) => assert.deepEqual(work(plugin), [])));
});

test("sync checks the keys of both ways to move a document", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craftsync-"));
  const problems = (gui) => {
    fs.writeFileSync(path.join(root, "own", "gui.json"), JSON.stringify(gui));
    return spawnSync(process.execPath, [path.join(COMMON, "sync.mjs")], { encoding: "utf8", env: { ...process.env, CRAFT_SYNC_ROOT: root } }).stderr;
  };
  try {
    fs.mkdirSync(path.join(root, "own"));
    assert.equal(problems(TABS), "");
    assert.equal(problems(GUI), "");
    assert.match(problems({ ...TABS, web: WEB }), /gui\.autosave/);
    assert.match(problems({ ...TABS, emptyArgs: [] }), /gui\.emptyArgs/);
    assert.match(problems({ ...GUI, recovery: undefined }), /gui\.recovery/);
    assert.match(problems({ ...GUI, context: TABS.context }), /gui\.context/);
    assert.match(problems({ ...GUI, calls: { ...GUI.calls, ui: undefined } }), /gui\.calls/);
    assert.match(problems({ ...TABS, dialogs: ["x"] }), /gui\.dialogs/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
