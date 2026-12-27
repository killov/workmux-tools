// Tests of the window of an application like DesignCraft (`LAYOUT` in plugin.mjs): only the cloud version, headless it
// starts with an empty document, a document as bytes has to be small, commands come also as a script.
//
//   npm ci --prefix craft-common && npm ci --prefix craft-common/gui && node --test craft-common/test/layout.test.mjs

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { decode } from "./fake-inline-engine.mjs";
import { COMMON, HANDSHAKE, KEY, LAYOUT, TOKEN, VIEWER, delay, running, socket, waitFor, withPlugin } from "./plugin.mjs";

const inCloud = (run) => withPlugin({ gui: LAYOUT }, run);

const itemsIn = (file) => decode(fs.readFileSync(file));
const listed = (plugin) => fs.readdirSync(plugin.work).filter((name) => name !== ".workmux-window.json").sort();
const told = ({ items, path: at, title, dirty }) => [items, at, title, dirty];

async function started(plugin) {
  const s = await plugin.session();
  return { s, run: (command, params = {}) => s.call("execute", { command, params }), file: path.join(plugin.work, "p.fake") };
}

// A session with the saved document p.fake [a] in the open window.
async function shown(plugin) {
  const session = await started(plugin);
  await session.run("add", { item: "a" });
  await session.run("save", { path: session.file });
  await plugin.open();
  return session;
}

describe("into the window and back", () => {
  for (const [what, prepare, expected] of [
    ["the document the engine started with", () => {}, () => [[], null, "Untitled1", false]],
    ["an empty document of the agent", (run) => run("new"), () => [[], null, "Untitled2", true]],
    ["a document without a file", async (run) => (await run("new"), await run("add", { item: "agent" })), () => [["agent"], null, "Untitled2", true]],
    ["a saved document", async (run, file) => (await run("add", { item: "a" }), await run("save", { path: file })), (file) => [["a"], file, "p", false]],
    ["a saved document with unsaved work", async (run, file) => (await run("add", { item: "a" }), await run("save", { path: file }), await run("add", { item: "agent" })), (file) => [["a", "agent"], file, "p", true]],
  ]) {
    test(`goes ${what}`, inCloud(async (plugin) => {
      const { s, run, file } = await started(plugin);
      await prepare(run, file);
      const files = listed(plugin);
      await plugin.open();
      const inWindow = await s.call("inspect");
      assert.equal(inWindow.json.pid, plugin.appPid());
      assert.deepEqual(told(inWindow.json), expected(file));
      assert.deepEqual([inWindow.changed, inWindow.note], [undefined, ""]);
      await plugin.close();
      const after = await s.call("inspect");
      assert.deepEqual(told(after.json), expected(file));
      assert.deepEqual([after.changed, after.note], [undefined, ""]);
      assert.deepEqual(listed(plugin), files);
      if (files.length) assert.deepEqual(itemsIn(file), ["a"], "the file is as it was");
    }));
  }

  test("only a document above gui.maxBytes gets a file for it", inCloud(async (plugin) => {
    const { s, run } = await started(plugin);
    await run("fill", { size: LAYOUT.maxBytes - 1_000 });
    await plugin.open();
    assert.equal((await s.inspect()).path, null);
    await run("fill", { size: 2_000 });
    await plugin.close();
    const seen = await s.call("inspect");
    const { path: docPath, dirty } = seen.json;
    assert.match(seen.note, /too large to move without a file/);
    assert.deepEqual([listed(plugin), dirty], [[path.basename(docPath)], false]);
    assert.equal(itemsIn(docPath).length, 2);
  }));
});

describe("a batch of the agent", () => {
  const steps = ["1", "2", "3", "4", "5"];

  for (const [how, leave] of [["is closed", (page) => page.close()], ["loses its connection", (page) => page.terminate()]])
    test(`does every step once when the page ${how} in the middle`, inCloud(async (plugin) => {
      const { s } = await shown(plugin);
      const received = path.join(plugin.state, "run", "vnc.received");
      const page = await socket(plugin, "vnc");
      page.send(Buffer.concat([HANDSHAKE, KEY]));
      const commands = steps.flatMap((item) => [{ command: "add", params: { item } }, { command: "wait", params: { ms: 100 } }]);
      const call = s.call("batch", { commands });
      await waitFor(async () => (await plugin.person("inspect")).items.includes("2"), "the person to see the second step");
      leave(page);
      assert.equal((await call).error, false);
      assert.deepEqual((await s.inspect()).items, ["a", ...steps]);
      fs.rmSync(received, { force: true });
      const again = await socket(plugin, "vnc");
      again.send(HANDSHAKE);
      await waitFor(() => fs.existsSync(received), "the picture to be asked for again");
      assert.deepEqual((await plugin.person("inspect")).items, ["a", ...steps]);
      again.terminate();
    }));
});

describe("a person next to the agent", () => {
  test("another tab is another project, also under the same name", inCloud(async (plugin) => {
    const { s, run } = await started(plugin);
    await run("new");
    await run("add", { item: "agent" });
    await plugin.open();
    await s.inspect();
    await plugin.person("new");
    await plugin.person("add", { item: "person" });
    const seen = await s.call("inspect");
    assert.deepEqual([seen.json.title, seen.json.items], ["Untitled2", ["person"]]);
    assert.match(seen.changed, /was "Untitled2" \(not saved to a file\), now it is "Untitled2"/);
  }));

  test("what the application adds by itself is not theirs", inCloud(async (plugin) => {
    const { s, run } = await shown(plugin);
    assert.equal((await run("link")).error, false);
    const seen = await s.call("inspect");
    assert.deepEqual([seen.json.items, seen.changed], [["a", "link", "digest"], undefined]);
  }));

  test("a script does not discard their work", inCloud(async (plugin) => {
    const { s, run } = await shown(plugin);
    await plugin.person("add", { item: "person" });
    for (const refused of [
      await s.call("script", { text: "close" }),
      await run("script", { text: 'add {"item": "b"}\nclose {}' }),
      await s.call("batch", { commands: [{ command: "add", params: { item: "b" } }, { command: "script", params: { text: "close" } }] }),
      await run("script", { text: 'script {"text": "close"}' }),
    ]) {
      assert.equal(refused.error, true);
      assert.match(refused.text, /unsaved work of a person/);
    }
    assert.equal((await run("script", { text: 'add {"item": "disclose close-up"}' })).error, false);
    assert.deepEqual((await s.inspect()).items, ["a", "person", "disclose close-up"]);
    await run("save");
    assert.equal((await run("script", { text: "close" })).error, false);
  }));

  test("a file dialog that opens after the answer is closed and told", inCloud(async (plugin) => {
    const { s, run } = await shown(plugin);
    const refused = await run("place");
    assert.equal(refused.error, true);
    assert.match(refused.text, /opened a dialog/);
    await waitFor(() => !running(plugin.dir, "zenity").length, "the dialog to close");
    assert.equal((await s.call("inspect")).error, false);
  }));

  test("the ports need the token, a viewer changes nothing", inCloud(async (plugin) => {
    await shown(plugin);
    assert.deepEqual(await Promise.all([`${plugin.ui}/`, `${plugin.url}/workmux/ui`].map(async (url) => (await fetch(url)).status)), [401, 401]);
    assert.equal((await fetch(`${plugin.ui}/`, { headers: TOKEN })).status, 200);
    const received = path.join(plugin.state, "run", "vnc.received");
    fs.rmSync(received, { force: true });
    const viewer = await socket(plugin, "vnc", VIEWER);
    viewer.send(HANDSHAKE);
    viewer.send(KEY);
    await waitFor(() => fs.existsSync(received), "the handshake");
    await delay(300);
    assert.equal(fs.readFileSync(received).includes(KEY), false);
    viewer.terminate();
  }));
});

test("a script reaches files only in /work", inCloud(async (plugin) => {
  const { s, run } = await shown(plugin);
  const outside = path.join(plugin.dir, "outside.fake");
  fs.symlinkSync(plugin.dir, path.join(plugin.work, "link"));
  const save = (file) => `save_copy ${JSON.stringify({ path: file })}`;
  for (const refused of [
    await s.call("script", { text: save(outside) }),
    await s.call("script", { text: `add {"item": "5\\" wide"}\n# 5" wide\n${save("../outside.fake")}` }),
    await run("script", { text: save("link/outside.fake") }),
    await run("script", { text: save(outside).replaceAll("/", "\\u002f") }),
    await run("script", { text: `script ${JSON.stringify({ text: save(outside) })}` }),
    await run("preview", { command: "script", params: { text: save(outside) } }),
  ]) {
    assert.equal(refused.error, true);
    assert.match(refused.text, /outside/);
  }
  assert.equal(fs.existsSync(outside), false);
  assert.equal((await run("script", { text: save(path.join(plugin.work, "copy.fake")) })).error, false);
  assert.deepEqual(itemsIn(path.join(plugin.work, "copy.fake")), ["a"]);
}));

test("after a crash the autosaves of every tab are kept, from the folder of the run", inCloud(async (plugin) => {
  const { s } = await shown(plugin);
  await plugin.person("add", { item: "first" });
  await plugin.person("new");
  await plugin.person("add", { item: "second" });
  process.kill(plugin.appPid(), "SIGKILL");
  await plugin.reaches("error");
  const seen = await s.call("inspect");
  assert.match(seen.note, /The window ended unexpectedly/);
  const kept = listed(plugin).filter((name) => name !== "p.fake");
  assert.deepEqual(kept.map((name) => name.split("-window-")[0]), ["Untitled2", "p"]);
  assert.deepEqual(kept.map((name) => itemsIn(path.join(plugin.work, name))), [["second"], ["a", "first"]]);
  await plugin.open();
  assert.equal((await s.call("inspect")).error, false);
}));

test("sync checks the keys of such an application", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craftsync-"));
  const problems = (gui) => {
    fs.writeFileSync(path.join(root, "own", "gui.json"), JSON.stringify(gui));
    return spawnSync(process.execPath, [path.join(COMMON, "sync.mjs")], { encoding: "utf8", env: { ...process.env, CRAFT_SYNC_ROOT: root } }).stderr;
  };
  try {
    fs.mkdirSync(path.join(root, "own"));
    assert.equal(problems({ ...LAYOUT, minSize: { width: 1_000, height: 600 } }), "");
    assert.match(problems({ ...LAYOUT, maxBytes: "3 MB" }), /gui\.maxBytes/);
    assert.match(problems({ ...LAYOUT, busy: true }), /gui\.busy/);
    assert.match(problems({ ...LAYOUT, scripts: ["script"] }), /gui\.scripts/);
    assert.match(problems({ ...LAYOUT, scripts: { script: true } }), /gui\.scripts/);
    assert.match(problems({ ...LAYOUT, minSize: { width: 1_000 } }), /gui\.minSize/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
