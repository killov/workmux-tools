// Tests of the window of an application like EffectCraft (`STANDALONE` in plugin.mjs): one project without a name, no count of
// changes, no way to open a file as a new project, a render queue inside the project. The last part needs Chromium (see
// chromium.mjs) and runs the real page, web/browser.js, with an application in its frame that knows nothing of a page
// around it.
//
//   npm ci --prefix craft-common && npm ci --prefix craft-common/gui && node --test craft-common/test/standalone.test.mjs

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NO_CHROMIUM, startChromium } from "./chromium.mjs";
import { StandalonePage } from "./fake-page.mjs";
import { read } from "./fake-standalone-engine.mjs";
import { COMMON, STANDALONE, TOKEN, VIEWER, choose, delay, waitFor, withPlugin } from "./plugin.mjs";

const INDEX = "<html><head></head></html>";
const inBrowser = (run, index = INDEX) =>
  withPlugin(
    {
      gui: STANDALONE,
      prepare({ dir }) {
        fs.mkdirSync(path.join(dir, "web"));
        fs.writeFileSync(path.join(dir, "web", "index.html"), index);
      },
    },
    run,
  );

const listed = (plugin) => fs.readdirSync(plugin.work).filter((name) => !name.startsWith(".")).sort();
const batch = (...items) => ({ commands: items.map((item) => (typeof item === "string" ? { command: "add", params: { item } } : item)) });
const rendered = (file) => fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
const CHANGED = /A person changed the project/;

// A session with the saved project p.fake [a] in the open window.
async function shown(plugin) {
  const s = await plugin.session();
  const file = path.join(plugin.work, "p.fake");
  const run = (command, params = {}) => s.call("execute", { command, params });
  await run("add", { item: "a" });
  await run("save", { path: file });
  await plugin.open();
  return { s, run, file };
}

const opened = async (plugin) => ({ ...(await shown(plugin)), page: await StandalonePage.open(plugin) });

const comesBack = async (page) => {
  page.drop();
  page.asleep = false;
  await page.connect();
  await page.settled();
};

describe("a batch in the browser", () => {
  const steps = ["1", "2", "3", "4", "5"];
  const items = ["a", ...steps];

  test("runs in the page, a person sees every step", inBrowser(async (plugin) => {
    const { s, page } = await opened(plugin);
    assert.equal((await s.call("batch", batch(...steps))).error, false);
    assert.deepEqual([page.items, page.ran.length], [items, steps.length]);
    assert.deepEqual((await s.inspect()).items, items);
  }));

  for (const [how, leave] of [["closed", (page) => page.drop()], ["cut off", (page) => page.sleep()]]) {
    for (const moment of ["before the request", "before the answer", "before the snapshot"]) {
      test(`the page is ${how} ${moment}: every step is there once, and the page returns to it`, inBrowser(async (plugin) => {
        const { s, page } = await opened(plugin);
        page.faults[moment] = () => leave(page);
        assert.equal((await s.call("batch", batch(...steps))).error, false);
        assert.deepEqual((await s.inspect()).items, items);
        await comesBack(page);
        assert.deepEqual(page.items, items);
        assert.deepEqual((await s.inspect()).items, items);
      }));
    }
  }

  test("a command that holds others runs on the machine when one of them has to", inBrowser(async (plugin) => {
    const { s, run, page } = await opened(plugin);
    const group = (...commands) => run("group", { steps: commands.map((command) => ({ command, params: { item: "1" } })) });
    await group("add", "add");
    assert.deepEqual([page.ran, page.items], [["group"], ["a", "1", "1"]]);
    await group("add", "date");
    await waitFor(() => page.items.length === 5, "the page to show it");
    assert.deepEqual([page.ran.length, page.items, (await s.inspect()).items], [1, ["a", "1", "1", "1", "today"], ["a", "1", "1", "1", "today"]]);
  }));
});

test("a person's change is saved and told, what they look at is not", inBrowser(async (plugin) => {
  const { s, file, page } = await opened(plugin);
  await page.act("set_time", { time: 2 });
  await page.act("show", { item: "a" });
  const seen = await s.call("inspect");
  assert.deepEqual([seen.changed, seen.json.time, seen.json.dirty], [undefined, 2, false]);
  await page.act("add", { item: "person" });
  await waitFor(() => read(file).items.length === 2, "the person's work in the file");
  assert.match((await s.call("inspect")).changed, CHANGED);
  assert.equal((await s.call("inspect")).changed, undefined);
}));

describe("both versions", () => {
  const cycle = (prepare, check) =>
    inBrowser(async (plugin) => {
      const { s, run, page, file } = await opened(plugin);
      await prepare(run);
      const told = async () => {
        const seen = await s.call("inspect");
        const { items, path: at, dirty } = seen.json;
        return { items, at, dirty, note: seen.note };
      };
      const steps = [];
      for (const version of ["cloud", "browser"]) {
        await choose(plugin, version);
        if (version === "browser") await comesBack(page);
        else page.drop();
        steps.push(await told());
      }
      steps.push({ items: page.items });
      await plugin.close();
      steps.push(await told());
      await check({ plugin, steps, file });
    });

  for (const [what, prepare, items, dirty] of [
    ["a saved project", () => {}, ["a"], false],
    ["a saved project with unsaved work", (run) => run("add", { item: "agent" }), ["a", "agent"], true],
  ])
    test(`${what} goes to the cloud, back and out of the window`, cycle(prepare, ({ plugin, steps, file }) => {
      const state = { items, at: file, dirty, note: "" };
      assert.deepEqual(steps, [state, state, { items }, state]);
      assert.deepEqual(listed(plugin), ["p.fake"]);
    }));

  test("an empty project needs no file", cycle((run) => run("new"), ({ plugin, steps }) => {
    const state = { items: [], at: null, dirty: false, note: "" };
    assert.deepEqual(steps, [state, state, { items: [] }, state]);
    assert.deepEqual(listed(plugin), ["p.fake"]);
  }));

  test("a project without a file gets one, once, and the agent is told", cycle(async (run) => (await run("new"), await run("add", { item: "agent" })), ({ plugin, steps }) => {
    const [{ at, note }] = steps;
    const state = { items: ["agent"], at, dirty: false, note: "" };
    assert.match(path.basename(at), /^Untitled-window-.*\.fake$/);
    assert.ok(note.includes(at), note);
    assert.deepEqual(steps, [{ ...state, note }, state, { items: ["agent"] }, state]);
    assert.deepEqual(read(at).items, ["agent"]);
    assert.deepEqual(listed(plugin), [path.basename(at), "p.fake"].sort());
  }));
});

describe("a render queue inside the project", () => {
  for (const version of ["browser", "cloud"]) {
    test(`what is done is not rendered again (${version})`, inBrowser(async (plugin) => {
      const { s, run, page } = await opened(plugin);
      if (version === "cloud") {
        await choose(plugin, "cloud");
        page.drop();
      }
      const [first, second] = ["1.out", "2.out"].map((name) => path.join(plugin.work, name));
      await run("queue", { output: first });
      assert.equal((await run("render")).error, false);
      await run("queue", { output: second });
      assert.equal((await run("render")).error, false);
      assert.deepEqual([first, second].map((file) => rendered(file).length), [1, 1]);
      const seen = await s.call("inspect");
      assert.deepEqual([seen.changed, seen.json.items], [undefined, ["a"]]);
      assert.notEqual(rendered(first)[0].pid, plugin.appPid());
    }));
  }

  test("a person works on during a render in the browser, both are in the project", inBrowser(async (plugin) => {
    const { s, run, page, file } = await opened(plugin);
    const out = path.join(plugin.work, "1.out");
    await run("queue", { output: out });
    await run("render", { wait: false, ms: 1_500 });
    assert.deepEqual((await s.call("jobs")).json.running, [{ id: "render" }]);
    await page.act("add", { item: "person" });
    assert.match((await s.call("inspect")).changed, CHANGED);
    await waitFor(() => page.engine.doc.queue[0].status === "Done", "the page to see the result");
    assert.deepEqual([rendered(out).map(({ items }) => items), page.items, read(file).items], [[["a"]], ["a", "person"], ["a", "person"]]);
  }));

  test("a person works on during a render in the cloud and is told apart from it", inBrowser(async (plugin) => {
    const { s, run, page } = await opened(plugin);
    await choose(plugin, "cloud");
    page.drop();
    const out = path.join(plugin.work, "1.out");
    await run("queue", { output: out });
    const call = run("render", { ms: 1_000 });
    await delay(500);
    await plugin.person("add", { item: "person" });
    await call;
    assert.match((await s.call("inspect")).changed ?? (await call).changed, CHANGED);
    await run("render");
    assert.equal(rendered(out).length, 1);
  }));

  for (const version of ["browser", "cloud"]) {
    const rendering = (prepare, check) =>
      inBrowser(async (plugin) => {
        const { s, run, page } = await opened(plugin);
        const person = version === "cloud" ? (...args) => plugin.person(...args) : (...args) => page.act(...args);
        if (version === "cloud") {
          await choose(plugin, "cloud");
          page.drop();
        }
        const out = (name) => path.join(plugin.work, name);
        await prepare({ run, out });
        const call = run("render", { ms: 1_500 });
        await delay(700);
        await check({ s, run, person, out, call });
      });
    const times = (file) => (fs.existsSync(file) ? rendered(file).length : 0);

    test(`the result stays out of another project a person opens during a render (${version})`, rendering(
      ({ run, out }) => run("queue", { output: out("1.out") }),
      async ({ run, person, out, call }) => {
        await person("save");
        await person("new");
        // The same id and the same file: only the project is another one.
        await person("queue", { output: out("1.out") });
        assert.equal((await call).error, false);
        await run("render");
        assert.equal(times(out("1.out")), 2);
      },
    ));

    test(`what a person does to the queue during a render leaves the other items done (${version})`, rendering(
      async ({ run, out }) => {
        for (const name of ["1.out", "2.out", "3.out"]) await run("queue", { output: out(name) });
      },
      async ({ s, run, person, out, call }) => {
        await person("unqueue", { id: 3 });
        await person("queue", { output: out("4.out") });
        assert.match((await call).changed ?? (await s.call("inspect")).changed, CHANGED);
        await run("render");
        assert.deepEqual(["1.out", "2.out", "3.out", "4.out"].map((name) => times(out(name))), [1, 1, 1, 1]);
      },
    ));
  }

  test("an item the application of the cloud refuses to mark leaves the others done", inBrowser(async (plugin) => {
    const { s, run, page } = await opened(plugin);
    await choose(plugin, "cloud");
    page.drop();
    const [first, second] = ["1.out", "2.out"].map((name) => path.join(plugin.work, name));
    await run("queue", { output: first, locked: true });
    await run("queue", { output: second });
    assert.equal((await run("render")).error, false);
    assert.equal((await s.call("inspect")).changed, undefined);
    await run("render");
    assert.deepEqual([first, second].map((file) => rendered(file).length), [2, 1]);
  }));

  test("a render is answered as done when its result cannot be taken over", inBrowser(async (plugin) => {
    const { run } = await opened(plugin);
    const out = path.join(plugin.work, "1.out");
    await run("queue", { output: out });
    assert.equal((await run("render", { breaksCopy: true })).error, false);
    assert.equal(rendered(out).length, 1);
  }));

  test("the agent stops a render it does not wait for in the browser", inBrowser(async (plugin) => {
    const { s, run } = await opened(plugin);
    const out = path.join(plugin.work, "1.out");
    await run("queue", { output: out });
    await run("render", { wait: false, ms: 5_000 });
    const start = Date.now();
    assert.equal((await run("stop")).error, false);
    await run("date");
    assert.ok(Date.now() - start < 4_000);
    assert.deepEqual([(await s.inspect()).items, fs.existsSync(out)], [["a", "today"], false]);
  }));

  test("one that only starts stays in the application of the cloud", inBrowser(async (plugin) => {
    const { s, run, page } = await opened(plugin);
    await choose(plugin, "cloud");
    page.drop();
    const out = path.join(plugin.work, "1.out");
    await run("queue", { output: out });
    await run("render", { wait: false, ms: 500 });
    assert.equal((await s.call("jobs")).json.running.length, 1);
    await waitFor(() => fs.existsSync(out), "the render to end");
    assert.equal(rendered(out)[0].pid, plugin.appPid());
  }));
});

test("the Export button writes a new file every time and leaves the queue alone", inBrowser(async (plugin) => {
  const { run, page } = await opened(plugin);
  await run("queue", { output: path.join(plugin.work, "queued.out") });
  for (const name of ["p.out", "p (2).out"]) {
    page.exports = [];
    page.send({ type: "export" });
    await waitFor(() => page.exports.some(({ done }) => done), "the export");
    assert.deepEqual(read(path.join(plugin.work, name)), ["a"]);
  }
  assert.deepEqual(listed(plugin), ["p (2).out", "p.fake", "p.out"]);
}));

test("the port needs its token, a viewer changes nothing", inBrowser(async (plugin) => {
  const { s, file } = await opened(plugin);
  assert.equal((await fetch(`${plugin.ui}/`)).status, 401);
  assert.equal((await fetch(`${plugin.ui}/`, { headers: TOKEN })).status, 200);
  const settings = await fetch(`${plugin.ui}/app/fakecraft-config.json`, { headers: TOKEN });
  assert.deepEqual(await settings.json(), { startup: "empty" });
  const viewer = await StandalonePage.open(plugin, VIEWER);
  await viewer.act("add", { item: "viewer" });
  await delay(300);
  assert.deepEqual([(await s.inspect()).items, read(file).items, listed(plugin)], [["a"], ["a"], ["p.fake"]]);
}));

// The application in the frame. Its files are in one folder, it puts every file it gets into the open project, media of a
// project it opens are missing until they are relinked, and what it saves for a person is a download.
function application() {
  const stored = new Map();
  const copy = (value) => JSON.parse(JSON.stringify(value));
  let project = { doc: { items: [], view: null, queue: [] }, path: null, dirty: false, undo: 0 };
  let missing = new Set();
  let time = 0;
  const change = (item) => {
    project.doc.items.push(item);
    project.dirty = true;
    project.undo++;
  };
  const write = (path, download) => {
    const bytes = new TextEncoder().encode(JSON.stringify(project.doc));
    stored.set(path, bytes);
    if (download) Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob([bytes])), download: path.split("/").at(-1) }).click();
  };
  const commands = {
    inspect: () => ({ items: project.doc.items, path: project.path, dirty: project.dirty, time }),
    ui: () => ({ dialog: null }),
    add: ({ item }) => change(item),
    touch: () => (project.dirty = true),
    set_time: ({ time: to }) => (time = to),
    save_copy: ({ path }) => write(path, true),
    save({ path = project.path }) {
      if (!path) throw "no path";
      write(path, true);
      Object.assign(project, { path, dirty: false });
    },
    "file.open"({ path }) {
      project = { doc: JSON.parse(new TextDecoder().decode(stored.get(path))), path, dirty: false, undo: 0 };
      missing = new Set(project.doc.items.filter((item) => item.startsWith("/")));
    },
    "footage.missing": () => ({ missing: [...missing].map((path) => ({ item: path, path })) }),
    "footage.relink"({ item, path }) {
      if (stored.has(path)) missing.delete(item);
      Object.assign(project, { dirty: true, undo: project.undo + 1 });
    },
    "engine.batch": ({ steps }) => steps.forEach(({ command, params }) => commands[command](params)),
    "edit.purgeUndo": () => (project.undo = 0),
  };
  const execute = async (id, params) => copy(commands[id](params) ?? {});
  window.fakecraft = {
    execute,
    request: execute,
    readFile: (path) => stored.get(path),
    async addFile(file, name = file.name) {
      if (name.startsWith("bad")) throw "unknown format";
      const path = `/${name}`;
      stored.set(path, new Uint8Array(await file.arrayBuffer()));
      if (path.endsWith(".fake")) commands["file.open"]({ path });
      else change(path);
      return path;
    },
  };
  window.seen = () => ({ ...copy(project), missing: [...missing], text: Object.fromEntries([...stored].map(([path, bytes]) => [path, new TextDecoder().decode(bytes)])), storage: String(window.indexedDB) });
  setTimeout(() => (window.fakecraftLoad = { readyMs: 1 }), 200);
}
const APPLICATION = `<html><head></head><body><script>(${application})()</script></body></html>`;

describe("the page itself", { skip: NO_CHROMIUM }, () => {
  let chromium;
  before(async () => (chromium = await startChromium()));
  after(() => chromium.stop());

  const FRAME = `document.querySelector("#app iframe").contentWindow`;
  const inPage = (run) =>
    inBrowser(async (plugin) => {
      const session = await shown(plugin);
      const page = await chromium.open(`${plugin.ui}/`);
      const seen = () => page.eval(`${FRAME}.seen?.()`).catch(() => null);
      const has = (check, what) => waitFor(async () => { const now = await seen(); return now && check(now) && now; }, what);
      const person = (id, params) => page.eval(`(${FRAME}.dispatchEvent(new PointerEvent("pointerdown")), ${FRAME}.fakecraft.execute(${JSON.stringify(id)}, ${JSON.stringify(params)}))`);
      try {
        await has(({ path: at }) => at === session.file, "the project in the page");
        await run({ plugin, page, seen, has, person, ...session });
      } finally {
        await page.close();
      }
    }, APPLICATION);

  test("the agent's steps are in it at once, the person's in the file", inPage(async ({ s, seen, person, file }) => {
    assert.equal((await s.call("batch", batch("1", "2"))).error, false);
    assert.deepEqual((await seen()).doc.items, ["a", "1", "2"]);
    await person("add", { item: "person" });
    await waitFor(() => read(file).items.length === 4, "the person's work in the file");
    const told = await s.call("inspect");
    assert.match(told.changed, CHANGED);
    assert.deepEqual([told.json.items, told.json.path], [["a", "1", "2", "person"], file]);
    assert.equal((await seen()).storage, "undefined");
  }));

  test("two media of the same name stay two, connected with the project, in the file by their own paths", inPage(async ({ plugin, s, run, has, person, file }) => {
    const logos = ["one", "two"].map((name) => path.join(plugin.work, name, "logo.png"));
    for (const logo of logos) {
      fs.mkdirSync(path.dirname(logo));
      fs.writeFileSync(logo, path.basename(path.dirname(logo)));
    }
    fs.writeFileSync(path.join(plugin.work, "bad.png"), "bad");
    const items = [...logos, path.join(plugin.work, "bad.png")];
    for (const item of items) await run("add", { item });
    await run("save");
    const now = await has(({ doc, dirty, missing, undo }) => doc.items.length === 4 && !dirty && missing.length === 1 && !undo, "the media in the page");
    assert.deepEqual(now.doc.items.slice(1, 3).map((item) => now.text[item]), ["one", "two"]);
    assert.equal(new Set(now.doc.items).size, 4);
    await person("add", { item: "person" });
    await waitFor(() => read(file).items.length === 5, "the person's work in the file");
    assert.deepEqual([read(file).items, (await s.inspect()).items], [["a", ...items, "person"], ["a", ...items, "person"]]);
  }));

  test("a project without a file has none until a person saves it", inPage(async ({ plugin, s, run, has, person }) => {
    await run("new");
    await has(({ doc }) => !doc.items.length, "the empty project");
    await run("add", { item: "agent" });
    assert.deepEqual([(await s.inspect()).path, listed(plugin)], [null, ["p.fake"]]);
    await person("save", { path: "/mine.fake" });
    const file = path.join(plugin.work, "mine.fake");
    await waitFor(() => fs.existsSync(file), "the file");
    await waitFor(async () => (await s.inspect()).path === file, "the project under its path");
    assert.deepEqual([read(file).items, listed(plugin)], [["agent"], ["mine.fake", "p.fake"]]);
  }));

  test("a copy a person saves becomes a file, the project stays the same", inPage(async ({ plugin, s, person, file }) => {
    await person("save_copy", { path: "/copy.fake" });
    await waitFor(() => fs.existsSync(path.join(plugin.work, "copy.fake")), "the copy");
    assert.equal((await s.inspect()).path, file);
    assert.deepEqual(listed(plugin), ["copy.fake", "p.fake"]);
  }));

  test("an application that starts itself again gets the project back", inPage(async ({ s, run, has, page }) => {
    await run("add", { item: "agent" });
    await page.eval(`${FRAME}.location.reload()`);
    await has(({ doc }) => doc.items.length === 2, "the project in the page");
    await run("add", { item: "more" });
    assert.deepEqual((await s.inspect()).items, ["a", "agent", "more"]);
  }));

  test("reloaded in the middle of a batch it shows every step once", inPage(async ({ s, page, has }) => {
    const items = Array.from({ length: 20 }, (_, i) => String(i));
    const call = s.call("batch", batch(...items));
    await page.eval("location.reload()");
    assert.equal((await call).error, false);
    assert.deepEqual((await s.inspect()).items, ["a", ...items]);
    await has(({ doc }) => doc.items.length === 21, "the page to return to it");
  }));
});

test("sync checks the keys of such an application", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craftsync-"));
  const problems = (gui) => {
    fs.writeFileSync(path.join(root, "own", "gui.json"), JSON.stringify(gui));
    return spawnSync(process.execPath, [path.join(COMMON, "sync.mjs")], { encoding: "utf8", env: { ...process.env, CRAFT_SYNC_ROOT: root } }).stderr;
  };
  const { calls, web, state, results } = STANDALONE;
  try {
    fs.mkdirSync(path.join(root, "own"));
    assert.equal(problems(STANDALONE), "");
    assert.match(problems({ ...STANDALONE, calls: { ...calls, new: undefined } }), /gui\.calls/);
    assert.match(problems({ ...STANDALONE, state: { ...state, name: 1 } }), /gui\.state/);
    assert.match(problems({ ...STANDALONE, emptyState: { layers: [] } }), /gui\.emptyState/);
    assert.match(problems({ ...STANDALONE, viewKeys: [] }), /gui\.viewKeys/);
    assert.match(problems({ ...STANDALONE, jobList: undefined }), /gui\.jobFinished/);
    assert.match(problems({ ...STANDALONE, results: { ...results, settle: undefined } }), /gui\.results/);
    assert.match(problems({ ...STANDALONE, web: { ...web, standalone: undefined } }), /gui\.web\.commands/);
    assert.match(problems({ ...STANDALONE, web: { ...web, settings: { "../x.json": {} } } }), /gui\.web\.settings/);
    assert.match(problems({ ...STANDALONE, web: { ...web, page: "set_property" } }), /gui\.web\.page/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
