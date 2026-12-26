#!/usr/bin/env node
// Stand-ins for everything a plugin's window starts, for window.test.mjs. The name it is run under decides:
//   fakecraft-cli mcp [--bridge <host:port>]   the CLI, with an engine of its own or over the app's control port
//   fakecraft --control <port> …               the desktop app; a person's steps come as JSON lines on $HOME/person
//   Xvnc, openbox, pulseaudio, parec           just enough to be started, connected to and stopped
// Projects are JSON files {items, name}; the engine behaves like FilmCraft's where the window depends on it.

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";

const me = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

class Engine {
  doc = { items: [], name: "Untitled" };
  path = null;
  revision = 1;
  dirty = false;
  jobs = [];
  dialog = null;

  constructor(inWindow) {
    this.inWindow = inWindow;
  }

  load(file, docPath = file) {
    this.doc = JSON.parse(fs.readFileSync(file, "utf8"));
    this.path = docPath;
    this.revision++;
    this.dirty = false;
  }

  save(file) {
    fs.writeFileSync(file, JSON.stringify(this.doc));
    return { path: file };
  }

  async run(name, p = {}) {
    switch (name) {
      case "inspect":
        return { ...this.doc, path: this.path, revision: this.revision, dirty: this.dirty, pid: process.pid };
      case "add":
        this.doc.items.push(p.item);
        this.revision++;
        this.dirty = true;
        return { added: p.item };
      case "save":
        this.path = p.path ?? this.path;
        this.dirty = false;
        return this.save(this.path);
      case "save_copy":
        return this.save(p.path);
      case "open":
        if (this.inWindow && this.dirty) {
          this.dialog = { command: "open" };
          return { dialog: "openProject" };
        }
        this.load(p.path);
        return { path: this.path };
      case "new_from":
        this.load(p.template, null);
        this.doc.name = p.name;
        return {};
      case "mark_dirty":
        this.revision++;
        this.dirty = true;
        return {};
      case "write":
        fs.writeFileSync(p.path, p.text ?? "x");
        return {};
      case "new_project":
        this.doc = { items: [], name: "Untitled" };
        this.path = null;
        this.revision++;
        this.dirty = false;
        return {};
      case "export": {
        const job = { id: this.jobs.length + 1, finished: false };
        this.jobs.push(job);
        const done = new Promise((resolve) => setTimeout(resolve, p.ms)).then(() => {
          job.finished = true;
          return this.save(p.path);
        });
        return p.wait ? done : { job: job.id, path: p.path };
      }
      case "jobs":
        if (this.inWindow && fs.existsSync(path.join(process.env.HOME, "no-jobs"))) throw new Error("jobs failed");
        if (fs.existsSync(path.join(process.env.HOME, "slow-jobs"))) await new Promise((resolve) => setTimeout(resolve, 1_500));
        return this.jobs;
      case "ui":
        return { ui: { question: this.dialog } };
      case "dismiss":
        this.dialog = null;
        return {};
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }
}

const TOOLS = ["inspect", "add", "save", "save_copy", "open", "new_from", "mark_dirty", "write", "new_project", "export", "jobs", "ui", "dismiss"];

async function cli() {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  let run;
  if (option("--bridge")) {
    const [host, port] = option("--bridge").split(":");
    const socket = net.connect(Number(port), host);
    socket.on("close", () => process.exit(1));
    const waiting = new Map();
    let id = 0;
    createInterface({ input: socket }).on("line", (line) => {
      const { id: answered, result, error } = JSON.parse(line);
      const { resolve, reject } = waiting.get(answered);
      waiting.delete(answered);
      if (error) reject(new Error(error));
      else resolve(result);
    });
    run = (name, params) =>
      new Promise((resolve, reject) => {
        waiting.set(++id, { resolve, reject });
        socket.write(`${JSON.stringify({ id, token: process.env.FAKECRAFT_CONTROL_TOKEN, name, params })}\n`);
      });
  } else {
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKECRAFT_START_MS ?? 0)));
    const engine = new Engine(false);
    run = (name, params) => engine.run(name, params);
  }
  const server = new Server({ name: "fakecraft", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: TOOLS.map((name) => ({ name, inputSchema: { type: "object", additionalProperties: true } })) }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(await run(req.params.name, req.params.arguments)) }] };
    } catch (err) {
      return { content: [{ type: "text", text: err.message }], isError: true };
    }
  });
  await server.connect(new StdioServerTransport());
}

function app() {
  const engine = new Engine(true);
  const { HOME, FAKECRAFT_CONTROL_TOKEN } = process.env;
  if (args.includes("--recover")) {
    const session = JSON.parse(fs.readFileSync(path.join(HOME, "recovery", "workmux", "session.json"), "utf8"));
    engine.load(path.join(HOME, "recovery", "workmux", "snapshot.fake"), session.projectPath);
    engine.dirty = true;
  } else if (!args.includes("--empty")) engine.load(args.at(-1));

  const lines = (socket, answer) => createInterface({ input: socket }).on("line", async (line) => socket.write(`${JSON.stringify(await answer(JSON.parse(line)))}\n`));
  net
    .createServer((socket) => lines(socket.on("error", () => {}), ({ id, token, name, params }) => (token === FAKECRAFT_CONTROL_TOKEN ? engine.run(name, params).then((result) => ({ id, result }), (err) => ({ id, error: err.message })) : { id, error: "bad token" })))
    .listen(Number(option("--control")), "127.0.0.1");
  const person = path.join(HOME, "person");
  fs.rmSync(person, { force: true });
  net
    .createServer((socket) =>
      lines(socket, async ({ name, params }) => {
        if (name === "file dialog") spawn(path.join(path.dirname(process.argv[1]), "zenity"), ["60"], { stdio: "ignore" });
        else if (name === "question") engine.dialog = { command: "quit" };
        else return engine.run(name, params);
        return {};
      }),
    )
    .listen(person);
}

// The token of the window contract must stay in the plugin.
if ("WORKMUX_UI_TOKEN" in process.env) {
  console.error(`WORKMUX_UI_TOKEN reached ${me}`);
  process.exit(1);
}

const listen = (file) => net.createServer((socket) => socket.on("error", () => {}).on("data", (d) => fs.appendFileSync(`${file}.received`, d))).listen(file);

if (args[0] === "--version") console.log("fakecraft-cli 0.0.0");
else if (me === "fakecraft-cli") await cli();
else if (me === "fakecraft") app();
else if (me === "Xvnc") {
  listen(option("-rfbunixpath"));
  fs.writeSync(3, "99\n");
} else if (me === "pulseaudio") listen(args.find((a) => a.includes("socket=")).match(/socket=(\S+)/)[1]);
else if (me === "parec") setInterval(() => process.stdout.write(Buffer.alloc(1024, 1)), 20);
else setInterval(() => {}, 1_000);
