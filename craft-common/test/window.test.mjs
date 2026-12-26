// Tests of the plugin window (gui/) with server.mjs and a fake desktop (fake-desktop.mjs): no X server needed.
//
//   npm ci --prefix craft-common && npm ci --prefix craft-common/gui && node --test craft-common/test/window.test.mjs

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { mcpClient, resultText } from "../../.claude/scripts/lib/mcp.mjs";
import { renderBlocks } from "../blocks.mjs";
import { loadContract } from "../gui/contract.mjs";
import { InputFilter } from "../gui/rfb.mjs";
import { WebSocket } from "../gui/node_modules/ws/wrapper.mjs";

const COMMON = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAKE = path.join(COMMON, "test", "fake-desktop.mjs");
const UI_TOKEN = "secret-ui-token";
const TOKEN = { "x-workmux-ui-token": UI_TOKEN };
const EDITOR = { ...TOKEN, "x-workmux-ui-role": "control" };
const VIEWER = { ...TOKEN, "x-workmux-ui-role": "view" };
const SOCKETS = ["/vnc", "/audio", "/status"];

const tool = (name, args = {}) => ({ name, arguments: args });
const GUI = {
  port: 8081,
  command: "fakecraft",
  args: ["--control", "{port}"],
  emptyArgs: ["--empty"],
  openArgs: ["{path}"],
  recovery: { args: ["--recover"], dir: "recovery/workmux", snapshot: "snapshot.fake", session: "session.json", content: { projectPath: "{path}" } },
  bridge: { args: ["--bridge", "127.0.0.1:{port}"], tokenEnv: "FAKECRAFT_CONTROL_TOKEN" },
  extension: "fake",
  calls: {
    inspect: tool("inspect"),
    saveCopy: tool("save_copy", { path: "{path}" }),
    open: tool("open", { path: "{path}" }),
    openAsNew: tool("new_from", { template: "{path}", name: "{name}" }),
    markDirty: tool("mark_dirty"),
    jobs: tool("jobs"),
    ui: tool("ui"),
    dismiss: tool("dismiss"),
  },
  state: { path: "path", name: "name", revision: "revision", dirty: "dirty", items: "items" },
  sameDocument: ["path", "items"],
  untouchedRevision: 1,
  jobFinished: "finished",
  jobStarted: "job",
  dialogs: ["ui.question"],
  dialogResult: "dialog",
  discardCommands: ["newProject"],
};

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, what, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

// Different ports: both are taken before either is given back.
async function freePorts(count) {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise((resolve) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => resolve(srv));
  })));
  const ports = servers.map((srv) => srv.address().port);
  await Promise.all(servers.map((srv) => new Promise((resolve) => srv.close(resolve))));
  return ports;
}

// Processes started below `dir` (the fakes run from links in it).
const running = (dir, name) =>
  spawnSync("pgrep", ["-f", `${dir}/bin/${name}`], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean)
    .map(Number);

async function startPlugin({ prepare, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fakewindow-"));
  const work = path.join(dir, "work");
  const state = path.join(dir, "state");
  fs.writeFileSync(path.join(dir, "server.mjs"), renderBlocks(fs.readFileSync(path.join(COMMON, "server.mjs"), "utf8"), true));
  fs.symlinkSync(path.join(COMMON, "node_modules"), path.join(dir, "node_modules"));
  fs.symlinkSync(path.join(COMMON, "gui"), path.join(dir, "gui"));
  fs.writeFileSync(path.join(dir, "craft.json"), JSON.stringify({ app: "fakecraft", name: "FakeCraft", hideTools: ["^ui$"], callTimeoutMs: 10_000, gui: GUI }));
  for (const d of ["bin", "work", "state"]) fs.mkdirSync(path.join(dir, d));
  for (const name of ["fakecraft-cli", "fakecraft", "Xvnc", "openbox", "pulseaudio", "parec"]) fs.symlinkSync(FAKE, path.join(dir, "bin", name));
  // The window looks for a process of this name.
  fs.copyFileSync("/bin/sleep", path.join(dir, "bin", "zenity"));
  fs.chmodSync(path.join(dir, "bin", "zenity"), 0o755);
  prepare?.({ dir, work, state });
  const [port, uiPort] = await freePorts(2);
  const child = spawn(process.execPath, [path.join(dir, "server.mjs")], {
    env: {
      PATH: `${dir}/bin:${process.env.PATH}`,
      HOME: dir,
      HOST: "127.0.0.1",
      PORT: String(port),
      WORK_DIR: work,
      CRAFT_CLI: path.join(dir, "bin", "fakecraft-cli"),
      CRAFT_GUI_DIR: state,
      CRAFT_GUI_PORT: String(uiPort),
      WORKMUX_UI_TOKEN: UI_TOKEN,
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const url = `http://127.0.0.1:${port}`;
  const ui = `http://127.0.0.1:${uiPort}`;
  await waitFor(() => fetch(`${url}/healthz`).then((r) => r.ok, () => false), "the plugin to listen");

  const plugin = {
    dir,
    work,
    state,
    url,
    ui,
    log: () => stderr,
    post: (action, headers = TOKEN) => fetch(`${url}/workmux/ui/${action}`, { method: "POST", headers }),
    async uiState() {
      const res = await fetch(`${url}/workmux/ui`, { headers: TOKEN });
      assert.equal(res.status, 200);
      return res.json();
    },
    reaches: (state) => waitFor(async () => {
      const answer = await plugin.uiState();
      return answer.state === state && answer;
    }, `the state ${state}`),
    file: async (name) => (await plugin.uiState()).files.find((f) => f.path === name),
    processes: () => ["Xvnc", "openbox", "pulseaudio", "fakecraft "].flatMap((name) => running(dir, name)),
    appPid: () => running(dir, "fakecraft ")[0],
    async open() {
      assert.equal((await plugin.post("open")).status, 200);
      await waitFor(() => /window open\n[^]*$/.test(stderr.slice(stderr.lastIndexOf("window opening"))), "the window to open");
    },
    async close() {
      assert.equal((await plugin.post("close")).status, 200);
      await waitFor(() => stderr.lastIndexOf("window closed") > stderr.lastIndexOf("window open") && !plugin.processes().length, "the window to close");
    },
    async session() {
      const mcp = mcpClient(`${url}/mcp`);
      await mcp.initialize();
      const call = async (name, args) => {
        const { result, error } = await mcp.callTool(name, args);
        assert.ok(result, JSON.stringify(error));
        const text = resultText(result);
        const [json, note = ""] = text.split("\nNote: ");
        return { error: result.isError === true, text, note, changed: result._meta?.["workmux/human-changed"]?.summary, json: result.isError ? null : JSON.parse(json) };
      };
      return { mcp, call, inspect: async () => (await call("inspect")).json };
    },
    /** A step of the person at the window, past the agent. */
    person: (name, params) =>
      new Promise((resolve, reject) => {
        const socket = net.connect(path.join(state, "home", "person"), () => socket.write(`${JSON.stringify({ name, params })}\n`));
        socket.on("error", reject).once("data", (d) => {
          socket.destroy();
          resolve(JSON.parse(d));
        });
      }),
    async stop() {
      child.kill("SIGTERM");
      const code = await Promise.race([exited, delay(5_000).then(() => "timeout")]);
      const left = [...plugin.processes(), ...running(dir, "fakecraft-cli")];
      fs.rmSync(dir, { recursive: true, force: true });
      assert.notEqual(code, "timeout", "the plugin did not exit within 5 s of SIGTERM");
      assert.deepEqual(left, [], "processes left after SIGTERM");
    },
  };
  return plugin;
}

// A plugin for one test.
const withPlugin = (options, run) => async () => {
  const plugin = await startPlugin(options);
  try {
    await run(plugin);
  } catch (err) {
    err.message += `\n--- plugin log ---\n${plugin.log().slice(-4_000)}`;
    throw err;
  } finally {
    await plugin.stop();
  }
};

const socket = (plugin, name, headers = EDITOR) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`${plugin.ui.replace("http", "ws")}/${name}`, { headers });
    // The first message can arrive together with the answer to the upgrade.
    ws.first = new Promise((done) => ws.once("message", done));
    ws.once("open", () => resolve(ws)).once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`))).once("error", reject);
  });

const HANDSHAKE = Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1, 1])]);
const KEY = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);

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
      const expected = Buffer.concat([HANDSHAKE, ...(passes ? [KEY] : []), request]);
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
  const input = new Set(["key", "pointer", "cut", "extendedCut", "resize", "qemuKey"]);
  const seen = Buffer.concat([HANDSHAKE, ...Object.entries(messages).filter(([name]) => !input.has(name)).map(([, m]) => m)]);

  for (const size of [1, 3, 7, all.length]) {
    test(`chunks of ${size} bytes`, () => {
      for (const [readOnly, expected] of [[true, seen], [false, all]]) {
        let inputs = 0;
        const filter = new InputFilter({ readOnly, onInput: () => inputs++ });
        const out = [];
        for (let i = 0; i < all.length; i += size) out.push(filter.push(all.subarray(i, i + size)));
        assert.deepEqual(Buffer.concat(out), expected);
        assert.equal(inputs, readOnly ? 0 : 3);
      }
    });
  }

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
      const text = renderBlocks(fs.readFileSync(path.join(COMMON, file), "utf8"), false);
      assert.doesNotMatch(text, /gui|window(?!s)/i);
    }
    assert.throws(() => renderBlocks("// gui:begin\n", true), /without/);
    assert.throws(() => renderBlocks("// gui:end\n", true), /unpaired/);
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
});
