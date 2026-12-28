// Tests of the window of an application like DeckCraft (`NAMED` in plugin.mjs): no count of changes, no token, tabs that
// nothing switches between, a page that names a project by itself. The last part needs Chromium (see chromium.mjs) and runs
// the real page, web/browser.js, with an application of a few lines in its frame.
//
//   npm ci --prefix craft-common && npm ci --prefix craft-common/gui && node --test craft-common/test/named.test.mjs

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { NO_CHROMIUM, startChromium } from "./chromium.mjs";
import { decode, encode } from "./fake-inline-engine.mjs";
import { NamedPage } from "./fake-page.mjs";
import { COMMON, NAMED, TOKEN, VIEWER, choose, delay, running, waitFor, withPlugin } from "./plugin.mjs";

const INDEX = "<html><head></head></html>";
const inBrowser = (run, index = INDEX) =>
  withPlugin(
    {
      gui: NAMED,
      prepare({ dir }) {
        fs.mkdirSync(path.join(dir, "web"));
        fs.writeFileSync(path.join(dir, "web", "index.html"), index);
      },
    },
    run,
  );
const inCloud = (run) => withPlugin({ gui: NAMED, web: null }, run);

const TOO_LARGE = 12 * 1024 * 1024;
const itemsIn = (file) => decode(fs.readFileSync(file));
const listed = (plugin) => fs.readdirSync(plugin.work).filter((name) => name !== ".workmux-window.json").sort();
const batch = (...items) => ({ commands: items.map((item) => (typeof item === "string" ? { command: "add", params: { item } } : item)) });

// A session with the saved document p.fake [a] in the open window.
async function shown(plugin) {
  const s = await plugin.session();
  const file = path.join(plugin.work, "p.fake");
  const run = (command, params = {}) => s.call("execute", { command, params });
  await run("add", { item: "a" });
  await run("save", { path: file });
  await plugin.open();
  return { s, run, file };
}

const opened = async (plugin) => ({ ...(await shown(plugin)), page: await NamedPage.open(plugin) });

const comesBack = async (page) => {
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
        page.drop();
        page.asleep = false;
        await comesBack(page);
        assert.deepEqual(page.items, items);
        assert.deepEqual((await s.inspect()).items, items);
      }));
    }
  }

  test("with a step the page cannot do it runs on the machine, once", inBrowser(async (plugin) => {
    const { s, page } = await opened(plugin);
    assert.equal((await s.call("batch", batch("1", { command: "date" }, "2"))).error, false);
    assert.deepEqual(page.ran, []);
    await waitFor(() => page.items.length === 4, "the page to show it");
    assert.deepEqual([page.items, (await s.inspect()).items], [["a", "1", "today", "2"], ["a", "1", "today", "2"]]);
  }));
});

describe("changes without a count", () => {
  test("a person's work is saved and told, looking at it is not a change", inBrowser(async (plugin) => {
    const { s, file, page } = await opened(plugin);
    await page.act("add", { item: "person" });
    await waitFor(() => itemsIn(file).length === 2, "the person's work in the file");
    const seen = await s.call("inspect");
    assert.match(seen.changed, /A person changed the project/);
    assert.deepEqual([seen.json.items, seen.json.dirty], [["a", "person"], false]);
    await page.act("set_space", { space: "Notes" });
    assert.equal((await s.call("inspect")).changed, undefined);
  }));

  test("the desktop application tells them as well", inCloud(async (plugin) => {
    const { s } = await shown(plugin);
    await plugin.person("add", { item: "person" });
    assert.match((await s.call("inspect")).changed, /A person changed/);
    assert.equal((await s.call("inspect")).changed, undefined);
    assert.deepEqual(listed(plugin), ["p.fake"], "no copies are left in /work");
  }));
});

describe("both versions", () => {
  const large = "x".repeat(TOO_LARGE);
  for (const [what, prepare, items, name, dirty] of [
    ["a saved document", () => {}, ["a"], "p", false],
    ["a saved document with unsaved work", (run) => run("add", { item: "agent" }), ["a", "agent"], "p", true],
    ["a document without a file", async (run) => (await run("new"), await run("add", { item: "agent" })), ["agent"], "Untitled2", true],
  ]) {
    test(`${what} goes to the cloud, back and out of the window`, inBrowser(async (plugin) => {
      const { s, run, page } = await opened(plugin);
      await prepare(run);
      const { path: docPath } = await s.inspect();
      const told = ({ items: now, path: at, title, dirty: unsaved }) => [now, at, title, unsaved];
      await choose(plugin, "cloud");
      page.drop();
      const inWindow = await s.inspect();
      assert.equal(inWindow.pid, plugin.appPid());
      assert.deepEqual(told(inWindow), [items, docPath, name, dirty]);
      await run("add", { item: "cloud" });
      await choose(plugin, "browser");
      await comesBack(page);
      assert.deepEqual(told(await s.inspect()), [[...items, "cloud"], docPath, name, true]);
      assert.deepEqual(page.items, [...items, "cloud"]);
      await plugin.close();
      assert.deepEqual(told(await s.inspect()), [[...items, "cloud"], docPath, name, true]);
      assert.deepEqual(listed(plugin), ["p.fake"]);
    }));
  }

  test("a large document without a file gets one, once", inBrowser(async (plugin) => {
    const { s, run, page } = await opened(plugin);
    await run("new");
    await run("fill", { size: TOO_LARGE });
    await choose(plugin, "cloud");
    page.drop();
    const seen = await s.call("inspect");
    const { path: docPath, dirty } = seen.json;
    assert.deepEqual([path.dirname(docPath), dirty], [plugin.work, false]);
    assert.deepEqual(itemsIn(docPath), [large]);
    await choose(plugin, "browser");
    await comesBack(page);
    assert.equal((await s.inspect()).path, docPath);
    assert.deepEqual(listed(plugin), ["p.fake", path.basename(docPath)].sort());
  }));

  test("an export of a large document without a file leaves none", inCloud(async (plugin) => {
    const { run } = await shown(plugin);
    await run("new");
    await run("fill", { size: TOO_LARGE });
    const out = path.join(plugin.work, "p.out");
    assert.equal((await run("export", { path: out })).error, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")).items, [large]);
    assert.deepEqual(listed(plugin), ["p.fake", "p.out"]);
  }));
});

describe("the desktop application", () => {
  test("a file dialog that keeps a call from its answer is closed and told", inCloud(async (plugin) => {
    const { s, run } = await shown(plugin);
    await run("new");
    await run("add", { item: "agent" });
    const refused = await run("save");
    assert.equal(refused.error, true);
    assert.match(refused.text, /dialog/);
    assert.deepEqual(running(plugin.dir, "zenity"), []);
    assert.deepEqual((await s.inspect()).items, ["agent"]);
  }));

  test("a file dialog a person left open does not keep the project in the window", inCloud(async (plugin) => {
    const { s } = await shown(plugin);
    await plugin.person("add", { item: "person" });
    await plugin.person("file dialog");
    await plugin.close();
    assert.deepEqual((await s.inspect()).items, ["a", "person"]);
  }));

  test("unsaved work in every other tab becomes a file when it closes", inCloud(async (plugin) => {
    const { s } = await shown(plugin);
    for (const item of ["one", "two"]) {
      await plugin.person("new");
      await plugin.person("add", { item });
    }
    await plugin.close();
    assert.deepEqual((await s.inspect()).items, ["two"]);
    const kept = listed(plugin).filter((name) => name !== "p.fake");
    assert.deepEqual(kept.map((name) => itemsIn(path.join(plugin.work, name))), [["one"]]);
  }));

  test("after a crash its autosaves are kept under the names of the projects", inCloud(async (plugin) => {
    const { s } = await shown(plugin);
    await plugin.person("new");
    await plugin.person("add", { item: "other" });
    process.kill(plugin.appPid(), "SIGKILL");
    await plugin.reaches("error");
    assert.equal((await s.call("inspect")).error, false);
    const [kept] = listed(plugin).filter((name) => name !== "p.fake");
    assert.match(kept, /^Untitled\d+-window-/);
    assert.deepEqual(itemsIn(path.join(plugin.work, kept)), ["other"]);
  }));
});

test("the port needs its token, a viewer changes nothing", inBrowser(async (plugin) => {
  const { s, file } = await opened(plugin);
  assert.equal((await fetch(`${plugin.ui}/`)).status, 401);
  assert.equal((await fetch(`${plugin.ui}/`, { headers: TOKEN })).status, 200);
  const viewer = await NamedPage.open(plugin, VIEWER);
  await viewer.act("add", { item: "viewer" });
  await delay(300);
  assert.deepEqual([(await s.inspect()).items, itemsIn(file), listed(plugin)], [["a"], ["a"], ["p.fake"]]);
}));

// The application in the frame: it starts with an empty document and gives a project the name of the file it came in.
function application() {
  const TAIL = "\xff\x00\xfe";
  const tabs = [];
  let front = -1;
  const tell = (message) => parent.postMessage(message, location.origin);
  const add = (title, items = []) => (front = tabs.push({ title, items, path: null, dirty: false }) - 1);
  const commands = {
    inspect() {
      if (!tabs[front]) throw new Error("no document open");
      const { title, path, dirty, items } = tabs[front];
      return { title, path, dirty, items, space: "Model" };
    },
    read: () => ({ data: btoa(`FAKE${JSON.stringify(tabs[front].items)}${TAIL}`) }),
    new: () => add("Untitled"),
    close: () => (tabs.splice(front, 1), (front = tabs.length - 1)),
    open_bytes: ({ file, data }) => add(file.replace(/\.[^.]*$/, ""), JSON.parse(atob(data).slice(4, -TAIL.length))),
    save_as() {
      const tab = tabs[front];
      Object.assign(tab, { path: tab.path ?? `${tab.title}.fake`, dirty: false });
      tell({ type: "fakecraft:save", name: tab.path, saveAs: true, bytes: new Uint8Array(1) });
    },
    add: ({ item }) => Object.assign(tabs[front], { items: [...tabs[front].items, item], dirty: true }),
    setup: () => (tabs[front].dirty = true),
    set_space() {},
    ui: () => ({ dialog: null }),
  };
  const execute = async (id, params) => commands[id](params) ?? {};
  // A picture a person picks or drops becomes an item.
  const insert = ([{ name }]) => commands.add({ item: name });
  const input = document.body.appendChild(Object.assign(document.createElement("input"), { type: "file" }));
  input.addEventListener("change", () => insert(input.files));
  document.body.addEventListener("drop", (event) => insert(event.dataTransfer.files));
  add("Untitled");
  window.fakecraft = { execute, request: execute, tabs };
  tell({ type: "fakecraft:ready" });
}
const APPLICATION = `<html><head></head><body><script>(${application})()</script></body></html>`;

// The network between the page and the plugin.
async function network(target) {
  const { hostname, port } = new URL(target);
  const sockets = new Set();
  let isCut = false;
  const server = net.createServer((near) => {
    if (isCut) return near.destroy();
    const far = net.connect(port, hostname);
    for (const [socket, other] of [[near, far], [far, near]]) {
      sockets.add(socket);
      socket.on("error", () => {}).on("close", () => (sockets.delete(socket), other.destroy()));
      socket.pipe(other);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cut = () => {
    isCut = true;
    for (const socket of sockets) socket.destroy();
  };
  return { url: `http://127.0.0.1:${server.address().port}`, cut, heal: () => (isCut = false), close: () => (cut(), server.close()) };
}

describe("the page itself", { skip: NO_CHROMIUM }, () => {
  let chromium;
  before(async () => (chromium = await startChromium()));
  after(() => chromium.stop());

  const FRAME = `document.querySelector("#app iframe").contentWindow`;
  const inPage = (run) =>
    inBrowser(async (plugin) => {
      const { s, run: execute, file } = await shown(plugin);
      const line = await network(plugin.ui);
      const page = await chromium.open(`${line.url}/`);
      const tabs = () => page.eval(`${FRAME}.fakecraft?.tabs.map(({ path, items, dirty }) => ({ path, items, dirty }))`).catch(() => null);
      const has = (check, what) => waitFor(async () => ((await tabs()) ?? []).some(check), what);
      const person = (item) => page.eval(`(${FRAME}.dispatchEvent(new PointerEvent("pointerdown")), ${FRAME}.fakecraft.execute("add", { item: ${JSON.stringify(item)} }))`);
      try {
        await has(({ path: at }) => at === "p.fake", "the project in the page");
        await run({ plugin, s, run: execute, file, page, tabs, has, person, line });
      } finally {
        await page.close();
        line.close();
      }
    }, APPLICATION);

  test("shows the project under its name and nothing next to it", inPage(async ({ tabs, s, file }) => {
    assert.deepEqual(await tabs(), [{ path: "p.fake", items: ["a"], dirty: false }]);
    assert.equal((await s.inspect()).path, file);
  }));

  test("on a phone it is scaled down, and can be zoomed and moved", inPage(async ({ page }) => {
    await page.resize(390, 844, true);
    const seen = () => page.eval(`(({ x, y, width }) => [x, y - document.getElementById("app").getBoundingClientRect().y, width].map(Math.round))(document.querySelector("#app iframe").getBoundingClientRect())`);
    const shows = (wanted) => waitFor(async () => String(await seen()) === String(wanted), wanted);
    const press = async () => page.touch([await page.eval(`(({ x, y }) => [x + 10, y + 10])(document.getElementById("zoom").getBoundingClientRect())`)]);
    await shows([0, 0, 390]);
    await press();
    await shows([0, 0, 780]);
    await page.touch([[300, 600]], [[250, 500]], [[200, 400]]);
    await shows([-100, -200, 780]);
    await press();
    assert.equal(await page.eval(`document.getElementById("pan").hidden`), true);
    await shows([-100, -200, 780]);
    await page.resize(1_200, 800);
    await shows([0, 0, 1_200]);
    assert.equal(await page.eval(`document.getElementById("zoom").hidden`), true);
  }));

  test("the agent's steps are in it at once, the person's in the file", inPage(async ({ s, tabs, person, file }) => {
    assert.equal((await s.call("batch", batch("1", "2"))).error, false);
    assert.deepEqual((await tabs())[0].items, ["a", "1", "2"]);
    await person("person");
    await waitFor(() => itemsIn(file).length === 4, "the person's work in the file");
    const seen = await s.call("inspect");
    assert.match(seen.changed, /A person changed the project/);
    assert.deepEqual([seen.json.items, seen.json.dirty], [["a", "1", "2", "person"], false]);
  }));

  const LONG_MS = 20_000;
  const later = (page) => page.eval(`{ const { now } = Date; Date.now = () => now() + ${LONG_MS}; }`);
  for (const [how, give] of [
    ["picks", `const input = app.document.querySelector("input"); input.files = data.files; input.dispatchEvent(new app.Event("change", { bubbles: true }));`],
    ["drops", `app.document.body.dispatchEvent(new app.DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));`],
  ])
    test(`a picture a person ${how} long after the last input is theirs`, inPage(async ({ page, s, run, file }) => {
      // With a step of the agent that is not saved the state around the project stays the same.
      await run("add", { item: "agent" });
      await page.eval(`${FRAME}.dispatchEvent(new PointerEvent("pointerdown"))`);
      await delay(500);
      await later(page);
      await delay(500);
      await page.eval(`{ const app = ${FRAME}; const data = new app.DataTransfer(); data.items.add(new app.File(["x"], "photo.png")); ${give} }`);
      await waitFor(() => itemsIn(file).includes("photo.png"), "the picture in the file");
      const seen = await s.call("inspect");
      assert.match(seen.changed, /A person changed the project/);
      assert.deepEqual(seen.json.items, ["a", "agent", "photo.png"]);
    }));

  const isOffline = (page) => waitFor(async () => /Disconnected/.test((await page.see()).bar), "the page to notice the outage");

  test("what a person did in an outage is taken over long after their last input", inPage(async ({ page, s, file, person, line }) => {
    line.cut();
    await isOffline(page);
    await person("person");
    await later(page);
    line.heal();
    await waitFor(() => itemsIn(file).includes("person"), "the person's work in the file");
    const seen = await s.call("inspect");
    assert.match(seen.changed, /A person changed the project/);
    assert.deepEqual(seen.json.items, ["a", "person"]);
  }));

  test("so is what they did when the outage came before the page could confirm the project", inPage(async ({ plugin, page, s, run, has, file, person, line }) => {
    await page.eval(`{ const { send } = WebSocket.prototype; WebSocket.prototype.send = function (data) { if (!/^{"type":"loaded"/.test(data)) send.call(this, data); }; }`);
    await run("date");
    await has(({ items }) => items.includes("today"), "the agent's step in the page");
    await delay(500);
    line.cut();
    await isOffline(page);
    await person("person");
    line.heal();
    await waitFor(() => itemsIn(file).includes("person"), "the person's work in the file");
    assert.deepEqual([(await s.inspect()).items, listed(plugin)], [["a", "today", "person"], ["p.fake"]]);
  }));

  test("two projects of the same name do not take each other's place", inPage(async ({ plugin, s, run, page, tabs, has, person, file }) => {
    // The person has the project in another tab too.
    await page.eval(`${FRAME}.fakecraft.execute("new")`);
    await person("draft");
    await waitFor(async () => (await s.inspect()).items[0] === "draft", "the person's new project");
    const twin = path.join(plugin.work, "folder", "p.fake");
    fs.mkdirSync(path.dirname(twin));
    fs.writeFileSync(twin, encode(["twin"]));
    await run("open", { path: twin });
    await has(({ items }) => items[0] === "twin", "the other project in the page");
    assert.deepEqual((await tabs()).map(({ path: at }) => at), ["p.fake", "p (2).fake"]);
    await run("add", { item: "agent" });
    await person("person");
    await waitFor(() => itemsIn(twin).length === 3, "the person's work in the file");
    assert.deepEqual([itemsIn(twin), itemsIn(file), (await s.inspect()).path], [["twin", "agent", "person"], ["a"], twin]);
  }));

  test("reloaded in the middle of a batch it shows every step once", inPage(async ({ plugin, s, page, has }) => {
    const items = Array.from({ length: 20 }, (_, i) => String(i));
    const call = s.call("batch", batch(...items));
    await page.eval("location.reload()");
    assert.equal((await call).error, false);
    assert.deepEqual((await s.inspect()).items, ["a", ...items]);
    await has((tab) => tab.items.length === 21, "the page to return to it");
    assert.deepEqual(plugin.processes(), []);
  }));
});

test("sync checks the keys of such an application", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craftsync-"));
  const problems = (gui) => {
    fs.writeFileSync(path.join(root, "own", "gui.json"), JSON.stringify(gui));
    return spawnSync(process.execPath, [path.join(COMMON, "sync.mjs")], { encoding: "utf8", env: { ...process.env, CRAFT_SYNC_ROOT: root } }).stderr;
  };
  const { args } = NAMED.bridge;
  try {
    fs.mkdirSync(path.join(root, "own"));
    assert.equal(problems(NAMED), "");
    for (const bridge of [{ args }, { args, token: true }, { args, token: false, tokenEnv: "TOKEN" }]) assert.match(problems({ ...NAMED, bridge }), /gui\.bridge/);
    assert.match(problems({ ...NAMED, state: { ...NAMED.state, revision: "revision" } }), /gui\.state/);
    assert.match(problems({ ...NAMED, contentRevision: undefined }), /gui\.state/);
    assert.match(problems({ ...NAMED, contentRevision: false }), /gui\.contentRevision/);
    assert.match(problems({ ...NAMED, copyInWork: 1 }), /gui\.copyInWork/);
    assert.match(problems({ ...NAMED, blockingDialogs: "yes" }), /gui\.blockingDialogs/);
    assert.match(problems({ ...NAMED, crashCopies: { ...NAMED.crashCopies, title: 1 } }), /gui\.crashCopies/);
    assert.match(problems({ ...NAMED, calls: { ...NAMED.calls, new: undefined } }), /gui\.calls/);
    assert.match(problems({ ...NAMED, web: { ...NAMED.web, openAccept: "" } }), /gui\.web\.openAccept/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
