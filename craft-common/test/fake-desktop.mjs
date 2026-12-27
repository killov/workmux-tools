#!/usr/bin/env node
// Stand-ins for everything a plugin's window starts, for window.test.mjs. The name it is run under decides:
//   fakecraft-cli mcp [--bridge <host:port>]   the CLI, with an engine of its own or over the app's control port
//   fakecraft --control <port> …               the desktop app; a person's steps come as JSON lines on $HOME/person. With a
//                                              real display "main window" shows one (desktop.test.mjs)
//   Xvnc, openbox, pulseaudio, parec           just enough to be started, connected to and stopped
//   xdotool                                    types into the agent of the desktop app
//   fakecraft-cli convert <from> <to>          a document in the format of the other extension
// With --agent the app has no control port but an agent (fake-agent-engine.mjs), and the CLI the same engine.
// With --tabs both have the engine of fake-tabs-engine.mjs, with --inline that of fake-inline-engine.mjs and the token in a file, with
// --named that of fake-named-engine.mjs and no token, with --layout that of fake-layout-engine.mjs and none either, nor with
// --standalone, that of fake-standalone-engine.mjs. The CLI talks to the app like FilmCraft's: {id, token, method, params} -> {id, ok, result | error}, one line each.

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";

import { AGENT_TOOLS, Agent, AgentEngine } from "./fake-agent-engine.mjs";
import { Engine } from "./fake-engine.mjs";
import { InlineEngine, decode, encode } from "./fake-inline-engine.mjs";
import { LayoutEngine } from "./fake-layout-engine.mjs";
import { NamedEngine } from "./fake-named-engine.mjs";
import { StandaloneEngine } from "./fake-standalone-engine.mjs";
import { TabsEngine } from "./fake-tabs-engine.mjs";

const me = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

function newEngine(inWindow) {
  if (args.includes("--inline")) return new InlineEngine(inWindow);
  const askFile = inWindow && (() => new Promise((resolve) => fileDialog().once("exit", resolve)));
  if (args.includes("--named")) return new NamedEngine(inWindow, askFile);
  if (args.includes("--layout")) return new LayoutEngine(inWindow, askFile);
  if (args.includes("--standalone")) return new StandaloneEngine();
  if (args.includes("--agent")) return new AgentEngine();
  return args.includes("--tabs") ? new TabsEngine({ inWindow, root: option("--automation-write-root") }) : new Engine(inWindow);
}
const hasToken = !["--named", "--layout", "--standalone"].some((name) => args.includes(name));
const fileDialog = (params = ["60"]) => spawn(path.join(path.dirname(process.argv[1]), "zenity"), params, { stdio: "ignore" });
const tokenFile = (port) => path.join(process.env.XDG_RUNTIME_DIR, `fakecraft-control-${port}.token`);

const TOOLS = ["inspect", "add", "save", "save_copy", "open", "new_from", "mark_dirty", "write", "new_project", "open_demo", "export", "jobs", "ui", "dismiss", "set_cursor", "run", "batch", "autosave", "recover", "new", "undo", "edit_inside", "execute", "command_line", "list_commands"];

// Like FilmCraft's CLI: a connection for the request, and the whole request once more when that connection fails.
async function bridge(host, port, method, params) {
  const token = hasToken ? (process.env.FAKECRAFT_CONTROL_TOKEN ?? fs.readFileSync(tokenFile(port), "utf8")) : undefined;
  for (let attempt = 0; ; attempt++) {
    const socket = net.connect(port, host);
    try {
      const line = await new Promise((resolve, reject) => {
        socket.on("error", reject).on("close", () => reject(new Error("closed")));
        createInterface({ input: socket }).once("line", resolve);
        socket.write(`${JSON.stringify({ id: attempt, token, method, params })}\n`);
      });
      const { ok, result, error } = JSON.parse(line);
      if (ok) return result;
      throw new Error(error);
    } catch (err) {
      if (!socket.destroyed) throw err;
      // The tests of the desktop application want to see its bridge end.
      if (attempt) process.exit(1);
    } finally {
      socket.destroy();
    }
  }
}

async function cli() {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  let run;
  if (option("--bridge")) {
    const [host, port] = option("--bridge").split(":");
    run = (name, params) => bridge(host, Number(port), name, params ?? {});
  } else {
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKECRAFT_START_MS ?? 0)));
    const engine = newEngine(false);
    run = (name, params) => engine.run(name, params);
  }
  const server = new Server({ name: "fakecraft", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: args.includes("--agent") ? AGENT_TOOLS : TOOLS.map((name) => ({ name, inputSchema: { type: "object", additionalProperties: true } })) }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      const { name, arguments: params } = req.params;
      let result;
      if (name === "batch") {
        result = [];
        for (const step of params.steps ?? params.commands) result.push(await run(step.id ?? step.command, step.params).catch((err) => ({ error: err.message })));
      } else if (name === "execute") result = await run(params.command, params.params);
      else result = name === "run" ? await run(params.id, params.params) : await run(name, params);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (err) {
      return { content: [{ type: "text", text: err.message }], isError: true };
    }
  });
  await server.connect(new StdioServerTransport());
}

function app() {
  if (args.includes("--agent")) return agentApp();
  const engine = newEngine(true);
  const { HOME, FAKECRAFT_CONTROL_TOKEN = "of the application" } = process.env;
  const expected = hasToken ? FAKECRAFT_CONTROL_TOKEN : undefined;
  if (args.includes("--inline")) fs.writeFileSync(tokenFile(option("--control")), FAKECRAFT_CONTROL_TOKEN);
  if (args.includes("--recover")) {
    const session = JSON.parse(fs.readFileSync(path.join(HOME, "recovery", "workmux", "session.json"), "utf8"));
    engine.load(path.join(HOME, "recovery", "workmux", "snapshot.fake"), session.projectPath);
    engine.dirty = true;
  } else if (!args.includes("--empty") && !["--tabs", "--inline", "--named", "--layout", "--standalone"].some((name) => args.includes(name))) engine.load(args.at(-1));

  const lines = (socket, answer) => createInterface({ input: socket }).on("line", async (line) => socket.write(`${JSON.stringify(await answer(JSON.parse(line)))}\n`));
  net
    .createServer((socket) => lines(socket.on("error", () => {}), ({ id, token, method, params }) => (token === expected ? engine.run(method, params).then((result) => ({ id, ok: true, result }), (err) => ({ id, ok: false, error: err.message })) : { id, ok: false, error: "bad token" })))
    .listen(Number(option("--control")), "127.0.0.1");
  const person = path.join(HOME, "person");
  fs.rmSync(person, { force: true });
  net
    .createServer((socket) =>
      lines(socket, async ({ name, params }) => {
        if (name === "file dialog") fileDialog(params?.args);
        else if (name === "main window") spawn("xev", [], { stdio: "ignore" });
        else if (name === "question") engine.dialog = { command: "quit" };
        else return engine.run(name, params);
        return {};
      }),
    )
    .listen(person);
}

// A person's steps: a tool, or type, send, stop, again and deafen, which are the agent's.
function agentApp() {
  const { HOME } = process.env;
  const { url } = JSON.parse(fs.readFileSync(path.join(HOME, "agent.json"), "utf8"));
  const engine = new AgentEngine();
  const agent = new Agent({ url, engine, log: path.join(HOME, "agent.log"), calls: path.join(HOME, "calls") });
  const person = path.join(HOME, "person");
  fs.rmSync(person, { force: true });
  net
    .createServer((socket) =>
      createInterface({ input: socket }).on("line", async (line) => {
        const { name, params } = JSON.parse(line);
        const answer = ["type", "send", "stop", "again", "deafen"].includes(name) ? await agent[name](params) : await engine.run(name, params);
        socket.write(`${JSON.stringify(answer ?? {})}\n`);
      }),
    )
    .listen(person);
}

// `type` puts its text into the agent's box, `key Return` sends it; the main window is there once the app listens.
async function xdotool() {
  const person = path.join(process.env.HOME, "person");
  const step = (name, params) =>
    new Promise((resolve, reject) => {
      const socket = net.connect(person, () => socket.write(`${JSON.stringify({ name, params })}\n`));
      socket.on("error", reject).once("data", () => resolve(socket.destroy()));
    });
  if (args[0] === "getdisplaygeometry") console.log("1600 900");
  else if (args[0] === "search") process.exitCode = fs.existsSync(person) ? console.log("1") : 1;
  else if (args[0] === "type") await step("type", args.at(-1));
  else if (args[1] === "Return") await step("send");
}

// The token of the window contract must stay in the plugin.
if ("WORKMUX_UI_TOKEN" in process.env) {
  console.error(`WORKMUX_UI_TOKEN reached ${me}`);
  process.exit(1);
}

const listen = (file) => net.createServer((socket) => socket.on("error", () => {}).on("data", (d) => fs.appendFileSync(`${file}.received`, d))).listen(file);

if (args[0] === "--version") console.log("fakecraft-cli 0.0.0");
else if (args[0] === "convert" && !process.env.WORKMUX_UI_TOKEN) fs.writeFileSync(args[2], encode(decode(fs.readFileSync(args[1])), path.extname(args[2])));
else if (me === "fakecraft-cli") await cli();
else if (me === "fakecraft") app();
else if (me === "xdotool") await xdotool();
else if (me === "Xvnc") {
  listen(option("-rfbunixpath"));
  fs.writeSync(3, "99\n");
} else if (me === "pulseaudio") listen(args.find((a) => a.includes("socket=")).match(/socket=(\S+)/)[1]);
else if (me === "parec") setInterval(() => process.stdout.write(Buffer.alloc(1024, 1)), 20);
else setInterval(() => {}, 1_000);
