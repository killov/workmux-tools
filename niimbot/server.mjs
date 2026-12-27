// WorkMux plugin: labels for NIIMBOT printers behind a streamable HTTP MCP endpoint, with an editor for people.
//
// Tools:
//   label_create, label_update, label_get, label_list   labels as files in /work (label.mjs)
//   label_preview                                       the label as PNG, the same pixels the printer gets (render.mjs)
//   template_save, template_use                         labels to start from, in /work/templates
//   printer_status, print, print_status                 the printer behind somebody's browser (window.mjs, print-jobs.mjs)
//
// The container cannot reach the printer: it hangs on a person's computer or phone over Bluetooth or USB. The window
// (ui.port) connects it from their browser, and a print of the bot goes through that page.

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

import { CLOSE_PATH, HUMAN_CHANGED, OPEN_PATH, STATE_PATH, loadContract } from "./contract.mjs";
import { BARCODES, FONTS, PAPERS, SUFFIX, ToolError, createStore, editLabel, parseLabel } from "./label.mjs";
import { errorText, renderLabel } from "./render.mjs";
import { MAX_COPIES, startWindow } from "./window.mjs";

// ---------------------------------------------------------------------------------------------
// Configuration

const env = process.env;
const WORK_DIR = path.resolve(env.WORK_DIR || "/work");
const HOST = env.HOST || "0.0.0.0";
const PORT = Number(env.PORT || 8080);
const UI_PORT = Number(env.UI_PORT || 8081);
const MCP_PATH = env.MCP_PATH || "/mcp";
const { version: VERSION } = JSON.parse(fs.readFileSync(new URL("package.json", import.meta.url), "utf8"));
const SESSION_IDLE_MS = Number(env.SESSION_IDLE_MINUTES || 60) * 60_000;
const MAX_SESSIONS = Number(env.MAX_SESSIONS || 16);
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// A client gives a call about a minute; a longer print goes on and print_status tells how it ended.
const PRINT_WAIT_MS = 25_000;
// A printer made of JavaScript in the window, for tests of the plugin without a real one.
const SIMULATOR = env.NIIMBOT_SIMULATOR === "1";

const log = (...args) => console.error(new Date().toISOString(), ...args);

const contract = loadContract(env);
const store = createStore(WORK_DIR);
let win = null; // the window, from the start on

// ---------------------------------------------------------------------------------------------
// Labels

const summary = ({ width, height, dpi, print, elements }) => ({ width, height, dpi, ...print, elements });

// The bot gets no label it could not print: a code that does not fit fails the call and nothing is written.
async function save(file, label, base) {
  const picture = await renderLabel(label, { store });
  if (picture.errors.length) throw new ToolError(`Nothing was saved, the label has errors: ${errorText(picture.errors)}`);
  const saved = store.write(file, label, base);
  win.labelsChanged();
  return { ...saved, ...summary(label), warnings: picture.warnings };
}

const createLabel = ({ path: file, overwrite, density, paper, elements, width, height, dpi }) =>
  save(file, parseLabel({ width, height, dpi, elements, print: { density, paper } }), overwrite === true ? undefined : null);

async function updateLabel({ path: file, ...edit }) {
  const { path: abs, label, revision } = store.read(file);
  return save(abs, editLabel(label, edit), revision);
}

async function previewLabel({ path: value, output }) {
  const { path: file, label, revision } = store.read(value);
  const picture = await renderLabel(label, { store });
  if (picture.errors.length) throw new ToolError(`The label has errors: ${errorText(picture.errors)}`);
  const png = store.resolveInWork(output ?? `${file.slice(0, -SUFFIX.length)}.preview.png`, "output");
  if (!/\.png$/i.test(png)) throw new ToolError(`output ${png} must end with .png`);
  store.writeFile(png, picture.png());
  return { preview: png, width_px: picture.width, height_px: picture.height, dpi: picture.dpi, label: file, revision, warnings: picture.warnings };
}

function saveTemplate({ path: value, name, overwrite }) {
  const { label } = store.read(value);
  const saved = store.write(store.templatePath(name), label, overwrite === true ? undefined : null);
  win.labelsChanged();
  return { template: saved.path };
}

function applyTemplate({ template, path: file, overwrite, ...edit }) {
  // Only a bare name means a template: a path has to give the very file it names, not a template of the same name.
  const isTemplate = !String(template).includes("/") && fs.existsSync(store.templatePath(template));
  const { label } = store.read(isTemplate ? store.templatePath(template) : template);
  return save(file, editLabel(label, edit), overwrite === true ? undefined : null);
}

// ---------------------------------------------------------------------------------------------
// Printing

const CONFIRM_TEXT =
  "Nothing was printed. Printing uses up labels: show the person the label_preview PNG and the number of copies, and call print again with confirm: true once they agree. " +
  "Their explicit request to print this very label is an agreement.";

async function print({ path: file, copies, density, paper, confirm, reprint }) {
  if (confirm !== true) throw new ToolError(CONFIRM_TEXT);
  const { job_id, state: _state, message: _message, ...started } = await win.print({ path: file, copies, density, paper, reprint, by: "bot" });
  const job = await win.jobs.settled(job_id, PRINT_WAIT_MS);
  const result = { ...started, ...job, next: job.state === "printing" ? "Still printing. Ask print_status for the result; do not call print again." : undefined };
  return { result, isError: !["done", "printing"].includes(job.state) };
}

function printStatus({ job_id }) {
  const job = win.jobs.get(job_id);
  if (!job) throw new ToolError(job_id ? `There is no print job ${JSON.stringify(job_id)}` : "Nothing was printed yet");
  return job;
}

// ---------------------------------------------------------------------------------------------
// MCP server

const INSTRUCTIONS = [
  "Labels for NIIMBOT printers (made for the B21 Pro: 300 dpi, 48.8 mm print head). Sizes are millimetres, 0,0 is the top left corner.",
  "label_create or template_use -> label_preview, show the PNG to the person -> print with confirm: true once they agree.",
  "The printer hangs on the person's computer or phone: they open the Niimbot window in WorkMux, connect it there and may edit the same label.",
  "After an uncertain print (state unknown) ask the person to look at the printer; never repeat a print on your own.",
].join("\n");

const labelProps = {
  width: { type: "number", minimum: 5, maximum: 100, description: "Width in mm, along the print head (B21 Pro prints 48.8 mm of it)" },
  height: { type: "number", minimum: 5, maximum: 300, description: "Height in mm, the direction the label comes out" },
  dpi: { type: "integer", enum: [203, 300], description: "Resolution of the printer: 300 (default; B21 Pro) or 203 (B1, B21…)" },
  density: { type: "integer", description: "Darkness of the print; B21 Pro takes 1-5, without it the printer's default (3)" },
  paper: { type: "string", enum: Object.keys(PAPERS), description: "Kind of the roll, default gaps" },
};
const elementProps = {
  id: { type: "string", description: "Name of the element for later changes; made up when missing (text1, qr1…)" },
  type: { type: "string", enum: ["text", "qr", "barcode", "image", "line", "rect"] },
  x: { type: "number", description: "Left edge of the box in mm" },
  y: { type: "number", description: "Top edge of the box in mm" },
  w: { type: "number", description: "Width of the box in mm" },
  h: { type: "number", description: "Height of the box in mm; the smaller side of a line is its thickness" },
  rotation: { type: "integer", enum: [0, 90, 180, 270], description: "Turns the content inside the box, clockwise" },
  text: { type: "string", description: "text: the text, \\n starts a new line, long lines wrap" },
  size: { type: ["number", "null"], description: "text: size in points; without it as large as the box allows" },
  font: { type: "string", enum: FONTS, description: "text: default sans" },
  bold: { type: "boolean", description: "text" },
  align: { type: "string", enum: ["left", "center", "right"], description: "text: default left" },
  valign: { type: "string", enum: ["top", "middle", "bottom"], description: "text: default middle" },
  data: { type: "string", description: "qr, barcode: what the code holds" },
  ecc: { type: "string", enum: ["L", "M", "Q", "H"], description: "qr: error correction, default M" },
  format: { type: "string", enum: BARCODES, description: "barcode: default code128" },
  show_text: { type: "boolean", description: "barcode: the data as text below, default true" },
  path: { type: "string", description: "image: PNG, JPEG or WebP in /work" },
  mode: { type: "string", enum: ["threshold", "dither"], description: "image: threshold (default) for logos, dither for photos" },
  threshold: { type: "integer", minimum: 1, maximum: 254, description: "image: darker than this becomes black, default 128" },
  stretch: { type: "boolean", description: "image: fill the box without keeping the proportions, default false" },
  stroke: { type: "number", description: "rect: thickness of the outline in mm, default 0.3" },
  fill: { type: "boolean", description: "rect: filled, default false" },
};
const elementList = (description) => ({ type: "array", description, items: { type: "object", additionalProperties: false, required: ["type", "x", "y", "w", "h"], properties: elementProps } });
const { type: _type, ...changeable } = elementProps;
const changeList = { type: "array", description: "New values of elements that are there, by id", items: { type: "object", additionalProperties: false, required: ["id"], properties: { ...changeable, id: { type: "string", description: "The element to change" } } } };
const labelPath = { type: "string", description: `Label in /work, e.g. /work/shelf (the file is /work/shelf${SUFFIX})` };
const overwrite = { type: "boolean", description: "Replace the file when it exists, default false" };
const tool = (name, title, description, required, properties, annotations) => ({ name, title, description, inputSchema: { type: "object", additionalProperties: false, required, properties }, annotations });
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

const TOOLS = [
  tool(
    "label_create",
    "Create a label",
    "New label with its elements (text, QR code, barcode, image, line, rectangle) in millimetres. A code needs room: a QR code about 12 mm or more with its white border, which is part of the box. Returns the saved label and warnings. Usual size for the B21 Pro: 40 × 30 mm.",
    ["path", "width", "height", "elements"],
    { path: labelPath, ...labelProps, elements: elementList("Elements, later ones are drawn over earlier ones"), overwrite },
    WRITE,
  ),
  tool("label_update", "Change a label", "Changes a label: its size or print settings, and its elements by id. Elements you do not name stay as they are, also those a person edited in the window.", ["path"], { path: labelPath, ...labelProps, remove: { type: "array", items: { type: "string" }, description: "Ids of elements to delete" }, change: changeList, add: elementList("New elements") }, WRITE),
  tool("label_get", "Read a label", "The label as it is saved now, with the changes a person made in the window.", ["path"], { path: labelPath }, READ),
  tool("label_list", "List labels", "Labels and templates in /work, newest first.", [], {}, READ),
  tool("label_preview", "Preview a label", "Draws the label into a PNG in /work: black and white, at the printer's resolution, exactly what is printed.", ["path"], { path: labelPath, output: { type: "string", description: "PNG in /work, default <label>.preview.png" } }, WRITE),
  tool("template_save", "Save a template", "Saves a copy of a label as a template in /work/templates.", ["path", "name"], { path: labelPath, name: { type: "string", description: "Name of the template" }, overwrite }, WRITE),
  tool("template_use", "Label from a template", "New label from a template, with changes made on the way (e.g. another text), like label_update.", ["template", "path"], { template: { type: "string", description: "Name of the template, or the path of a label (/work/shelf)" }, path: labelPath, ...labelProps, remove: { type: "array", items: { type: "string" }, description: "Ids of elements to leave out" }, change: changeList, add: elementList("Further elements"), overwrite }, WRITE),
  tool("printer_status", "Printer status", "Is the window open and a printer connected in it: model, resolution, battery, cover, paper, size of the loaded roll. When not, what the person has to do.", [], {}, READ),
  tool(
    "print",
    "Print a label",
    "Prints a label on the printer connected in the Niimbot window. Needs confirm: true, given only after the person agreed. Answers within half a minute: done when the printer confirmed all copies, printing when it takes longer (print_status), unknown when the connection broke and the label may or may not have come out.",
    ["path"],
    {
      path: labelPath,
      copies: { type: "integer", minimum: 1, maximum: MAX_COPIES, description: "Default 1" },
      density: labelProps.density,
      paper: labelProps.paper,
      confirm: { type: "boolean", description: "true only after the person agreed to print this label" },
      reprint: { type: "boolean", description: "true only when an earlier print of this label ended uncertain and the person looked at the printer and wants it again" },
    },
    { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  ),
  tool("print_status", "Print result", "State of a print job, also of one a person started in the window: printing, done, failed, cancelled or unknown, and how many copies the printer confirmed.", [], { job_id: { type: "string", description: "Default the last job" } }, READ),
];

const HANDLERS = {
  label_create: createLabel,
  label_update: updateLabel,
  label_get({ path: value }) {
    const { path: file, label, revision } = store.read(value);
    return { path: file, revision, ...summary(label) };
  },
  label_list() {
    const all = store.list().map(({ template, revision: _revision, ...entry }) => [template, entry]);
    const [labels, templates] = [false, true].map((wanted) => all.filter(([template]) => template === wanted).map(([, entry]) => entry));
    return { labels, templates };
  },
  label_preview: previewLabel,
  template_save: saveTemplate,
  template_use: applyTemplate,
  printer_status: () => win.printer(),
  print_status: printStatus,
};

const textResult = (text, isError) => ({ content: [{ type: "text", text }], ...(isError && { isError }) });
const jsonResult = (value, isError) => textResult(JSON.stringify(value, null, 2), isError);

async function callTool(name, args) {
  try {
    if (name === "print") {
      const { result, isError } = await print(args);
      return jsonResult(result, isError);
    }
    if (!Object.hasOwn(HANDLERS, name)) return textResult(`Unknown tool ${name}`, true);
    return jsonResult(await HANDLERS[name](args));
  } catch (err) {
    if (err instanceof ToolError) return textResult(err.message, true);
    log(`tool ${name} failed:`, err?.message);
    return textResult(`Internal error: ${err?.message}`, true);
  }
}

// What a person did in the window since the last call: saved files in _meta (WorkMux tells the agent), unsaved ones as a note.
function withPerson(result) {
  const changed = win.takeChanges();
  const unsaved = win.unsaved();
  if (unsaved.length) result.content.push({ type: "text", text: `Note: a person is editing ${unsaved.join(", ")} in the window and has not saved yet; you see the last saved version.` });
  if (changed.length) result._meta = { [HUMAN_CHANGED]: { summary: `A person saved ${changed.join(", ")} in the Niimbot window since your last call; read a label again with label_get before you rely on what you knew.` } };
  return result;
}

function createMcpServer() {
  const server = new Server({ name: "niimbot", version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => withPerson(await callTool(req.params.name, req.params.arguments ?? {})));
  return server;
}

// ---------------------------------------------------------------------------------------------
// Sessions and HTTP

const sessions = new Map(); // id -> { transport, server, lastSeen }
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
  const s = { lastSeen: Date.now() };
  s.transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      s.id = id;
      sessions.set(id, s);
      log(`session ${id} started`);
    },
  });
  s.transport.onclose = () => s.id && closeSession(s.id, "transport closed");
  s.server = createMcpServer();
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

// The calls of WorkMux about the window, see contract.mjs.
function windowCall(req, res, pathname) {
  if (!contract.allows(req)) return sendJson(res, 401, { error: "unauthorized" });
  if (req.method !== (pathname === STATE_PATH ? "GET" : "POST")) return sendJson(res, 405, { error: "method not allowed" });
  if (pathname === OPEN_PATH) win.open();
  if (pathname === CLOSE_PATH) win.close();
  return sendJson(res, 200, contract.answer(win.status()));
}

const httpServer = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url || "/", "http://localhost");
    if (pathname === "/healthz") return sendJson(res, shuttingDown ? 503 : 200, { ok: !shuttingDown, sessions: sessions.size });
    if ([STATE_PATH, OPEN_PATH, CLOSE_PATH].includes(pathname)) return windowCall(req, res, pathname);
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
  win.shutdown();
  httpServer.close();
  httpServer.closeAllConnections();
  await Promise.allSettled([...sessions.keys()].map((id) => closeSession(id, signal)));
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// ---------------------------------------------------------------------------------------------
// Start

fs.mkdirSync(WORK_DIR, { recursive: true });
win = await startWindow({ port: UI_PORT, contract, store, simulator: SIMULATOR, log });
httpServer.listen(PORT, HOST, () => log(`niimbot MCP on http://${HOST}:${PORT}${MCP_PATH}, files in ${WORK_DIR}${SIMULATOR ? ", simulated printer on" : ""}`));
