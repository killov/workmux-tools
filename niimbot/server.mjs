// WorkMux plugin: design labels and print them on NIIMBOT printers, behind a streamable HTTP MCP endpoint.
//
// Labels are files in /work that the tools here and the window (window.mjs) change through labels.mjs. The printer is
// connected over Bluetooth or USB to the computer of a person, so the page in their browser prints; `print` hands it the
// job and waits for its report (jobs.mjs).

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { HUMAN_CHANGED, loadContract } from "./contract.mjs";
import { ToolError, createFiles, replaceFile } from "./files.mjs";
import { Conflict, createLabels, itemChangeSchema, labelChangeSchema, newItemSchema, withIds } from "./labels.mjs";
import { MODELS } from "./models.mjs";
import { createRaster } from "./raster.mjs";
import { createWindow, describeProblems } from "./window.mjs";

// ---------------------------------------------------------------------------------------------
// Configuration

const env = process.env;
const WORK_DIR = path.resolve(env.WORK_DIR || "/work");
const HOST = env.HOST || "0.0.0.0";
const PORT = Number(env.PORT || 8080);
const UI_PORT = Number(env.UI_PORT || 8081);
const MCP_PATH = env.MCP_PATH || "/mcp";
const VERSION = "1.0.0";
const SESSION_IDLE_MS = Number(env.SESSION_IDLE_MINUTES || 60) * 60_000;
const MAX_SESSIONS = Number(env.MAX_SESSIONS || 16);
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// A page that does not take an offered job in this time never prints it.
const CLAIM_MS = Number(env.CLAIM_SECONDS || 5) * 1000;
// The page gives up on a printer without any progress after STALL, the server on a page without any report after more.
const STALL_MS = Number(env.STALL_SECONDS || 30) * 1000;
const SILENCE_MS = STALL_MS * 1.5;
const PRINT_WAIT_MS = Number(env.PRINT_WAIT_SECONDS || 20) * 1000;

const log = (...args) => console.error(new Date().toISOString(), ...args);

fs.mkdirSync(WORK_DIR, { recursive: true });
const contract = loadContract(env);
const files = createFiles({ workDir: WORK_DIR, log });
const raster = createRaster({ files });
const labels = createLabels({ files, onChange: (file, _label, by) => appWindow.labelChanged(file, by) });
const appWindow = createWindow({
  contract,
  files,
  labels,
  raster,
  log,
  claimMs: CLAIM_MS,
  silenceMs: SILENCE_MS,
  stallMs: STALL_MS,
  onHumanChange: (file) => sessions.forEach((session) => session.changedByPerson.add(file)),
});

// ---------------------------------------------------------------------------------------------
// MCP tools

const INSTRUCTIONS = [
  "NIIMBOT labels: design a label, show a preview and print it on the NIIMBOT printer of a person.",
  `Labels are files in ${WORK_DIR}; bring pictures in with plugin_upload_file and hand previews over with plugin_download_file.`,
  "The printer is connected to the person's browser, so print needs the Niimbot window open there with the printer connected; printer_status tells.",
  "Print only when the person asks. When a print ends as unknown, ask them to look at the printer; never repeat it on your own.",
].join("\n");

const LABEL_PATH = z.string().max(300).describe(`Label in ${WORK_DIR}: its path or just the name ("shelf" is ${WORK_DIR}/shelf.niimlabel.json)`);

const mm = (px, dpi) => Math.round((px * 254) / dpi) / 10;

/** What a tool says about a label; the session has seen this revision of it. */
async function labelResult(session, { file, label }) {
  session.seen.set(file, label.revision);
  const { format: _format, version: _version, ...content } = label;
  const { problems } = await raster.render(label);
  return { path: file, ...content, dpi: MODELS[label.model].dpi, problems: problems.length ? problems : undefined };
}

const TOOLS = {
  label_create: {
    title: "Create a label",
    description:
      "Create a label with texts, QR codes, barcodes, pictures and frames, empty or from a template. All sizes are in mm from the top left corner. " +
      "Returns the label with the ids of its items; `problems` lists what does not fit or cannot be encoded, fix it before printing. Refuses an existing name.",
    input: { path: LABEL_PATH, template: z.string().max(300).optional().describe('Start from this template, e.g. "templates/shelf"; items are added to it'), ...labelChangeSchema.shape, items: z.array(newItemSchema).max(100).optional() },
    run: async ({ path: value, template, items, ...properties }, session) => labelResult(session, labels.create(value, { by: session.id, template, items, properties })),
  },
  label_update: {
    title: "Change a label",
    description:
      "Change the size and properties of a label, add, change and remove items. Only what you pass changes, the rest stays as the person left it. " +
      "When a person changed the same item since you last read the label, nothing is saved and you get its current state.",
    input: {
      path: LABEL_PATH,
      ...labelChangeSchema.shape,
      add: z.array(newItemSchema).max(100).optional().describe("Items to add"),
      change: z.array(itemChangeSchema).max(100).optional().describe("Items to change: the id and only the fields that differ"),
      remove: z.array(z.string()).max(100).optional().describe("Ids of items to remove"),
    },
    run: async ({ path: value, add = [], change = [], remove = [], ...properties }, session) => {
      const { file, label } = labels.load(value);
      const existing = new Map(label.items.map((item) => [item.id, item]));
      const items = {};
      for (const id of [...remove, ...change.map((item) => item.id)]) {
        if (!existing.has(id)) throw new ToolError(`${file} has no item "${id}"; it has ${[...existing.keys()].join(", ") || "none"}. Nothing was saved.`);
      }
      for (const id of remove) items[id] = null;
      for (const { id, ...fields } of change) items[id] = { ...(items[id] ?? existing.get(id)), ...fields };
      for (const item of withIds(label, add)) {
        if (existing.has(item.id) || items[item.id]) throw new ToolError(`${file} already has an item "${item.id}"; use change for it. Nothing was saved.`);
        items[item.id] = item;
      }
      try {
        return await labelResult(session, labels.change(file, { base: session.seen.get(file), by: session.id, properties, items }));
      } catch (err) {
        if (!(err instanceof Conflict)) throw err;
        const current = await labelResult(session, { file, label: err.label });
        throw new ToolError(`${err.message}\n${JSON.stringify(current, null, 2)}`);
      }
    },
  },
  label_get: {
    title: "Read a label",
    description: "Content of a label: size, printer model, items with their ids, and problems that would stop a print. Call it before changing a label a person may have edited.",
    input: { path: LABEL_PATH },
    readOnly: true,
    run: async ({ path: value }, session) => labelResult(session, labels.load(value)),
  },
  label_list: {
    title: "List labels and templates",
    description: `Labels and templates in ${WORK_DIR}, the newest first.`,
    input: {},
    readOnly: true,
    run: async () => labels.list(),
  },
  label_preview: {
    title: "Preview a label as PNG",
    description: "Render a label exactly as it will be printed, one pixel per dot of the printer, black and white. Writes <name>.preview.png next to the label and returns its path and size.",
    input: { path: LABEL_PATH },
    run: async ({ path: value }) => {
      const { file, label } = labels.load(value);
      const { png, width, height, problems } = await raster.render(label);
      if (problems.length) throw new ToolError(`${file} cannot be printed as it is: ${describeProblems(problems)}`);
      const preview = file.replace(/\.niimlabel\.json$/, ".preview.png");
      replaceFile(files.resolveInWork(preview, "The preview"), png);
      const { dpi } = MODELS[label.model];
      return { preview, revision: label.revision, width_px: width, height_px: height, width_mm: mm(width, dpi), height_mm: mm(height, dpi), dpi };
    },
  },
  template_save: {
    title: "Save a label as a template",
    description: `Save a copy of a label as ${WORK_DIR}/templates/<name>.niimlabel.json for label_create. Download it for later conversations, ${WORK_DIR} is deleted with this one.`,
    input: { path: LABEL_PATH, name: z.string().min(1).max(100).describe("Name of the template"), overwrite: z.boolean().default(false).describe("Replace an existing template of this name") },
    run: async ({ path: value, name, overwrite }, session) => ({ template: labels.saveTemplate(value, name, { by: session.id, overwrite }).file }),
  },
  label_open: {
    title: "Show a label in the window",
    description: "Show a label in the Niimbot window, so that the person can look at it, edit it and print it.",
    input: { path: LABEL_PATH },
    run: async ({ path: value }) => {
      const { file } = labels.load(value);
      const pages = appWindow.show(file);
      return { path: file, shown_in_pages: pages, message: pages ? "The window shows the label." : "Nobody has the Niimbot window open now; it will show this label when the person opens it in WorkMux." };
    },
  },
  printer_status: {
    title: "Printer status",
    description: "Is the Niimbot window open and which printer is connected in it: model, resolution, print head width, battery, lid, paper, and how old the data is. Without a printer it says what the person has to do.",
    input: {},
    readOnly: true,
    run: async () => appWindow.printerStatus(),
  },
  print: {
    title: "Print a label",
    description:
      "Print a label on the printer connected in the person's Niimbot window. Only when the person asked for it. Waits up to 20 s and returns the job; when it is still running, follow it with print_status. " +
      "State done = printed, failed = nothing was printed, unknown = it broke off and labels may have come out: ask the person, never repeat it on your own.",
    input: {
      path: LABEL_PATH,
      copies: z.number().int().min(1).max(100).default(1).describe("Number of labels"),
      density: labelChangeSchema.shape.density.describe("Darkness for this print (default: the one of the label)"),
      label_type: labelChangeSchema.shape.label_type.describe("Kind of the paper for this print (default: the one of the label)"),
      reprint: z.boolean().default(false).describe("true only after a print ended as unknown and the person said to print it again"),
    },
    destructive: true,
    run: async (args, _session, signal) => {
      const id = await appWindow.print(args);
      await appWindow.jobs.settled(id, PRINT_WAIT_MS, signal);
      const job = appWindow.jobs.status(id);
      if (job.state === "failed") throw new ToolError(job.message);
      return job;
    },
  },
  print_status: {
    title: "State of a print",
    description: "State of a print job: waiting, granted, sending, printing, done, failed (nothing was printed) or unknown (it broke off, labels may have come out).",
    input: { job_id: z.string().max(40).optional().describe("Job from print (default: the last one)") },
    readOnly: true,
    run: async ({ job_id: id }) => appWindow.jobs.status(id),
  },
};

function takeHumanChange(session) {
  if (!session.changedByPerson.size) return undefined;
  const changed = [...session.changedByPerson].join(", ");
  session.changedByPerson.clear();
  return { [HUMAN_CHANGED]: { summary: `A person changed ${changed} in the Niimbot window since your last call; read it again with label_get before you rely on what you know about it.` } };
}

function createMcpServer(session) {
  const server = new McpServer({ name: "niimbot", version: VERSION }, { instructions: INSTRUCTIONS });
  for (const [name, { title, description, input, readOnly = false, destructive = false, run }] of Object.entries(TOOLS)) {
    server.registerTool(name, { title, description, inputSchema: z.object(input).strict(), annotations: { readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: false } }, async (args, extra) => {
      const answer = (text, isError) => ({ content: [{ type: "text", text }], isError, _meta: takeHumanChange(session) });
      try {
        return answer(JSON.stringify(await run(args, session, extra.signal), null, 2));
      } catch (err) {
        if (err instanceof ToolError) return answer(err.message, true);
        log(`tool ${name} failed:`, err);
        return answer(`Internal error: ${err.message}`, true);
      }
    });
  }
  return server;
}

// ---------------------------------------------------------------------------------------------
// Sessions and HTTP

// id -> { id, transport, server, lastSeen, seen: label -> revision the bot knows, changedByPerson: labels to tell it about }
const sessions = new Map();
let shuttingDown = false;

async function closeSession(id, reason) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  log(`session ${id} closed (${reason})`);
  await Promise.allSettled([s.transport.close(), s.server.close()]);
}

async function newSession(req, res, body) {
  if (sessions.size >= MAX_SESSIONS) {
    const [oldest] = [...sessions.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    if (oldest) await closeSession(oldest[0], "too many sessions");
  }
  const s = { id: randomUUID(), lastSeen: Date.now(), seen: new Map(), changedByPerson: new Set() };
  s.transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => s.id,
    onsessioninitialized: (id) => {
      sessions.set(id, s);
      log(`session ${id} started`);
    },
  });
  s.transport.onclose = () => closeSession(s.id, "transport closed");
  s.server = createMcpServer(s);
  await s.server.connect(s.transport);
  await s.transport.handleRequest(req, res, body);
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!size) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("invalid JSON"), { status: 400, rpcCode: -32700 }));
      }
    });
    req.on("error", reject);
  });
}

const httpServer = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url || "/", "http://localhost");
    if (pathname === "/healthz") return sendJson(res, shuttingDown ? 503 : 200, { ok: !shuttingDown, sessions: sessions.size });
    if (appWindow.handle(req, res, pathname)) return;
    if (pathname !== MCP_PATH) return sendJson(res, 404, { error: "not found" });
    if (shuttingDown) return sendJson(res, 503, { jsonrpc: "2.0", error: { code: -32000, message: "server is shutting down" }, id: null });

    const body = req.method === "POST" ? await readBody(req) : undefined;
    const sid = req.headers["mcp-session-id"];
    if (sid) {
      const s = sessions.get(Array.isArray(sid) ? sid[0] : sid);
      if (!s) return sendJson(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
      s.lastSeen = Date.now();
      return await s.transport.handleRequest(req, res, body);
    }
    if (req.method === "POST" && body && !Array.isArray(body) && isInitializeRequest(body)) return await newSession(req, res, body);
    return sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: no valid Mcp-Session-Id header (send initialize first)" }, id: null });
  } catch (err) {
    log("request failed:", err?.message);
    sendJson(res, err.status || 500, { jsonrpc: "2.0", error: { code: err.rpcCode || -32603, message: err.message }, id: null });
  }
});

const idleTimer = setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.lastSeen > SESSION_IDLE_MS) closeSession(id, "idle");
}, 60_000);
idleTimer.unref();

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal}: shutting down`);
  setTimeout(() => process.exit(0), 4_000).unref();
  appWindow.close();
  httpServer.close();
  await Promise.allSettled([...sessions.keys()].map((id) => closeSession(id, signal)));
  httpServer.closeAllConnections();
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// ---------------------------------------------------------------------------------------------
// Start

await appWindow.serve(UI_PORT);
httpServer.listen(PORT, HOST, () => log(`niimbot MCP on http://${HOST}:${PORT}${MCP_PATH}, files in ${WORK_DIR}`));
