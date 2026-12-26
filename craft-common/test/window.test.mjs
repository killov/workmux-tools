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
// The names WorkMux uses are not confirmed yet (gui/contract.mjs), so the tests bring their own.
const CONTRACT = { uiToken: "ui-token", callHeader: "x-test-call", callSecret: "call-secret", roleHeader: "x-test-role", fullRole: "edit" };
const TOKEN = { "x-workmux-ui-token": "ui-token" };
const EDITOR = { ...TOKEN, "x-test-role": "edit" };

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
    jobs: tool("jobs"),
    ui: tool("ui"),
    dismiss: tool("dismiss"),
  },
  state: { path: "path", name: "name", revision: "revision", dirty: "dirty", items: "items" },
  sameDocument: ["path", "items"],
  untouchedRevision: 1,
  jobFinished: "finished",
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

async function startPlugin({ contract = CONTRACT, prepare, env = {} } = {}) {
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
      ...(contract && { CRAFT_GUI_CONTRACT: JSON.stringify(contract) }),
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
    post: (action, headers = { "x-test-call": "call-secret" }) => fetch(`${url}/workmux/ui/${action}`, { method: "POST", headers }),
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
        return { error: result.isError === true, text, note, json: result.isError ? null : JSON.parse(json) };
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
    assert.match(seen.note, /A person changed the project/);
    assert.equal((await s.call("inspect")).note, "", "told once");
    await s.call("add", { item: "agent in window" });

    await plugin.close();
    const back = await s.inspect();
    assert.deepEqual([back.items, back.path], [["saved", "agent", "person", "agent in window"], file]);
    assert.equal(s.mcp.sessionId, id);
    assert.equal(fs.readFileSync(file, "utf8"), saved, "the saved file is as it was");
    assert.deepEqual([fs.statSync(file).mtimeMs, fs.statSync(file).ino], [mtimeMs, ino]);
    assert.deepEqual(fs.readdirSync(plugin.work), ["p.fake"]);
    await s.call("save");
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
    assert.deepEqual([shown.items, shown.path, shown.name], [["a"], null, "Untitled"]);
    await s.call("save", { path: path.join(plugin.work, "a.fake") });
    await plugin.open();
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

  test("open and close need the platform's secret and POST", async () => {
    assert.equal((await plugin.post("close", {})).status, 403);
    assert.equal((await plugin.post("close", { "x-test-call": "wrong" })).status, 403);
    assert.equal((await fetch(`${plugin.url}/workmux/ui/open`)).status, 405);
  });

  test("only the full role sends input", async () => {
    const received = path.join(plugin.state, "run", "vnc.received");
    for (const [headers, passes] of [[TOKEN, false], [{ ...TOKEN, "x-test-role": "view" }, false], [EDITOR, true]]) {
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

  test("without a confirmed contract nothing opens", withPlugin({ contract: null }, async (closed) => {
    assert.equal((await closed.post("open")).status, 503);
    assert.deepEqual(closed.processes(), []);
    const none = loadContract({});
    assert.equal(none.visitor({ headers: { "x-workmux-ui-token": "null" } }), null);
    assert.equal(loadContract({ CRAFT_GUI_CONTRACT: '{"uiToken":"t"}' }).visitor({ headers: { "x-workmux-ui-token": "t", null: "null" } }).readOnly, true);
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
