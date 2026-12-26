// Tests of the window's version in the browser (gui/browser.mjs) with a fake page (fake-page.mjs): no browser needed.
//
//   npm ci --prefix craft-common && npm ci --prefix craft-common/gui && node --test craft-common/test/browser.test.mjs

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { FakePage } from "./fake-page.mjs";
import { EDITOR, TOKEN, VIEWER, WEB, delay, running, socket, waitFor, withPlugin as withAnyPlugin } from "./plugin.mjs";

const SCRIPT = "window.start();";
const WASM = Buffer.from("\0asm and the rest");

const appFiles = ({ dir }) => {
  fs.mkdirSync(path.join(dir, "web"));
  fs.writeFileSync(path.join(dir, "web", "index.html"), `<html><head></head><script>${SCRIPT}</script></html>`);
  fs.writeFileSync(path.join(dir, "web", "app.wasm.gz"), gzipSync(WASM));
};
const withPlugin = (run, { prepare, ...options } = {}) =>
  withAnyPlugin({ web: WEB, ...options, prepare: (dirs) => (appFiles(dirs), prepare?.(dirs)) }, run);

const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const projects = (plugin) => fs.readdirSync(plugin.work).filter((name) => !name.startsWith("."));
const isPage = (state) => state.pid === process.pid; // the engine of the fake page runs in this process

// A session with the saved project p.fake [a], and a page that shows it.
async function opened(plugin) {
  const s = await plugin.session();
  const file = path.join(plugin.work, "p.fake");
  await s.call("add", { item: "a" });
  await s.call("save", { path: file });
  await plugin.open();
  return { s, file, page: await FakePage.open(plugin) };
}

describe("agent and page", () => {
  test("work on the same project, each sees the other", withPlugin(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    assert.deepEqual([page.engine.doc.items, page.engine.path, page.engine.dirty], [["a"], file, false]);
    assert.ok(isPage(await s.inspect()));
    await s.call("add", { item: "agent" });
    assert.deepEqual(page.engine.doc.items, ["a", "agent"], "the person sees it at once");
    assert.deepEqual(read(file).items, ["a"], "the agent saves by command");

    await page.act("add", { item: "person" });
    await waitFor(() => read(file).items.length === 3, "the person's work in the file");
    const seen = await s.call("inspect");
    assert.match(seen.changed, /A person changed the project/);
    assert.deepEqual([seen.json.items, seen.json.path, seen.json.dirty], [["a", "agent", "person"], file, false]);
    assert.equal((await s.call("inspect")).changed, undefined, "told once");
    assert.ok((await waitFor(() => plugin.file("p.fake"), "the file")).humanChangedAt);
    assert.deepEqual(projects(plugin), ["p.fake"]);
    assert.deepEqual(plugin.processes(), [], "neither a display nor the desktop application");
  }));

  test("saving, exports and files happen on the machine", withPlugin(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    await s.call("add", { item: "b" });
    const { loads } = page;
    await s.call("save");
    assert.deepEqual(read(file).items, ["a", "b"]);
    assert.equal((await s.inspect()).dirty, false);
    assert.equal(page.loads, loads, "the page keeps its history");

    const out = path.join(plugin.work, "x.out");
    const exported = s.call("export", { path: out, ms: 1_500, wait: true });
    await delay(300);
    await page.act("add", { item: "meanwhile" });
    await waitFor(() => read(file).items.length === 3, "the person's work during the export", 1_000);
    assert.deepEqual((await s.call("jobs")).json.map((job) => job.finished), [false]);
    await exported;
    assert.deepEqual(read(out).items, ["a", "b", "meanwhile"].slice(0, read(out).items.length));

    await s.call("open", { path: file });
    await waitFor(() => page.loads > loads, "the page to load the opened project");
    assert.equal(page.holding, false);
    assert.deepEqual(page.ran, ["add"]);
  }));

  test("a batch with one step for the machine runs there whole", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    const other = path.join(plugin.work, "other.fake");
    await s.call("batch", { steps: [{ id: "add", params: { item: "b" } }, { id: "save_copy", params: { path: other } }, { id: "add", params: { item: "c" } }] });
    assert.deepEqual(read(other).items, ["a", "b"]);
    assert.deepEqual(page.ran, []);
    await waitFor(() => page.engine.doc.items.length === 3, "the page to follow");
    assert.deepEqual((await s.inspect()).items, ["a", "b", "c"]);
  }));

  test("a project without a file goes to the machine and is saved there", withPlugin(async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    await FakePage.open(plugin);
    await s.call("add", { item: "b" });
    const file = path.join(plugin.work, "p.fake");
    await s.call("save", { path: file });
    assert.deepEqual(read(file).items, ["a", "b"]);
    const state = await s.inspect();
    assert.deepEqual([state.items, state.path, state.dirty], [["a", "b"], file, false]);
  }));

  test("what the project does not hold moves along", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    await page.engine.run("set_cursor", { cursor: 7 });
    await s.call("add", { item: "b" });
    page.drop();
    const state = await s.inspect();
    assert.ok(!isPage(state));
    assert.equal(state.cursor, 7);
  }));

  test("a dialog and unsaved work of a person hold the agent back", withPlugin(async (plugin) => {
    const s = await plugin.session();
    await plugin.open();
    const page = await FakePage.open(plugin);
    page.engine.dialog = { command: "quit" };
    assert.match((await s.call("add", { item: "a" })).text, /dialog open in the FakeCraft window \(quit\)/);
    page.engine.dialog = null;
    await page.act("add", { item: "person" });
    for (const id of ["newProject", "open"]) assert.match((await s.call("batch", { steps: [{ id }] })).text, /unsaved work of a person/);
    await s.call("save", { path: path.join(plugin.work, "named.fake") });
    assert.equal((await s.call("batch", { steps: [{ id: "new_project" }] })).error, false);
    assert.deepEqual(projects(plugin), ["named.fake"], "the draft is no longer needed");
  }));
});

describe("a page that goes away during the agent's work: every step happens once", () => {
  const steps = { steps: [{ id: "add", params: { item: "b" } }, { id: "add", params: { item: "c" } }] };
  for (const [how, leave] of [["closed", (page) => page.drop()], ["asleep", (page) => page.sleep()], ["hidden", (page) => page.hide()]]) {
    for (const moment of ["before the request", "before the answer", "before the snapshot"]) {
      test(`${how} ${moment}`, withPlugin(async (plugin) => {
        const { s, page } = await opened(plugin);
        page.faults[moment] = () => leave(page);
        const answer = await s.call("batch", steps);
        assert.equal(answer.error, false);
        assert.deepEqual(answer.json, [{ added: "b" }, { added: "c" }]);
        const state = await s.inspect();
        assert.deepEqual(state.items, ["a", "b", "c"]);
        assert.ok(!isPage(state));

        // It returns with what it had done of the call: that never counts.
        const { loads } = page;
        if (how === "hidden") await page.show();
        else {
          page.drop();
          page.asleep = false;
          await page.connect();
        }
        await page.settled();
        assert.equal(page.loads, loads + 1);
        assert.deepEqual(page.engine.doc.items, ["a", "b", "c"]);
        assert.deepEqual((await s.inspect()).items, ["a", "b", "c"]);
        assert.deepEqual(projects(plugin), ["p.fake"]);
      }));
    }
  }

  test("after the result: the step stays", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    await s.call("batch", steps);
    page.drop();
    assert.deepEqual((await s.inspect()).items, ["a", "b", "c"]);
  }));

  test("a call that writes a file", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    const out = path.join(plugin.work, "x.out");
    const exported = s.call("export", { path: out, ms: 800, wait: true });
    await delay(200);
    page.drop();
    assert.equal((await exported).error, false);
    assert.deepEqual(read(out).items, ["a"]);
    assert.equal((await s.call("jobs")).json.length, 1);
  }));

  test("a late answer of a lost page is dropped", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    const { lease } = page;
    page.faults["before the answer"] = () => page.hide();
    await s.call("add", { item: "b" });
    page.send({ type: "changed", lease, ...(await page.change()), person: true });
    await delay(300);
    assert.deepEqual((await s.inspect()).items, ["a", "b"]);
  }));

  test("the headless engine ends: it goes on from the last state", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    await s.call("add", { item: "b" });
    page.drop();
    const { pid } = await s.inspect();
    process.kill(pid, "SIGKILL");
    await waitFor(() => /headless engine ended/.test(plugin.log()), "the end of the engine");
    const state = await s.inspect();
    assert.deepEqual([state.items, state.dirty], [["a", "b"], true]);
    assert.notEqual(state.pid, pid);
  }));
});

describe("a page that returns", () => {
  const back = async (page) => {
    await page.connect();
    await page.settled();
  };

  test("with nothing new goes on without loading", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    page.drop();
    await back(page);
    assert.equal(page.loads, 1);
    assert.ok(isPage(await s.inspect()));
  }));

  test("loads what the agent did meanwhile", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    page.drop();
    await s.call("add", { item: "b" });
    await back(page);
    assert.deepEqual([page.loads, page.engine.doc.items], [2, ["a", "b"]]);
  }));

  test("brings the person's changes made without a connection", withPlugin(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    page.drop();
    await delay(200);
    await page.act("add", { item: "person" });
    await back(page);
    await waitFor(() => read(file).items.length === 2, "the change in the file");
    const seen = await s.call("inspect");
    assert.deepEqual([seen.json.items, page.loads], [["a", "person"], 1]);
    assert.match(seen.changed, /A person changed/);
  }));

  test("keeps them as a file when the project went on", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    page.drop();
    await delay(200);
    await page.act("add", { item: "person" });
    await s.call("add", { item: "b" });
    await back(page);
    assert.deepEqual(page.engine.doc.items, ["a", "b"]);
    const kept = projects(plugin).find((name) => /-window-/.test(name));
    assert.deepEqual(read(path.join(plugin.work, kept)).items, ["a", "person"]);
    assert.match(page.notes.join(), /went on while this page was away/);
    assert.match((await s.call("inspect")).note, new RegExp(kept.replace(/[()]/g, "\\$&")));
  }));
});

describe("work of a person", () => {
  test("without a file is kept in one draft until it has one", withPlugin(async (plugin) => {
    await plugin.open();
    const page = await FakePage.open(plugin);
    for (const item of ["x", "y"]) {
      await page.act("add", { item });
      await waitFor(() => projects(plugin).some((name) => read(path.join(plugin.work, name)).items.includes(item)), "the draft");
    }
    assert.equal(projects(plugin).length, 1);
    assert.match(projects(plugin)[0], /^Untitled-window-\d{8}-\d{6}\.fake$/);
    assert.equal(page.engine.path, null);

    // The application in the page saves into a folder of its own.
    fs.writeFileSync(path.join(plugin.work, "Film.fake"), "somebody else's");
    Object.assign(page.engine, { path: "/projects/Film.fake", dirty: false });
    await page.act("ui");
    await waitFor(() => page.engine.path === path.join(plugin.work, "Film (2).fake"), "the path on the machine");
    assert.deepEqual(projects(plugin).sort(), ["Film (2).fake", "Film.fake"]);
    assert.equal(fs.readFileSync(path.join(plugin.work, "Film.fake"), "utf8"), "somebody else's");
    const s = await plugin.session();
    await waitFor(async () => isPage(await s.inspect()), "the session to take the window");
    assert.equal((await s.inspect()).path, path.join(plugin.work, "Film (2).fake"));
  }));

  test("that cannot be written into the project's folder", withPlugin(async (plugin) => {
    const { page, s } = await opened(plugin);
    const gone = path.join(plugin.work, "sub", "q.fake");
    fs.mkdirSync(path.dirname(gone));
    await s.call("save", { path: gone });
    await waitFor(() => page.engine.path === gone, "the page to follow");
    fs.rmSync(path.dirname(gone), { recursive: true });
    await page.act("add", { item: "person" });
    await waitFor(() => /Nothing can be saved into .*sub/.test(page.project?.problem), "the message");
    const draft = projects(plugin).find((name) => /-window-/.test(name));
    assert.deepEqual(read(path.join(plugin.work, draft)).items, ["a", "person"]);
    assert.deepEqual((await s.inspect()).items, ["a", "person"]);
  }));

  test("is saved while an export waits for the machine, also when the page closes", withPlugin(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    const out = path.join(plugin.work, "x.out");
    const exported = s.call("export", { path: out, ms: 3_000, wait: true });
    await delay(300);
    page.send({ type: "export" });
    const opening = s.call("save_copy", { path: path.join(plugin.work, "copy.fake") }); // needs the machine too
    await page.act("add", { item: "b" });
    await page.act("add", { item: "c" });
    page.hide();
    page.ws.close();
    await waitFor(() => read(file).items.length === 3, "the person's work in the file", 1_000);
    await s.call("add", { item: "agent" });
    assert.ok(fs.existsSync(out));
    await Promise.all([exported, opening]);
    const own = path.join(plugin.work, "Untitled.out");
    await waitFor(() => fs.existsSync(own), "the person's export");
    assert.deepEqual(read(own).items.slice(0, 3), ["a", "b", "c"]);
    assert.deepEqual((await s.inspect()).items, ["a", "b", "c", "agent"]);
  }));

  test("counts when the page goes away right after it", withPlugin(async (plugin) => {
    const { file, page } = await opened(plugin);
    // Both messages in one packet.
    page.ws._socket.cork();
    await page.act("add", { item: "b" });
    page.hide();
    page.ws._socket.uncork();
    await waitFor(() => read(file).items.length === 2, "the person's work in the file");
    const { loads } = page;
    await page.show();
    await page.settled();
    await waitFor(() => !page.engine.dirty, "the page to know it is saved");
    assert.equal(page.loads, loads);
    assert.deepEqual(projects(plugin), ["p.fake"]);
  }));

  test("never leaves the folder by its name", withPlugin(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    const outside = fs.readdirSync(path.dirname(plugin.work));
    for (const [id, name] of [[1, ".."], [2, "."], [3, "x/.."]]) assert.match((await page.upload(id, name, Buffer.from("x"))).error, /not a file name/);
    page.engine.path = "/projects/..";
    await page.act("add", { item: "b" });
    await waitFor(() => /Nothing can be saved/.test(page.project?.problem), "the message");
    assert.deepEqual(fs.readdirSync(path.dirname(plugin.work)), outside);
    assert.deepEqual(read(file).items, ["a"]);
    const draft = projects(plugin).find((entry) => /-window-/.test(entry));
    assert.deepEqual(read(path.join(plugin.work, draft)).items, ["a", "b"]);
    assert.deepEqual((await s.inspect()).items, ["a", "b"]);
  }));

  test("an export and files from their device", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    page.send({ type: "export" });
    await waitFor(() => page.exports.some((e) => e.done), "the export");
    assert.deepEqual(read(page.exports.at(-1).path).items, ["a"]);
    assert.ok((await waitFor(() => plugin.file("Untitled.out"), "the file")).humanChangedAt);

    const bytes = Buffer.from("0123456789");
    for (const [id, expected] of [[1, "clip.mp4"], [2, "clip (2).mp4"]]) {
      const { media } = await page.upload(id, "../../clip.mp4", bytes);
      assert.equal(media.path, path.join(plugin.work, expected));
      assert.deepEqual(fs.readFileSync(media.path), bytes);
    }
    assert.match((await page.upload(3, "x", Buffer.alloc(5), 3)).error, /more bytes/);
    assert.equal((await page.upload(4, "empty", Buffer.alloc(0))).media.size, 0);

    page.send({ type: "upload", upload: 5, name: "half", size: 100 });
    await waitFor(() => fs.readdirSync(plugin.work).some((name) => name.startsWith(".workmux-upload")), "the unfinished file");
    page.drop();
    await waitFor(() => !fs.readdirSync(plugin.work).some((name) => name.startsWith(".workmux-upload")), "it to be cleaned up");

    fs.writeFileSync(path.join(plugin.work, "own.fake"), JSON.stringify({ items: ["own"], name: "own" }));
    await page.connect();
    await page.settled();
    page.send({ type: "open", path: path.join(plugin.work, "own.fake") });
    await waitFor(() => page.engine.doc.items[0] === "own", "the project");
    assert.match((await s.call("inspect")).changed, /was "Untitled" \(.*now it is "own" \(/);
  }));
});

describe("another project opened by a person", () => {
  const plain = /^A person changed the project/;
  const was = (from, to) => (text) => assert.ok(text?.startsWith(`The project open in the FakeCraft window was ${from}, now it is ${to}.`), text);
  const draftOf = (plugin, name) => projects(plugin).filter((file) => file.startsWith(`${name}-window-`)).map((file) => path.join(plugin.work, file));

  test("without a file: name and path of both, once, also after the window closed", withPlugin(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    await page.act("open_demo");
    const [demo] = await waitFor(() => draftOf(plugin, "Demo").length && draftOf(plugin, "Demo"), "the draft");
    was(`"Untitled" ("${file}")`, `"Demo" (not saved, kept in "${demo}")`)((await s.call("inspect")).changed);
    assert.equal((await s.call("inspect")).changed, undefined);
    assert.deepEqual(read(file).items, ["a"]);

    await page.act("new_project");
    await plugin.close();
    const seen = await s.call("inspect");
    was(`"Demo" (not saved, kept in "${demo}")`, `"Untitled" (not saved, kept in "${draftOf(plugin, "Untitled")[0]}")`)(seen.changed);
    assert.deepEqual([seen.json.items, seen.json.path], [[], null]);
    assert.equal((await s.call("inspect")).changed, undefined);
  }));

  test("leaves the draft of the project before it as it was", withPlugin(async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    const page = await FakePage.open(plugin);
    await page.act("add", { item: "person" });
    const [draft] = await waitFor(() => draftOf(plugin, "Untitled").length && draftOf(plugin, "Untitled"), "the draft");
    await s.call("inspect");
    await page.act("open_demo");
    await page.act("add", { item: "more" });
    await waitFor(() => draftOf(plugin, "Demo").some((name) => read(name).items.length === 2), "the work in the other project");
    assert.deepEqual(read(draft).items, ["a", "person"]);
    was(`"Untitled" (not saved, kept in "${draft}")`, `"Demo" (not saved, kept in "${draftOf(plugin, "Demo")[0]}")`)((await s.call("inspect")).changed);
    assert.equal(draftOf(plugin, "Demo").length, 1);
  }));

  test("from their device: both paths, and the work of the one before stays", withPlugin(async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    const page = await FakePage.open(plugin);
    await page.act("add", { item: "person" });
    await waitFor(() => draftOf(plugin, "Untitled").length, "the draft");
    await s.call("inspect");
    const own = path.join(plugin.work, "own.fake");
    fs.writeFileSync(own, JSON.stringify({ items: ["own"], name: "Own" }));
    page.send({ type: "open", path: path.join(plugin.work, "gone.fake") });
    await waitFor(() => /cannot be opened/.test(page.notes.join()), "the refusal");
    assert.equal((await s.call("inspect")).changed, undefined, "nothing was exchanged");
    page.send({ type: "open", path: own });
    await waitFor(() => page.engine.doc.items[0] === "own", "the project");
    const { changed } = await s.call("inspect");
    const kept = changed.match(/kept in ("[^"]+")/)[1];
    was(`"Untitled" (not saved, kept in ${kept})`, `"Own" ("${own}")`)(changed);
    await page.act("add", { item: "b" });
    await waitFor(() => read(own).items.length === 2, "the person's work in the file");
    assert.deepEqual(read(JSON.parse(kept)).items, ["a", "person"]);
  }));

  test("saving under another name and the agent's own steps are none", withPlugin(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    Object.assign(page.engine, { path: "/projects/Film.fake", dirty: false });
    await page.act("ui");
    const saved = path.join(plugin.work, "Film.fake");
    await waitFor(() => page.engine.path === saved, "the path on the machine");
    await page.act("add", { item: "b" });
    await waitFor(() => read(saved).items.length === 2, "the person's work");
    assert.match((await s.call("inspect")).changed, plain);
    // A name that cannot be written: the page keeps it, each change after it is still the same project.
    page.engine.path = "/projects/..";
    await page.act("ui");
    for (const item of ["c", "d"]) await page.act("add", { item });
    await waitFor(() => draftOf(plugin, "Untitled").some((name) => read(name).items.length === 4), "the draft");
    assert.equal(draftOf(plugin, "Untitled").length, 1);
    assert.match((await s.call("inspect")).changed, plain);
    await s.call("save", { path: saved });
    for (const [name, args] of [["open", { path: file }], ["batch", { steps: [{ id: "new_project" }] }]]) {
      assert.equal((await s.call(name, args)).changed, undefined, name);
      await page.settled();
      assert.equal((await s.call("inspect")).changed, undefined, name);
    }
  }));

  test("goes along when the version is switched", withPlugin(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    await page.act("open_demo");
    await choose(plugin, "cloud");
    page.drop();
    await plugin.person("open", { path: file });
    await plugin.person("open_demo");
    await choose(plugin, "browser");
    assert.match((await s.call("inspect")).changed, new RegExp(`^The project open .* was "Untitled" \\("${file}"\\), now it is "Demo" `));
  }));
});

describe("several pages and roles", () => {
  test("one page controls, another can take over", withPlugin(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    const second = await FakePage.open(plugin);
    await waitFor(() => second.role?.taken, "the role");
    await s.call("add", { item: "b" });
    await waitFor(() => second.engine.doc.items.length === 2, "the watcher to follow");
    assert.deepEqual([page.ran, second.ran], [["add"], []]);

    await second.act("add", { item: "not mine" });
    second.send({ type: "export" });
    second.send({ type: "open", path: file });
    assert.match((await second.upload(1, "x.bin", Buffer.from("x"))).error, /controls the window/);
    await delay(300);
    assert.deepEqual([read(file).items, (await s.inspect()).items, projects(plugin)], [["a"], ["a", "b"], ["p.fake"]]);
    second.send({ type: "reload" });
    await waitFor(() => second.engine.doc.items.length === 2, "the change to go");
    assert.match(second.notes.join(), /not kept/);

    second.send({ type: "take" });
    await waitFor(() => second.role.driver && !page.role.driver, "the change of control");
    await second.act("add", { item: "c" });
    await waitFor(() => read(file).items.length === 3, "its work in the file");
    second.drop();
    await waitFor(() => page.role.driver, "the first page to control again");
    await s.call("add", { item: "d" });
    assert.deepEqual(page.engine.doc.items, ["a", "b", "c", "d"]);
  }));

  test("somebody who only watches changes nothing", withPlugin(async (plugin) => {
    const s = await plugin.session();
    const file = path.join(plugin.work, "p.fake");
    await s.call("add", { item: "a" });
    await s.call("save", { path: file });
    await plugin.open();
    const page = await FakePage.open(plugin, VIEWER);
    const before = fs.readFileSync(file, "utf8");
    page.send({ type: "take" });
    await page.act("add", { item: "x" });
    page.send({ type: "snapshot", id: 1, ...(await page.change()) });
    page.send({ type: "export" });
    page.send({ type: "open", path: file });
    assert.match((await page.upload(1, "x.bin", Buffer.from("x"))).error, /controls the window/);
    page.drop();
    await delay(200);
    await page.act("add", { item: "y" });
    await page.connect();
    await page.settled();
    const ws = await socket(plugin, "status", VIEWER);
    ws.send("cloud");
    await delay(500);
    assert.equal(JSON.parse(await ws.first).version, "browser");
    assert.deepEqual(plugin.processes(), []);
    ws.terminate();
    const state = await s.inspect();
    assert.deepEqual([state.items, isPage(state), page.role.driver], [["a"], false, false]);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(projects(plugin), ["p.fake"]);
  }));
});

const choose = async (plugin, version) => {
  const ws = await socket(plugin, "status");
  await ws.first;
  let status = null;
  ws.on("message", (data) => (status = JSON.parse(data)));
  ws.send(version);
  await waitFor(() => status?.version === version && status.state === "open", `the ${version} version`);
  ws.terminate();
};

describe("the two versions", () => {
  for (const kind of ["saved", "unsaved", "unnamed"]) {
    test(`a ${kind} project there and back`, withPlugin(async (plugin) => {
      const s = await plugin.session();
      const file = kind === "unnamed" ? null : path.join(plugin.work, "p.fake");
      await s.call("add", { item: "a" });
      if (file) await s.call("save", { path: file });
      if (kind === "unsaved") await s.call("add", { item: "b" });
      const items = kind === "unsaved" ? ["a", "b"] : ["a"];
      const same = async (more = []) => {
        const state = await s.inspect();
        assert.deepEqual([state.items, state.path, state.dirty], [[...items, ...more], file, kind !== "saved" || more.length > 0]);
        return state;
      };
      await plugin.open();
      const page = await FakePage.open(plugin);
      assert.ok(isPage(await same()));
      await choose(plugin, "cloud");
      assert.equal((await same()).pid, plugin.appPid());
      await s.call("add", { item: "cloud" });
      page.drop();
      await choose(plugin, "browser");
      assert.deepEqual(plugin.processes(), []);
      await same(["cloud"]);
      const again = await FakePage.open(plugin);
      assert.deepEqual(again.engine.doc.items, [...items, "cloud"]);
      await plugin.close();
      await same(["cloud"]);
    }));
  }

  test("work without a session moves along, and stays as a file at the end", withPlugin(async (plugin) => {
    await plugin.open();
    await choose(plugin, "cloud");
    await plugin.person("add", { item: "person" });
    await choose(plugin, "browser");
    const page = await FakePage.open(plugin);
    assert.deepEqual(page.engine.doc.items, ["person"]);
    await choose(plugin, "cloud");
    assert.deepEqual((await plugin.person("inspect")).items, ["person"]);
    await choose(plugin, "browser");
    await plugin.close();
    assert.deepEqual(projects(plugin).map((name) => read(path.join(plugin.work, name)).items), [["person"]]);
    assert.deepEqual(running(plugin.dir, "fakecraft-cli"), []);
  }));

  test("a switch waits for an export, a close does not", withPlugin(async (plugin) => {
    const { s, page } = await opened(plugin);
    const out = path.join(plugin.work, "x.out");
    await s.call("export", { path: out, ms: 1_500 });
    const switched = choose(plugin, "cloud");
    await delay(300);
    assert.ok(isPage(await s.inspect()));
    await switched;
    assert.deepEqual(read(out).items, ["a"]);
    page.drop();
    await choose(plugin, "browser");
    const later = path.join(plugin.work, "y.out");
    await s.call("export", { path: later, ms: 1_500 });
    await plugin.close();
    assert.ok(!fs.existsSync(later));
    await waitFor(() => fs.existsSync(later), "the export to go on");
  }));

  test("the window moves to the session that works", withPlugin(async (plugin) => {
    const [a, b] = [await plugin.session(), await plugin.session()];
    await b.call("add", { item: "b" });
    await a.call("add", { item: "a" });
    await plugin.open();
    let page = await FakePage.open(plugin);
    assert.ok(isPage(await a.inspect()));
    await waitFor(async () => (await b.inspect()) && page.ws.readyState === page.ws.CLOSED, "the window to move", 25_000);
    page.drop();
    await plugin.reaches("open");
    page = await FakePage.open(plugin);
    assert.deepEqual([page.engine.doc.items, (await a.inspect()).items], [["b"], ["a"]]);
    assert.ok(isPage(await b.inspect()));
  }));
});

describe("files on ui.port", () => {
  const get = (plugin, name, headers = TOKEN) => fetch(`${plugin.ui}/${name}`, { headers });

  test("the application", withPlugin(async (plugin) => {
    await plugin.open();
    const index = await get(plugin, "app/index.html?host=parent");
    assert.match(await index.text(), /<head><script src="\.\.\/frame\.js"><\/script><\/head>/);
    const csp = index.headers.get("content-security-policy");
    assert.ok(csp.includes(`'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`));
    assert.doesNotMatch(csp.split("script-src")[1], /unsafe-inline/);
    assert.equal(index.headers.get("cache-control"), "no-cache");
    const wasm = await get(plugin, "app/app.wasm?v=1", { ...TOKEN, "accept-encoding": "gzip" });
    assert.deepEqual([wasm.headers.get("content-type"), wasm.headers.get("content-encoding")], ["application/wasm", "gzip"]);
    assert.match(wasm.headers.get("cache-control"), /immutable/);
    assert.deepEqual(Buffer.from(await wasm.arrayBuffer()), WASM);
    const plain = await get(plugin, "app/app.wasm", { ...TOKEN, "accept-encoding": "identity" });
    assert.equal(plain.headers.get("content-encoding"), null);
    assert.deepEqual(Buffer.from(await plain.arrayBuffer()), gunzipSync(gzipSync(WASM)));
    assert.deepEqual((await plugin.uiState()).webSocketPaths, ["/vnc", "/audio", "/status", "/page"]);
  }));

  test("nothing without the token", withPlugin(async (plugin) => {
    await plugin.open();
    for (const name of ["", "app/index.html", "app/app.wasm", "media/0", "frame.js"]) {
      for (const headers of [{}, { "x-workmux-ui-token": "wrong" }]) assert.equal((await get(plugin, name, headers)).status, 401);
    }
    for (const name of ["vnc", "audio", "status", "page"]) await assert.rejects(socket(plugin, name, {}), /HTTP 401/);
  }));

  test("media of the project, piece by piece", withPlugin(async (plugin) => {
    const s = await plugin.session();
    const clip = path.join(plugin.work, "clip.mp4");
    const link = path.join(plugin.work, "link.mp4");
    fs.writeFileSync(clip, "0123456789");
    const outside = path.join(plugin.dir, "outside.mp4");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(clip, link);
    const project = path.join(plugin.work, "p.fake");
    fs.writeFileSync(project, JSON.stringify({ items: [clip, link, outside, "/etc/passwd", "/gone.mp4"], name: "p" }));
    await s.call("open", { path: project });
    await plugin.open();
    const page = await FakePage.open(plugin, EDITOR);
    assert.deepEqual(page.media.map(({ path: file, name, size }) => [file, name, size]), [[clip, "clip.mp4", 10], [link, "link.mp4", 10]]);
    const [{ id }, { id: linked }] = page.media;
    const part = async (query, media = id) => {
      const res = await get(plugin, `media/${media}?${query}`);
      return res.ok ? res.text() : res.status;
    };
    assert.deepEqual([await part("offset=2&length=3"), await part("offset=9&length=1")], ["234", "9"]);
    for (const query of ["", "offset=0", "offset=-1&length=2", "offset=9&length=2", "offset=0&length=0", "offset=a&length=1", "offset=0&length=99999999"]) assert.equal(await part(query), 416, query);
    assert.equal(await part("offset=0&length=1", "0".repeat(32)), 404);
    fs.rmSync(link);
    fs.symlinkSync(outside, link);
    assert.equal(await part("offset=0&length=1", linked), 404, "a link that leads out of /work now");
    fs.writeFileSync(clip, "changed");
    assert.equal(await part("offset=0&length=1"), 404, "another file under the same name");
  }));
});
