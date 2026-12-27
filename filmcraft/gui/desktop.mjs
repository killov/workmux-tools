// GENERATED from craft-common/gui/desktop.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The processes of one open window: X server with VNC, window manager, sound server and the desktop application with
// its control port. Everything runs as the plugin's user, listens on unix sockets or on loopback and ends with stop().

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const CONF = path.join(path.dirname(fileURLToPath(import.meta.url)), "conf");
const START_TIMEOUT_MS = 30_000;
const SOUND_TIMEOUT_MS = 5_000;
const CONTROL_TIMEOUT_MS = 20_000;
const X11_TIMEOUT_MS = 10_000;
const STEP_MS = 200; // the application draws what a key opened before the next one
const SINK = "window";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const execFileAsync = promisify(execFile);

function merge(target, extra) {
  for (const [key, value] of Object.entries(extra)) {
    if (value && typeof value === "object" && !Array.isArray(value)) target[key] = merge(target[key] ?? {}, value);
    else target[key] = value;
  }
  return target;
}

// The application's own setting files in the window's HOME; what the person changed there earlier stays.
function writeSettings(home, settings) {
  for (const [name, values] of Object.entries(settings)) {
    const file = path.join(home, name);
    let current = {};
    try {
      current = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      // The first start, or a file the application left broken.
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(merge(current, values), null, 2));
  }
  const gtk = path.join(home, ".config", "glib-2.0", "settings", "keyfile");
  fs.mkdirSync(path.dirname(gtk), { recursive: true });
  fs.copyFileSync(path.join(CONF, "gtk-settings.ini"), gtk);
}

// Setting files in the application's own formats, with `values` for "{key}". They are written anew at every start.
function writeFiles(home, files, values) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text.replace(/\{(\w+)\}/g, (whole, key) => values[key] ?? whole), { mode: 0o600 });
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer().on("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const canConnect = (options) =>
  new Promise((resolve) => {
    const socket = net.connect(options, () => resolve(socket.destroy() && true)).on("error", () => resolve(false));
  });

// HTTPS proxy of the application: tunnels everything but `blockedHosts`, so the pinned version neither offers nor
// installs an update while other downloads (speech models) work.
function startProxy(blockedHosts) {
  const server = http.createServer((req, res) => res.writeHead(403).end());
  server.on("connect", (req, client, head) => {
    const { hostname, port } = new URL(`http://${req.url}`);
    client.on("error", () => {});
    if (blockedHosts.includes(hostname)) return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const upstream = net.connect(Number(port) || 443, hostname, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  return new Promise((resolve, reject) => server.on("error", reject).listen(0, "127.0.0.1", () => resolve(server)));
}

export class Desktop {
  #children = [];
  #proxy;
  #stopping = false;

  constructor({ gui, stateDir, workDir, log }) {
    this.gui = gui;
    this.workDir = workDir;
    this.log = log;
    this.home = path.join(stateDir, "home");
    this.runDir = path.join(stateDir, "run");
    this.vncSocket = path.join(this.runDir, "vnc");
    /** Called with the reason when the application or the X server ends without stop(). */
    this.onexit = () => {};
  }

  #spawn(name, command, args, env, stdio = ["ignore", "ignore", "pipe"]) {
    // Its own process group, so that stop() also reaches the dialogs the application started.
    const child = spawn(command, args, { cwd: this.workDir, env, stdio, detached: true });
    child.name = name;
    child.gone = new Promise((resolve) => {
      child.once("error", (err) => resolve(`${name} did not start: ${err.message}`));
      child.once("exit", (code, signal) => resolve(`${name} ended (${signal ?? `code ${code}`})`));
    });
    child.stderr?.on("data", (d) => process.stderr.write(`[window ${name}] ${d}`));
    this.#children.push(child);
    return child;
  }

  // Waits until `ready` holds; fails as soon as the process ends.
  async #until(child, ready, timeoutMs = START_TIMEOUT_MS) {
    let gone = null;
    child.gone.then((reason) => (gone = reason));
    const end = Date.now() + timeoutMs;
    while (!(await ready())) {
      if (gone) throw new Error(gone);
      if (this.#stopping) throw new Error("the window was closed");
      if (Date.now() > end) throw new Error(`${child.name} was not ready within ${timeoutMs / 1000} s`);
      await delay(50);
    }
  }

  /**
   * Starts the display and the application with `appArgs`; resolves when its control port answers, with `gui.agent`, whose
   * files get `values`, when its window is there.
   */
  async start(appArgs, values = {}) {
    const { gui } = this;
    fs.rmSync(this.runDir, { recursive: true, force: true });
    fs.mkdirSync(this.runDir, { recursive: true, mode: 0o700 });
    writeSettings(this.home, gui.settings ?? {});
    if (gui.agent) writeFiles(this.home, gui.agent.files, values);
    this.port = await freePort();
    // An application without `tokenEnv` makes its own and leaves it for the bridge in XDG_RUNTIME_DIR.
    this.token = randomBytes(32).toString("hex");
    this.#proxy = await startProxy(gui.blockedHosts ?? []);
    const proxyUrl = `http://127.0.0.1:${this.#proxy.address().port}`;
    const base = { PATH: process.env.PATH, LANG: "C.UTF-8", HOME: this.home, XDG_RUNTIME_DIR: this.runDir, TMPDIR: process.env.TMPDIR ?? "/tmp" };

    // -displayfd: Xvnc picks a free display and writes its number once it accepts clients. UseBlacklist: everybody comes
    // through the one socket, a few connections broken off by one person would keep all of them out.
    const x = this.#spawn(
      "Xvnc",
      "Xvnc",
      ["-displayfd", "3", "-geometry", "1600x900", "-depth", "24", "-SecurityTypes", "None", "-rfbunixpath", this.vncSocket, "-rfbunixmode", "0600", "-rfbport", "-1", "-nolisten", "tcp", "-AlwaysShared", "-UseBlacklist=0", "-FrameRate", "30"],
      base,
      ["ignore", "ignore", "pipe", "pipe"],
    );
    let display = "";
    x.stdio[3].on("data", (d) => (display += d));
    await this.#until(x, () => display.includes("\n"));

    const soundSocket = path.join(this.runDir, "sound"); // "pulse" is PulseAudio's own folder there
    this.env = {
      ...base,
      DISPLAY: `:${display.trim()}`,
      PULSE_SERVER: `unix:${soundSocket}`,
      ALSA_CONFIG_PATH: path.join(CONF, "asound.conf"),
      GSETTINGS_BACKEND: "keyfile",
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl,
    };
    this.#spawn("openbox", "openbox", ["--config-file", path.join(CONF, "openbox.xml")], this.env);
    // Its messages are left out: without a D-Bus system bus, which a container does not have, it repeats the same error.
    const pulse = this.#spawn(
      "pulseaudio",
      "pulseaudio",
      ["-n", "--daemonize=no", "--use-pid-file=no", "--exit-idle-time=-1", "--disallow-exit", "-L", `module-native-protocol-unix socket=${soundSocket} auth-anonymous=1`, "-L", `module-null-sink sink_name=${SINK} rate=48000 channels=2`],
      this.env,
      ["ignore", "ignore", "ignore"],
    );
    await this.#until(pulse, () => canConnect({ path: soundSocket }), SOUND_TIMEOUT_MS).catch((err) => {
      if (this.#stopping) throw err;
      this.log(`the window has no sound: ${err.message}`);
    });

    const args = [...gui.args, ...appArgs].map((a) => a.replace("{port}", this.port));
    this.app = this.#spawn(gui.command, gui.command, args, { ...this.env, ...(gui.bridge?.tokenEnv && { [gui.bridge.tokenEnv]: this.token }) });
    await this.#until(this.app, () => (gui.agent ? this.#x11("search", "--onlyvisible", "--pid", this.app.pid).then(Boolean, () => false) : canConnect({ port: this.port, host: "127.0.0.1" })));
    for (const child of [x, this.app]) child.gone.then((reason) => this.#stopping || this.onexit(reason));
  }

  /** A request of the application's control protocol, past its CLI. */
  async control(method, params) {
    const { tokenFile } = this.gui.bridge;
    const token = tokenFile ? fs.readFileSync(path.join(this.runDir, tokenFile.replace("{port}", this.port)), "utf8").trim() : this.token;
    const socket = net.connect(this.port, "127.0.0.1");
    try {
      const line = await new Promise((resolve, reject) => {
        socket.setTimeout(CONTROL_TIMEOUT_MS, () => reject(new Error(`${method}: no answer`)));
        socket.once("error", reject).once("close", () => reject(new Error(`${method}: the connection ended`)));
        createInterface({ input: socket }).once("line", resolve);
        socket.write(`${JSON.stringify({ id: 1, token, method, params })}\n`);
      });
      const { ok, result, error } = JSON.parse(line);
      if (!ok) throw new Error(`${method}: ${error}`);
      return result;
    } finally {
      socket.destroy();
    }
  }

  async #x11(...args) {
    const { stdout } = await execFileAsync("xdotool", args.map(String), { env: this.env, timeout: X11_TIMEOUT_MS });
    return stdout.trim();
  }

  /**
   * Writes `text` to the application's AI agent, in the box at `gui.agent.chat`, and sends it. With `bringUp` the steps in
   * `gui.agent.front` show that box first: a person can be somewhere else in the application.
   */
  async say(text, bringUp) {
    const { x, fromBottom } = this.gui.agent.chat;
    for (const step of bringUp ? this.gui.agent.front : []) {
      await this.#x11(...step);
      await delay(STEP_MS);
    }
    const [, height] = (await this.#x11("getdisplaygeometry")).split(" ").map(Number);
    await this.#x11("mousemove", x, height - fromBottom, "click", 1, "sleep", 0.1, "key", "ctrl+End");
    await this.#x11("type", "--delay", 5, "--", text);
    await this.#x11("key", "Return");
  }

  /** Pids of the application's open file dialogs: zenity is its child in the same process group. */
  fileDialogs() {
    return fs.readdirSync("/proc").filter((pid) => {
      if (!/^\d+$/.test(pid)) return false;
      try {
        // pid (comm) state ppid pgrp …
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        return stat.includes("(zenity)") && Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) === this.app.pid;
      } catch {
        return false; // ended meanwhile
      }
    });
  }

  closeFileDialogs() {
    for (const pid of this.fileDialogs()) {
      try {
        process.kill(Number(pid), "SIGTERM");
      } catch {
        // ended meanwhile
      }
    }
  }

  /** Everything the application plays, as s16le 48 kHz stereo on stdout; the caller kills it. */
  record() {
    return spawn("parec", ["--device", `${SINK}.monitor`, "--format=s16le", "--rate=48000", "--channels=2", "--latency-msec=40"], { env: this.env, stdio: ["ignore", "pipe", "ignore"] });
  }

  async stop() {
    this.#stopping = true;
    const signal = (name) => {
      for (const child of this.#children) {
        try {
          process.kill(-child.pid, name);
        } catch {
          // The group is gone.
        }
      }
    };
    signal("SIGTERM");
    await Promise.race([Promise.all(this.#children.map((c) => c.gone)), delay(1_500)]);
    signal("SIGKILL");
    this.#proxy?.close();
    this.#proxy?.closeAllConnections();
  }
}
