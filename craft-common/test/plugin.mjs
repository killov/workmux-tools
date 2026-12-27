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

// An application with documents in tabs, a command line and its token in a file, whose page takes and gives documents as
// bytes (fake-inline-engine.mjs).
const execute = (command, params = {}) => tool("execute", { command, params });
export const INLINE = {
  port: 8081,
  command: "fakecraft",
  args: ["--control", "{port}", "--inline"],
  bridge: { args: ["--bridge", "127.0.0.1:{port}"], tokenFile: "fakecraft-control-{port}.token" },
  extension: "fake",
  crashCopies: { dir: "autosave", name: "^(.+)_\\d+\\.sv$" },
  calls: {
    inspect: [tool("inspect"), execute("time"), execute("variable")],
    inspectWindow: [tool("inspect"), tool("ui")],
    read: execute("read"),
    open: tool("open", { path: "{path}" }),
    openAsNew: execute("open_as_new", { path: "{path}", name: "{name}" }),
    markDirty: execute("touch"),
    new: execute("new"),
    close: execute("close"),
    switch: execute("switch", { index: "{index}" }),
    ui: tool("ui"),
    dismiss: [{ method: "ui.key", params: { key: "escape" } }],
  },
  state: { path: "results.0.path", name: "results.0.title", dirty: "results.0.dirty", revision: "results.1.message", running: "results.2.value" },
  windowState: { revision: "results.1.session.documents.*.revision", running: "results.1.session.running", tab: "results.1.session.documents.*.index" },
  sameDocument: ["path", "name"],
  noDocument: "no document open",
  trustDirty: true,
  untouchedRevision: 1,
  untouchedName: "Untitled1",
  context: { keys: { space: "results.0.space" }, inside: "results.0.inside", restore: [execute("set_space", { space: "{space}" })] },
  dialogs: ["dialog"],
  typed: { tools: { command_line: "text" }, list: tool("list_commands"), code: "\\(" },
  openCommands: ["open", "new", "switch"],
  discardCommands: ["close"],
  web: {
    sha256: "0".repeat(64),
    api: "fakecraft",
    commands: {
      inspect: [{ method: "inspect" }, { method: "ui" }],
      read: [{ id: "read" }],
      new: [{ id: "new" }],
      close: [{ id: "close" }],
      open: [{ id: "open", params: { data: "{data}", name: "{name}" } }],
      saveAs: [{ id: "save", params: { path: "{path}" } }],
      openAsNew: [{ id: "open_as_new", params: { data: "{data}", name: "{name}" } }],
      markDirty: [{ id: "touch" }],
    },
    context: { restore: [{ id: "set_space", params: { space: "{space}" } }] },
    files: { fake: { backup: "fake.bak" }, own: { backup: "bak", convert: ["convert", "{from}", "{to}"] } },
    run: tool("execute", { command: "{id}", params: "{params}" }),
    export: { steps: [{ id: "export", params: { path: "{path}" } }], extension: "out" },
    direct: [],
    outputs: ["export", "print"],
    machine: ["open", "new", "close", "switch", "save", "edit_inside"],
    undo: ["undo"],
    discardCommands: [],
  },
};

// An application with tabs that nothing switches between, without a token and a count of its changes, whose page names a
// project by itself (fake-named-engine.mjs).
export const NAMED = {
  port: 8081,
  command: "fakecraft",
  args: ["--control", "{port}", "--named"],
  bridge: { args: ["--bridge", "127.0.0.1:{port}", "--named"], token: false },
  extension: "fake",
  crashCopies: { dir: "autosave", name: "^(\\d+)\\.fake$", title: "title" },
  calls: {
    inspect: tool("inspect"),
    saveCopy: execute("save_copy", { path: "{path}" }),
    open: tool("open", { path: "{path}" }),
    openAsNew: execute("open_bytes", { file: "{file}", data: "{data}" }),
    markDirty: execute("setup"),
    new: execute("new"),
    close: execute("close"),
    ui: tool("ui"),
    dismiss: [{ method: "ui.key", params: { key: "escape" } }],
  },
  state: { path: "path", name: "title", dirty: "dirty" },
  sameDocument: ["path", "name"],
  noDocument: "no document open",
  contentRevision: true,
  copyInWork: true,
  trustDirty: true,
  untouchedRevision: 0,
  context: { keys: { space: "space" }, restore: [execute("set_space", { space: "{space}" })] },
  dialogs: ["dialog"],
  blockingDialogs: true,
  openCommands: ["open", "open_bytes", "new"],
  exports: ["export"],
  discardCommands: ["close"],
  web: {
    sha256: "0".repeat(64),
    api: "fakecraft",
    commands: {
      inspect: [{ id: "inspect" }],
      read: [{ id: "read" }],
      new: [{ id: "new" }],
      close: [{ id: "close" }],
      open: [{ id: "open_bytes", params: { file: "{file}", data: "{data}" } }],
      saveAs: [{ id: "save_as" }],
      openAsNew: [{ id: "open_bytes", params: { file: "{file}", data: "{data}" } }],
      markDirty: [{ id: "setup" }],
    },
    context: { restore: [{ id: "set_space", params: { space: "{space}" } }] },
    files: { fake: {}, own: { backup: "own.bak", convert: ["convert", "{from}", "{to}"] } },
    openAccept: ".fake,.own",
    run: tool("execute", { command: "{id}", params: "{params}" }),
    export: { steps: [{ id: "export", params: { path: "{path}" } }], extension: "out" },
    direct: [],
    outputs: ["export"],
    machine: ["open", "open_bytes", "new", "close", "save", "date"],
    undo: ["undo"],
    discardCommands: [],
  },
};

// An application like NAMED without a version in the browser: it starts with an empty document only headless, takes commands
// also as a script and small documents as bytes (fake-layout-engine.mjs).
export const LAYOUT = {
  ...NAMED,
  web: undefined,
  blockingDialogs: undefined,
  args: ["--control", "{port}", "--layout"],
  bridge: { args: ["--bridge", "127.0.0.1:{port}", "--layout"], token: false },
  maxBytes: 700_000,
  calls: { ...NAMED.calls, inspect: [tool("inspect")], inspectWindow: [tool("inspect"), tool("ui")], prepare: execute("new"), dismiss: tool("dismiss") },
  state: { path: "results.0.path", name: "results.0.title", dirty: "results.0.dirty" },
  windowState: { tab: "results.1.session.documents.*.index" },
  context: { keys: { space: "results.0.space" }, restore: NAMED.context.restore },
  untouchedName: "Untitled1",
  busy: "results.0.checking",
  scripts: { script: "text" },
};

// An application with one project that has no name, whose page knows nothing of the window (fake-standalone-engine.mjs).
export const STANDALONE = {
  port: 8081,
  command: "fakecraft",
  args: ["--control", "{port}", "--standalone"],
  bridge: { args: ["--bridge", "127.0.0.1:{port}", "--standalone"], token: false },
  extension: "fake",
  calls: {
    inspect: tool("inspect"),
    saveCopy: execute("save_copy", { path: "{path}" }),
    open: tool("open", { path: "{path}" }),
    new: execute("new"),
    markDirty: execute("touch"),
    jobs: tool("jobs"),
    ui: tool("ui"),
    dismiss: [{ method: "ui.key", params: { key: "escape" } }],
  },
  state: { path: "path", dirty: "dirty", items: "items" },
  sameDocument: ["path", "items"],
  contentRevision: true,
  viewKeys: ["view"],
  copyInWork: true,
  trustDirty: true,
  untouchedRevision: 0,
  emptyState: { items: [] },
  context: { keys: { time: "time" }, restore: [execute("set_time", { time: "{time}" })] },
  jobList: "running",
  dialogs: ["dialog"],
  openCommands: ["open", "new"],
  exports: ["render", "preview"],
  results: { list: "queue", keys: ["status"], settle: execute("skip", { id: "{id}" }) },
  discardCommands: ["open", "new"],
  web: {
    sha256: "0".repeat(64),
    api: "fakecraft",
    standalone: true,
    settings: { "fakecraft-config.json": { startup: "empty" } },
    commands: {
      inspect: [{ id: "inspect" }],
      saveCopy: [{ id: "save_copy", params: { path: "{path}" } }],
      saveAs: [{ id: "save", params: { path: "{path}" } }],
      markDirty: [{ id: "touch" }],
    },
    context: { restore: [{ id: "set_time", params: { time: "{time}" } }] },
    run: tool("execute", { command: "{id}", params: "{params}" }),
    export: { steps: [{ id: "preview", params: { path: "{path}" } }], extension: "out" },
    direct: ["jobs", "stop"],
    outputs: ["render", "preview"],
    machine: ["open", "save", "new", "date"],
    page: ["set_property"],
    undo: ["undo"],
    discardCommands: [],
  },
};

// An application that takes calls only through its own agent (fake-agent-engine.mjs).
export const AGENT = {
  port: 8081,
  command: "fakecraft",
  args: ["--agent"],
  agent: { files: { "agent.json": '{"url": "{url}"}' }, chat: { x: 380, fromBottom: 100 }, front: [["key", "Escape"]], log: "agent.log", turnOver: "^turn over$", outputs: ["core_evidence_export", "core_report_write"] },
};

// The arguments that give the fake CLI the engine of another application than GUI's.
const ENGINE_ARGS = new Map([[TABS, ["--tabs"]], [INLINE, ["--inline"]], [NAMED, ["--named"]], [LAYOUT, ["--layout"]], [STANDALONE, ["--standalone"]], [AGENT, ["--agent"]]]);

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

export async function startPlugin({ prepare, env = {}, gui = GUI, web = gui.web } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fakewindow-"));
  const work = path.join(dir, "work");
  const state = path.join(dir, "state");
  fs.writeFileSync(path.join(dir, "server.mjs"), renderBlocks(fs.readFileSync(path.join(COMMON, "server.mjs"), "utf8"), ["gui"]));
  fs.symlinkSync(path.join(COMMON, "node_modules"), path.join(dir, "node_modules"));
  fs.symlinkSync(path.join(COMMON, "gui"), path.join(dir, "gui"));
  fs.writeFileSync(path.join(dir, "craft.json"), JSON.stringify({ app: "fakecraft", name: "FakeCraft", hideTools: ["^ui$"], callTimeoutMs: 10_000, mcpArgs: ENGINE_ARGS.get(gui) ?? [], gui: { ...gui, web } }));
  for (const d of ["bin", "work", "state"]) fs.mkdirSync(path.join(dir, d));
  for (const name of ["fakecraft-cli", "fakecraft", "Xvnc", "openbox", "pulseaudio", "parec", "xdotool"]) fs.symlinkSync(FAKE, path.join(dir, "bin", name));
  // The window looks for a process of this name.
  fs.copyFileSync("/bin/sleep", path.join(dir, "bin", "zenity"));
  fs.chmodSync(path.join(dir, "bin", "zenity"), 0o755);
  prepare?.({ dir, work, state });
  const [port, uiPort] = await freePorts(2);
  const url = `http://127.0.0.1:${port}`;
  const ui = `http://127.0.0.1:${uiPort}`;
  let stderr = "";
  let child;
  let exited;
  async function start() {
    child = spawn(process.execPath, [path.join(dir, "server.mjs")], {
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
    child.stderr.on("data", (d) => (stderr += d));
    exited = new Promise((resolve) => child.once("exit", resolve));
    await waitFor(() => fetch(`${url}/healthz`).then((r) => r.ok, () => false), "the plugin to listen");
  }
  await start();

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
    /** The container ends with its plugin, killed by `signal`, and starts again with the same files. */
    async restart(signal) {
      child.kill(signal);
      await exited;
      spawnSync("pkill", ["-KILL", "-f", `${dir}/bin/`]);
      await waitFor(() => !running(dir, "").length, "the processes of the container to end");
      await start();
    },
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

/** The person picks a version of the window. */
export const choose = async (plugin, version) => {
  const ws = await socket(plugin, "status");
  await ws.first;
  let status = null;
  ws.on("message", (data) => (status = JSON.parse(data)));
  ws.send(version);
  await waitFor(() => status?.version === version && status.state === "open", `the ${version} version`);
  ws.terminate();
};

export const HANDSHAKE = Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1, 1])]);
export const KEY = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
