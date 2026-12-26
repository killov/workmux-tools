// What the window tests share: a plugin made of server.mjs, gui/ and the fake desktop (fake-desktop.mjs), and its clients.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { mcpClient, resultText } from "../../.claude/scripts/lib/mcp.mjs";
import { renderBlocks } from "../blocks.mjs";
import { WebSocket } from "../gui/node_modules/ws/wrapper.mjs";

export const COMMON = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAKE = path.join(COMMON, "test", "fake-desktop.mjs");
export const UI_TOKEN = "secret-ui-token";
export const TOKEN = { "x-workmux-ui-token": UI_TOKEN };
export const EDITOR = { ...TOKEN, "x-workmux-ui-role": "control" };
export const VIEWER = { ...TOKEN, "x-workmux-ui-role": "view" };

const tool = (name, args = {}) => ({ name, arguments: args });
export const GUI = {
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
    openAsNew: tool("new_from", { template: "{path}", name: "{name}", force: true }),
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

// An application with documents in tabs that moves them through its own autosave (fake-tabs-engine.mjs).
export const TABS = {
  port: 8081,
  command: "fakecraft",
  args: ["--control", "{port}", "--tabs"],
  bridge: { args: ["--bridge", "127.0.0.1:{port}", "--root", "{work}"], tokenEnv: "FAKECRAFT_CONTROL_TOKEN" },
  extension: "fake",
  autosave: { path: "original", name: "name", time: "saved_at", tabs: "recovery" },
  calls: {
    inspect: tool("inspect"),
    saveCopy: tool("autosave", { dir: "{dir}", session: "{session}" }),
    new: tool("new", { confirm: true }),
    open: tool("open", { path: "{path}", confirm: true }),
    recover: tool("recover", { dir: "{dir}", session: "{session}", confirm: true }),
  },
  state: { folder: "folder", name: "name", revision: "state", dirty: "dirty", items: "items" },
  sameDocument: ["path", "items"],
  untouchedRevision: 1,
  context: { keys: { cursor: "cursor" }, inside: "editing", restore: [tool("set_cursor", { cursor: "{cursor}" })] },
  exports: ["export"],
  discardCommands: ["new", "open", "recover"],
};

// The version in the browser, for plugins started with `web: WEB`.
export const WEB = {
  sha256: "0".repeat(64),
  api: "fakecraft",
  commands: Object.fromEntries(["inspect", "saveCopy", "saveAs", "openAsNew", "markDirty"].map((name) => [name, [{ id: name }]])),
  context: { inspect: [{ id: "inspect" }], keys: { cursor: "cursor" }, restore: [{ id: "set_cursor", params: { cursor: "{cursor}" } }] },
  run: tool("run", { id: "{id}", params: "{params}" }),
  export: { steps: [{ id: "export", params: { path: "{path}", ms: 1_200 } }], extension: "out", progress: "progress", error: "result.error" },
  direct: ["jobs"],
  outputs: ["export"],
  machine: ["save*", "write", "new_*"],
  discardCommands: ["open"],
};

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(check, what, ms = 10_000) {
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
export const running = (dir, name) =>
  spawnSync("pgrep", ["-f", `${dir}/bin/${name}`], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean)
    .map(Number);

export async function startPlugin({ prepare, env = {}, web, gui = GUI } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fakewindow-"));
  const work = path.join(dir, "work");
  const state = path.join(dir, "state");
  fs.writeFileSync(path.join(dir, "server.mjs"), renderBlocks(fs.readFileSync(path.join(COMMON, "server.mjs"), "utf8"), ["gui"]));
  fs.symlinkSync(path.join(COMMON, "node_modules"), path.join(dir, "node_modules"));
  fs.symlinkSync(path.join(COMMON, "gui"), path.join(dir, "gui"));
  fs.writeFileSync(path.join(dir, "craft.json"), JSON.stringify({ app: "fakecraft", name: "FakeCraft", hideTools: ["^ui$"], callTimeoutMs: 10_000, mcpArgs: gui === TABS ? ["--tabs"] : [], gui: { ...gui, web } }));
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
      CRAFT_WEB_DIR: path.join(dir, "web"),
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
    /** Fake pages of the version in the browser (fake-page.mjs). */
    pages: [],
    async stop() {
      for (const page of plugin.pages) page.drop();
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
export const withPlugin = (options, run) => async () => {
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

export const socket = (plugin, name, headers = EDITOR, onMessage) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`${plugin.ui.replace("http", "ws")}/${name}`, { headers });
    // The first message can arrive together with the answer to the upgrade.
    ws.first = new Promise((done) => ws.once("message", done));
    if (onMessage) ws.on("message", onMessage);
    ws.once("open", () => resolve(ws)).once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`))).once("error", reject);
  });

export const HANDSHAKE = Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1, 1])]);
export const KEY = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
