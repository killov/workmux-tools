// Tests of the window of an application like CADCraft (`INLINE` in plugin.mjs): documents in tabs, a command line, the
// control token in a file, documents that move between the machine and the page as bytes. No browser needed.
//
//   npm ci --prefix craft-common && npm ci --prefix craft-common/gui && node --test craft-common/test/inline.test.mjs

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { InlineEngine, decode, encode } from "./fake-inline-engine.mjs";
import { FakePage } from "./fake-page.mjs";
import { COMMON, EDITOR, INLINE, TOKEN, VIEWER, choose, delay, waitFor, withPlugin as withAnyPlugin } from "./plugin.mjs";

const withPlugin = (run, options = {}) => withAnyPlugin({ gui: INLINE, ...options }, run);
const inBrowser = (run) =>
  withPlugin(run, {
    prepare({ dir }) {
      fs.mkdirSync(path.join(dir, "web"));
      fs.writeFileSync(path.join(dir, "web", "index.html"), "<html><head></head></html>");
    },
  });
const inCloud = (run) => withPlugin(run, { web: null });

const itemsIn = (file) => decode(fs.readFileSync(file));
const listed = (plugin) => fs.readdirSync(plugin.work).filter((name) => !name.startsWith("."));
const isPage = (state) => state.pid === process.pid; // the engine of the fake page runs in this process

class InlinePage extends FakePage {
  constructor(plugin, headers = EDITOR) {
    super(plugin, headers, Object.assign(new InlineEngine(true), { inPage: true }));
  }

  document() {
    return encode(this.engine.tab.items).toString("base64");
  }

  async state() {
    const { path: docPath, title, dirty, space, inside } = await this.engine.run("inspect");
    const { running, documents } = (await this.engine.run("ui")).session;
    const { index: tab, revision } = documents.find((document) => document.active);
    return { state: { path: docPath, name: title, revision, dirty, running, tab, inside }, context: { space } };
  }

  open({ doc, state: { path: docPath, name, dirty }, context }) {
    this.engine.running = null;
    this.engine.tabs.splice(this.engine.shown, 1);
    this.engine.add({ items: decode(Buffer.from(doc, "base64")), path: docPath, title: name, dirty });
    this.restore(context);
  }

  restore({ space }) {
    this.engine.tab.space = space ?? "Model";
  }

  adopt(docPath) {
    Object.assign(this.engine.tab, { path: docPath, title: path.basename(docPath), dirty: false });
  }

  get items() {
    return this.engine.tab.items;
  }
}

// A session with the saved document `name` [a], and a page that shows it.
async function opened(plugin, name = "p.fake") {
  const s = await plugin.session();
  const file = path.join(plugin.work, name);
  const run = (command, params = {}) => s.call("execute", { command, params });
  const type = (text) => s.call("command_line", { text });
  await run("add", { item: "a" });
  await run("save", { path: file });
  await plugin.open();
  return { s, run, type, file, page: await InlinePage.open(plugin) };
}

const comesBack = async (page) => {
  await page.connect();
  await page.settled();
};

describe("documents as bytes", () => {
  test("move with every byte, both sides see each other's work", inBrowser(async (plugin) => {
    const { s, run, file, page } = await opened(plugin);
    assert.deepEqual([page.items, page.engine.tab.path], [["a"], file]);
    await run("add", { item: "agent" });
    assert.deepEqual(page.items, ["a", "agent"], "the person sees it at once");
    assert.ok(isPage(await s.inspect()));
    await page.act("add", { item: "person" });
    await waitFor(() => itemsIn(file).length === 3, "the person's work in the file");
    const seen = await s.call("inspect");
    assert.match(seen.changed, /A person changed the project/);
    assert.deepEqual([seen.json.items, seen.json.dirty], [["a", "agent", "person"], false]);
    assert.deepEqual(plugin.processes(), [], "neither a display nor the desktop application");
  }));

  test("the first save of a person keeps the original next to the file", inBrowser(async (plugin) => {
    const { file, page } = await opened(plugin);
    for (const item of ["b", "c"]) {
      await page.act("add", { item });
      await waitFor(() => itemsIn(file).includes(item), "the save");
    }
    assert.deepEqual(itemsIn(path.join(plugin.work, "p.fake.bak")), ["a"]);
  }));

  test("the backup stays when the window opens again, a file from elsewhere gets its own", inBrowser(async (plugin) => {
    const { file, page } = await opened(plugin, "p.own");
    const backup = path.join(plugin.work, "p.bak");
    const save = async (item) => {
      await page.act("add", { item });
      await waitFor(() => itemsIn(file).includes(item), "the save");
    };
    await save("b");
    page.drop();
    await plugin.close();
    await plugin.open();
    await comesBack(page);
    await save("c");
    assert.deepEqual([itemsIn(backup), itemsIn(file)], [["a"], ["a", "b", "c"]]);
    fs.writeFileSync(file, encode(["new original"], ".own"));
    await save("d");
    assert.deepEqual(itemsIn(backup), ["new original"]);
  }));

  test("a file in the other format stays in it, whoever saves", inBrowser(async (plugin) => {
    const { run, file, page } = await opened(plugin, "p.own");
    const head = () => fs.readFileSync(file).toString("latin1", 0, 4);
    assert.equal(head(), "OWN1");
    await page.act("add", { item: "person" });
    await waitFor(() => itemsIn(file).length === 2, "the person's work in the file");
    assert.equal(head(), "OWN1");
    assert.deepEqual(itemsIn(path.join(plugin.work, "p.bak")), ["a"]);
    await run("add", { item: "agent" });
    await run("save");
    assert.deepEqual([head(), itemsIn(file)], ["OWN1", ["a", "person", "agent"]]);
  }));

  test("a new revision with the same content is not a change", inBrowser(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    const before = fs.statSync(file).mtimeMs;
    page.engine.tab.revision++;
    page.send({ type: "changed", lease: page.lease, ...(await page.change()) });
    await delay(300);
    assert.equal((await s.call("inspect")).changed, undefined);
    assert.equal(fs.statSync(file).mtimeMs, before);
  }));
});

describe("the command line", () => {
  test("a command that saves runs on the machine, by alias and among other words", inBrowser(async (plugin) => {
    const { s, type, file, page } = await opened(plugin);
    assert.equal((await type("add _.QSAVE")).error, false);
    assert.deepEqual(itemsIn(file), ["a", "typed"]);
    assert.deepEqual(page.ran, []);
    await waitFor(() => page.items.length === 2, "the page to follow");
    assert.equal((await s.inspect()).dirty, false);
  }));

  test("a command in capitals runs where it belongs", inBrowser(async (plugin) => {
    const { s, run, file, page } = await opened(plugin);
    await run("add", { item: "agent" });
    page.ran.length = 0;
    assert.equal((await run("SAVE")).error, false);
    assert.deepEqual([page.ran, itemsIn(file)], [[], ["a", "agent"]]);
    await run("New");
    assert.deepEqual([page.ran, (await s.inspect()).items], [[], []]);
  }));

  test("a program in the text runs on the machine", inBrowser(async (plugin) => {
    const { type, page } = await opened(plugin);
    assert.match((await type("(add)")).text, /Unknown command/);
    assert.deepEqual(page.ran, []);
  }));

  test("a command over several calls draws every segment once", inBrowser(async (plugin) => {
    const { s, type, page } = await opened(plugin);
    for (const text of ["l 0,0", "1,0", "1,1", ""]) assert.equal((await type(text)).error, false);
    assert.deepEqual((await s.inspect()).items, ["a", "0,0-1,0", "1,0-1,1"]);
    await waitFor(() => page.items.length === 3, "the page to show it");
    assert.equal(page.engine.running, null);
  }));

  for (const [how, leave] of [["closed", (page) => page.drop()], ["cut off", (page) => page.sleep()]]) {
    test(`the page is ${how} in the middle of it: once each, and the page returns to the current state`, inBrowser(async (plugin) => {
      const { s, type, page } = await opened(plugin);
      await type("line 0,0");
      await type("1,0");
      leave(page);
      await type("1,1");
      await type("");
      const items = ["a", "0,0-1,0", "1,0-1,1"];
      assert.deepEqual((await s.inspect()).items, items);
      page.drop();
      page.asleep = false;
      await comesBack(page);
      assert.deepEqual(page.items, items);
      assert.deepEqual((await s.inspect()).items, items);
    }));
  }

  for (const moment of ["before the request", "before the answer", "before the snapshot"]) {
    test(`the page is closed ${moment}: a whole command is there once`, inBrowser(async (plugin) => {
      const { s, type, page } = await opened(plugin);
      page.faults[moment] = () => page.drop();
      assert.equal((await type("line 0,0 1,0 1,1")).error, false);
      await type("");
      assert.deepEqual((await s.inspect()).items, ["a", "0,0-1,0", "1,0-1,1"]);
      await comesBack(page);
      assert.deepEqual(page.items, ["a", "0,0-1,0", "1,0-1,1"]);
    }));
  }

  test("a command the person is in: typed text is refused, other calls go on", inBrowser(async (plugin) => {
    const { run, type, page } = await opened(plugin);
    await page.act("command_line", { text: "line 5,5" });
    const refused = await type("add");
    assert.equal(refused.error, true);
    assert.match(refused.text, /line/);
    assert.equal((await run("add", { item: "agent" })).error, false);
    assert.equal(page.engine.running.command, "line", "the person goes on");
    await page.act("command_line", { text: "6,5" });
    assert.deepEqual(page.items, ["a", "agent", "5,5-6,5"]);
  }));

  test("only the side with the change can undo it", inBrowser(async (plugin) => {
    const { s, run, page } = await opened(plugin);
    await run("undo");
    assert.deepEqual([(await s.inspect()).items, page.ran], [[], []], "a step from before the window");
    await run("add", { item: "b" });
    await run("undo");
    assert.deepEqual((await s.inspect()).items, []);
    assert.ok(page.ran.includes("undo"));
  }));

  test("what a person edits inside the project holds the agent back", inBrowser(async (plugin) => {
    const { run, page } = await opened(plugin);
    await page.act("edit_inside", { name: "Door" });
    assert.match((await run("add", { item: "b" })).text, /A person is editing "Door" inside/);
    await page.act("edit_inside", { name: null });
    assert.equal((await run("add", { item: "b" })).error, false);
  }));
});

describe("tabs in the page", () => {
  test("a new one is another project, its work gets a file and the one before stays", inBrowser(async (plugin) => {
    const { s, run, file, page } = await opened(plugin);
    await run("add", { item: "agent" });
    await page.act("new");
    await waitFor(() => listed(plugin).length === 2, "the file with the unsaved work of the agent");
    const kept = listed(plugin).find((name) => name !== "p.fake");
    assert.deepEqual([itemsIn(file), itemsIn(path.join(plugin.work, kept))], [["a"], ["a", "agent"]]);
    const seen = await s.call("inspect");
    assert.match(seen.changed, /The project open in the FakeCraft window was "p\.fake"/);
    assert.match(seen.note, new RegExp(kept));
    assert.deepEqual(seen.json.items, []);

    await page.act("add", { item: "person" });
    await waitFor(() => listed(plugin).length === 3, "the draft");
    await page.act("switch", { index: 0 });
    assert.deepEqual((await s.inspect()).items, ["a", "agent"]);
  }));

  for (const [what, outside] of [
    ["outside /work", ({ dir }) => path.join(dir, "outside.fake")],
    ["behind a symlink out of /work", ({ dir, work }) => (fs.symlinkSync(dir, path.join(work, "link")), path.join(work, "link", "outside.fake"))],
  ]) {
    test(`a file ${what} that the page names is never written`, inBrowser(async (plugin) => {
      const { s, page } = await opened(plugin);
      const file = outside({ dir: path.dirname(plugin.work), work: plugin.work });
      fs.writeFileSync(file, encode(["original"]));
      await page.act("open", { path: file });
      const copy = path.join(plugin.work, "outside.fake");
      await waitFor(() => page.engine.tab.path === copy, "the document to get its file in /work");
      await page.act("add", { item: "person" });
      assert.deepEqual([(await s.inspect()).path, itemsIn(copy)], [copy, ["original", "person"]]);
      assert.deepEqual([itemsIn(file), fs.existsSync(`${file}.bak`)], [["original"], false]);
    }));
  }

  // Unsaved work of the agent, kept because the person put another tab in front, and opened by the agent from its file.
  async function openedKept(plugin) {
    const all = await opened(plugin);
    await all.run("add", { item: "agent" });
    await all.page.act("new");
    await waitFor(() => listed(plugin).length === 2, "the file with the unsaved work of the agent");
    const kept = path.join(plugin.work, listed(plugin).find((name) => name !== "p.fake"));
    await all.run("open", { path: kept });
    assert.deepEqual((await all.s.inspect()).path, kept);
    return { ...all, kept };
  }

  test("the kept file that the agent opened and saves again stays", inBrowser(async (plugin) => {
    const { s, run, page, kept } = await openedKept(plugin);
    await run("add", { item: "b" });
    await run("save", { path: kept });
    assert.deepEqual(itemsIn(kept), ["a", "agent", "b"]);
    const { path: docPath, dirty } = await s.inspect();
    assert.deepEqual([docPath, dirty, page.project.draft], [kept, false, null]);
  }));

  test("the kept file that the agent opened stays when the person draws in it", inBrowser(async (plugin) => {
    const { s, page, kept } = await openedKept(plugin);
    await page.act("add", { item: "person" });
    assert.deepEqual((await s.inspect()).items, ["a", "agent", "person"]);
    assert.deepEqual(itemsIn(kept), ["a", "agent", "person"]);
  }));

  test("the kept file that the agent opened stays when it saves under another name", inBrowser(async (plugin) => {
    const { run, kept } = await openedKept(plugin);
    const other = path.join(plugin.work, "other.fake");
    await run("add", { item: "b" });
    await run("save", { path: other });
    assert.deepEqual([itemsIn(kept), itemsIn(other)], [["a", "agent"], ["a", "agent", "b"]]);
  }));

  test("the kept file stays when a saved document with the same content is opened and changed", inBrowser(async (plugin) => {
    const { run, page } = await opened(plugin);
    await run("add", { item: "agent" });
    const twin = path.join(plugin.work, "twin.fake");
    fs.writeFileSync(twin, encode(["a", "agent"]));
    await page.act("new");
    await waitFor(() => listed(plugin).length === 3, "the file with the unsaved work of the agent");
    const kept = path.join(plugin.work, listed(plugin).find((name) => name.includes("-window-")));
    await run("open", { path: twin });
    await run("add", { item: "b" });
    await run("save", { path: twin });
    assert.deepEqual([itemsIn(kept), itemsIn(twin)], [["a", "agent"], ["a", "agent", "b"]]);
  }));

  for (const command of ["save", "open"]) {
    test(`the draft of a person's work without a file stays when the agent takes it as the file (${command})`, inBrowser(async (plugin) => {
      const { s, run, page } = await opened(plugin);
      await page.act("new");
      await page.act("add", { item: "person" });
      const draft = await waitFor(() => page.project.draft, "the draft");
      await s.inspect();
      await run(command, { path: draft });
      assert.equal((await s.inspect()).path, draft);
      assert.deepEqual(itemsIn(draft), ["person"]);
      await page.act("add", { item: "more" });
      await s.inspect();
      assert.deepEqual(itemsIn(draft), ["person", "more"]);
    }));
  }

  test("the draft of a person's work goes away once the work has another file", inBrowser(async (plugin) => {
    const { s, run, page } = await opened(plugin);
    await page.act("new");
    await page.act("add", { item: "person" });
    await waitFor(() => page.project.draft, "the draft");
    await s.inspect();
    await run("save", { path: path.join(plugin.work, "named.fake") });
    assert.deepEqual(listed(plugin).sort(), ["named.fake", "p.fake"]);
  }));

  test("an empty one leaves no files", inBrowser(async (plugin) => {
    const { s, page } = await opened(plugin);
    await page.act("new");
    assert.deepEqual((await s.inspect()).items, []);
    assert.deepEqual(listed(plugin), ["p.fake"]);
  }));
});

describe("both versions", () => {
  for (const [what, prepare, items, name] of [
    ["a saved document with unsaved work", (run) => run("add", { item: "agent" }), ["a", "agent"], "p.fake"],
    ["a document without a file", async (run) => (await run("new"), await run("add", { item: "agent" })), ["agent"], "Untitled2"],
  ]) {
    test(`${what} goes to the cloud and back`, inBrowser(async (plugin) => {
      const { s, run, file, page } = await opened(plugin);
      await prepare(run);
      const { path: docPath } = await s.inspect();
      await choose(plugin, "cloud");
      page.drop();
      const inWindow = await s.inspect();
      assert.deepEqual([inWindow.pid, inWindow.items, inWindow.path, inWindow.title, inWindow.dirty], [plugin.appPid(), items, docPath, name, true]);
      await run("add", { item: "in the cloud" });
      await choose(plugin, "browser");
      await comesBack(page);
      const back = await s.inspect();
      assert.deepEqual([back.items, back.path, back.title, back.dirty], [[...items, "in the cloud"], docPath, name, true]);
      assert.deepEqual(page.items, back.items);
      assert.deepEqual([itemsIn(file), listed(plugin)], [["a"], ["p.fake"]]);
    }));
  }
});

describe("files and rights", () => {
  test("the export runs on the machine, without jobs", inBrowser(async (plugin) => {
    const { page } = await opened(plugin);
    await page.act("add", { item: "person" });
    page.send({ type: "export" });
    const { path: file } = await waitFor(() => page.exports.find((message) => message.done), "the export");
    assert.equal(file, path.join(plugin.work, "p.out"));
    const { items, pid } = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(items, ["a", "person"]);
    assert.notEqual(pid, process.pid);
  }));

  test("the port needs its token, a viewer changes nothing", inBrowser(async (plugin) => {
    const { s, file } = await opened(plugin);
    assert.equal((await fetch(`${plugin.ui}/`)).status, 401);
    assert.equal((await fetch(`${plugin.ui}/`, { headers: TOKEN })).status, 200);
    const viewer = await InlinePage.open(plugin, VIEWER);
    await viewer.act("add", { item: "viewer" });
    viewer.send({ type: "export" });
    await delay(300);
    assert.deepEqual([(await s.inspect()).items, itemsIn(file), listed(plugin)], [["a"], ["a"], ["p.fake"]]);
  }));

  test("the token of the page's bridge is a private file that goes with the window", inBrowser(async (plugin) => {
    const { run } = await opened(plugin);
    await run("add", { item: "b" });
    const folders = () => fs.readdirSync(plugin.state).filter((name) => name.startsWith("control-"));
    const [folder] = folders();
    const [name] = fs.readdirSync(path.join(plugin.state, folder));
    assert.match(name, /^fakecraft-control-\d+\.token$/);
    assert.equal(fs.statSync(path.join(plugin.state, folder, name)).mode & 0o777, 0o600);
    await plugin.close();
    assert.deepEqual(folders(), []);
  }));
});

describe("the desktop application", () => {
  async function shown(plugin) {
    const s = await plugin.session();
    const file = path.join(plugin.work, "p.fake");
    const run = (command, params = {}) => s.call("execute", { command, params });
    await run("add", { item: "a" });
    await run("save", { path: file });
    await run("add", { item: "agent" });
    await plugin.open();
    return { s, run, file };
  }

  test("gets the document after its start and gives it back", inCloud(async (plugin) => {
    const { s, run, file } = await shown(plugin);
    const inWindow = await s.inspect();
    assert.deepEqual([inWindow.pid, inWindow.items, inWindow.path, inWindow.dirty], [plugin.appPid(), ["a", "agent"], file, true]);
    await plugin.person("add", { item: "person" });
    assert.match((await s.call("inspect")).changed, /A person changed/);
    await plugin.close();
    const headless = await s.inspect();
    assert.deepEqual([headless.items, headless.path, headless.dirty], [["a", "agent", "person"], file, true]);
    assert.deepEqual(itemsIn(file), ["a"], "nobody saved");
    assert.equal((await run("save")).error, false);
    assert.deepEqual(listed(plugin), ["p.fake"]);
  }));

  test("unsaved work of a person is not discarded, in capitals either", inCloud(async (plugin) => {
    const { s, run } = await shown(plugin);
    await plugin.person("add", { item: "person" });
    for (const command of ["close", "CLOSE"]) assert.match((await run(command)).text, /unsaved work of a person/);
    assert.equal((await run("label", { text: "close" })).error, false, "a text of the drawing is not a command");
    assert.deepEqual((await s.inspect()).items, ["a", "agent", "person", "close"]);
  }));

  test("other tabs with unsaved work become files when it closes", inCloud(async (plugin) => {
    const { s } = await shown(plugin);
    await plugin.person("new");
    await plugin.person("add", { item: "other" });
    await plugin.person("switch", { index: 0 });
    await plugin.close();
    assert.deepEqual((await s.inspect()).items, ["a", "agent"]);
    const [kept, ...more] = listed(plugin).filter((name) => name !== "p.fake");
    assert.deepEqual([itemsIn(path.join(plugin.work, kept)), more], [["other"], []]);
  }));

  test("with every tab closed the agent goes on in an empty document", inCloud(async (plugin) => {
    const { s } = await shown(plugin);
    await plugin.person("close");
    await plugin.close();
    assert.deepEqual((await s.inspect()).items, []);
  }));

  test("typed text goes into the agent's command, never into a person's", inCloud(async (plugin) => {
    const { s, run } = await shown(plugin);
    const type = (text) => s.call("command_line", { text });
    for (const text of ["line 0,0", "1,0", ""]) assert.equal((await type(text)).error, false);
    await plugin.person("command_line", { text: "line 5,5" });
    await s.inspect();
    assert.match((await type("add")).text, /in the middle of the command line/);
    assert.equal((await run("add", { item: "b" })).error, false);
    assert.match((await type("add")).text, /in the middle of the command line/);
    await plugin.person("command_line", { text: "" });
    assert.equal((await type("add")).error, false);
    assert.deepEqual((await s.inspect()).items, ["a", "agent", "0,0-1,0", "b", "typed"]);
  }));

  test("a dialog that a typed command opens is closed and told", inCloud(async (plugin) => {
    const { s, run } = await shown(plugin);
    const answer = await s.call("command_line", { text: "print" });
    assert.equal(answer.error, true);
    assert.match(answer.text, /dialog/);
    assert.equal((await run("add", { item: "b" })).error, false);
  }));

  test("after a crash the session goes on and its autosaves are kept", inCloud(async (plugin) => {
    const { s } = await shown(plugin);
    await plugin.person("new");
    await plugin.person("add", { item: "other" });
    process.kill(plugin.appPid(), "SIGKILL");
    await plugin.reaches("error");
    assert.equal((await s.call("inspect")).error, false);
    const kept = listed(plugin).filter((name) => name !== "p.fake").map((name) => itemsIn(path.join(plugin.work, name))[0]);
    assert.ok(kept.includes("other"), JSON.stringify(kept));
  }));
});

test("sync checks the keys of such an application", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craftsync-"));
  const problems = (gui) => {
    fs.writeFileSync(path.join(root, "own", "gui.json"), JSON.stringify(gui));
    return spawnSync(process.execPath, [path.join(COMMON, "sync.mjs")], { encoding: "utf8", env: { ...process.env, CRAFT_SYNC_ROOT: root } }).stderr;
  };
  const web = (change) => ({ ...INLINE, web: { ...INLINE.web, ...change } });
  try {
    fs.mkdirSync(path.join(root, "own"));
    assert.equal(problems(INLINE), "");
    assert.match(problems({ ...INLINE, bridge: { ...INLINE.bridge, tokenEnv: "TOKEN" } }), /gui\.bridge/);
    assert.match(problems({ ...INLINE, calls: { ...INLINE.calls, switch: undefined } }), /gui\.calls/);
    assert.match(problems({ ...INLINE, windowState: undefined }), /gui\.windowState/);
    assert.match(problems({ ...INLINE, typed: { ...INLINE.typed, code: "(" } }), /gui\.typed/);
    assert.match(problems({ ...INLINE, crashCopies: { dir: "../x", name: "x" } }), /gui\.crashCopies/);
    assert.match(problems(web({ files: { own: { convert: ["convert", "{from}"] } } })), /gui\.web\.files/);
    assert.match(problems(web({ export: { ...INLINE.web.export, progress: "progress" } })), /gui\.web\.export/);
    assert.match(problems(web({ commands: { ...INLINE.web.commands, open: undefined } })), /gui\.web\.commands/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
