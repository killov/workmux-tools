// The window: the label editor on ui.port. HTTP carries the page, the labels and the pictures, the WebSocket tells pages
// about changes and carries print jobs to the page that has a printer. Every request and every upgrade needs the platform's
// token (contract.mjs); who only watches may read, nothing else, and that is decided here.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

import { SOCKET_PATH } from "./contract.mjs";
import { Conflict, IMAGE_TYPES, PAPERS, ToolError, parseLabel } from "./label.mjs";
import { Reprint, createPrintJobs } from "./print-jobs.mjs";
import { errorText, renderLabel } from "./render.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIBRARY = path.join(path.dirname(createRequire(import.meta.url).resolve("@mmote/niimbluelib/package.json")), "dist", "umd", "niimbluelib.min.js");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
// blob: worker: niimbluelib times its packets in one, a page in the background would slow them down.
const PAGE_CSP = "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; worker-src blob:";
const MAX_JSON = 2 * 1024 * 1024;
const MAX_IMAGE = 20 * 1024 * 1024;
const MAX_LISTED = 200; // files in the answer to WorkMux, which takes up to 256 kB
const PING_MS = 15_000;
const SCAN_MS = 2_000; // an upload changes files behind our back
export const MAX_COPIES = 100;

const CONNECT_STEPS =
  "Ask the person to: 1. open the Niimbot window of this conversation in WorkMux, in Chrome or Edge on a computer (Bluetooth or USB) or Chrome on Android (Bluetooth); " +
  "2. turn the printer on and quit the NIIMBOT mobile app; 3. press Connect Bluetooth or Connect USB in the window and pick the printer; 4. keep the window open. Then print again";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, `larger than ${limit / 1024 / 1024} MB`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "send application/json");
  try {
    return Object(JSON.parse(await readBody(req, MAX_JSON)));
  } catch (err) {
    throw err instanceof SyntaxError ? new HttpError(400, "invalid JSON") : err;
  }
}

// What the page says about its printer, reduced to what we use and checked: it becomes the size of the picture.
function printerFrom(value) {
  if (!value || typeof value !== "object") return null;
  const integer = (n, min, max) => (Number.isInteger(n) && n >= min && n <= max ? n : null);
  const text = (s) => (typeof s === "string" ? s.slice(0, 60) : undefined);
  const printer = {
    model: text(value.model) ?? "unknown",
    task: text(value.task) ?? null,
    connection: text(value.connection),
    firmware: text(value.firmware),
    dpi: integer(value.dpi, 100, 600),
    head_px: integer(value.head_px, 48, 2400),
    direction: value.direction === "left" ? "left" : "top",
    density: { min: integer(value.density?.min, 1, 20) ?? 1, max: integer(value.density?.max, 1, 20) ?? 5, default: integer(value.density?.default, 1, 20) ?? 3 },
    papers: Object.keys(PAPERS).filter((name) => value.papers?.includes?.(name)),
    battery_percent: integer(value.battery_percent, 0, 100) ?? undefined,
    cover_closed: typeof value.cover_closed === "boolean" ? value.cover_closed : undefined,
    paper_loaded: typeof value.paper_loaded === "boolean" ? value.paper_loaded : undefined,
    roll: Number.isFinite(value.roll?.width) && Number.isFinite(value.roll?.height) ? { width: value.roll.width, height: value.roll.height } : undefined,
  };
  return printer.dpi && printer.head_px ? printer : null;
}

export async function startWindow({ port, contract, store, simulator, log }) {
  const pageFiles = new Map([["/", path.join(HERE, "web", "index.html")], ["/niimbluelib.js", LIBRARY]]);
  for (const name of fs.readdirSync(path.join(HERE, "web"))) if (name !== "simulator.js" || simulator) pageFiles.set(`/${name}`, path.join(HERE, "web", name));

  let open = false;
  const pages = new Map(); // id the page gave itself -> { id, send, end, printer, since, unsaved }
  const humanChanged = new Map(); // file -> ISO time of the person's last change
  const untold = new Set(); // files a person changed since the bot's last call
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_JSON });
  const broadcast = (message) => wss.clients.forEach((ws) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(message)));
  const jobs = createPrintJobs({
    onChange(job) {
      broadcast({ type: "job", job });
      if (!open && !jobs.active()) disconnect();
    },
  });

  let known = "";
  function labelsChanged() {
    const labels = store.list();
    const text = JSON.stringify(labels);
    if (text === known) return;
    known = text;
    broadcast({ type: "labels", labels });
  }

  function byPerson(file) {
    humanChanged.set(file, new Date().toISOString());
    untold.add(file);
    labelsChanged();
  }

  // -------------------------------------------------------------------------------------------
  // Printing, for the bot and for the person in the window

  function pageWithPrinter(id) {
    const all = [...pages.values()];
    const connected = all.filter((page) => page.printer && (!id || page.id === id)).sort((a, b) => b.since - a.since);
    const ready = connected.find((page) => page.printer.task);
    if (ready) return ready;
    if (connected.length) throw new ToolError(`The printer ${connected[0].printer.model} is connected, but how it prints is not known. Ask the person to choose its Print protocol under Printer in the Niimbot window, then print again`);
    if (id) throw new ToolError("No printer is connected in this window; connect it first");
    if (all.length) throw new ToolError(`The Niimbot window is open, but no printer is connected in it. ${CONNECT_STEPS}`);
    if (wss.clients.size) throw new ToolError(`The Niimbot window is open only for people who may watch, not print. ${CONNECT_STEPS} (it has to be somebody who may work in the window)`);
    throw new ToolError(`The Niimbot window is not open, and the printer can be reached only through it. ${CONNECT_STEPS}`);
  }

  /** Starts a print and returns its job; throws ToolError when nothing was sent. */
  async function print({ path: value, copies = 1, density, paper, reprint = false, by, page: pageId }) {
    pageWithPrinter(pageId);
    if (!Number.isInteger(copies) || copies < 1 || copies > MAX_COPIES) throw new ToolError(`copies must be a whole number from 1 to ${MAX_COPIES}`);
    const { path: file, label } = store.read(value);
    const page = pageWithPrinter(pageId);
    const { printer } = page;
    const strength = density ?? label.print.density ?? printer.density.default;
    if (!Number.isInteger(strength) || strength < printer.density.min || strength > printer.density.max) throw new ToolError(`density must be a whole number from ${printer.density.min} to ${printer.density.max} for ${printer.model}`);
    const kind = paper ?? label.print.paper;
    if (!Object.hasOwn(PAPERS, kind) || (printer.papers.length && !printer.papers.includes(kind))) throw new ToolError(`${printer.model} does not print on paper ${JSON.stringify(kind)}; it takes ${printer.papers.join(", ")}`);
    const picture = await renderLabel(label, { store, target: { dpi: printer.dpi, headPx: printer.head_px, direction: printer.direction } });
    if (picture.errors.length) throw new ToolError(`Nothing was printed, the label has errors: ${errorText(picture.errors)}`);
    if (pages.get(page.id) !== page || !page.printer) throw new ToolError("Nothing was printed: the printer has just disconnected. Connect it in the window and print again");
    const job = jobs.start({ page, by, copies, density: strength, paper: PAPERS[kind], reprint: reprint === true, label: { path: file, hash: picture.hash, png: picture.printPng(), height: label.height } });
    return { ...job, density: strength, paper: kind, printer: printer.model, warnings: picture.warnings };
  }

  // -------------------------------------------------------------------------------------------
  // HTTP

  async function sendPicture(label) {
    const picture = await renderLabel(label, { store });
    return { png: `data:image/png;base64,${picture.png().toString("base64")}`, width: picture.width, height: picture.height, warnings: picture.warnings, errors: picture.errors };
  }

  const routes = {
    "GET /api/labels": () => ({ labels: store.list() }),
    "GET /api/label": (_req, url) => store.read(url.searchParams.get("path")),
    "GET /api/picture": (_req, url) => sendPicture(store.read(url.searchParams.get("path")).label),
    "POST /api/picture": async (req) => sendPicture(parseLabel((await readJson(req)).label)),
    async "POST /api/label"(req) {
      const { path: value, label, revision } = await readJson(req);
      if (revision !== null && typeof revision !== "string") throw new HttpError(400, "revision must be the one the label was read with, or null for a new file");
      const saved = store.write(value, label, revision);
      byPerson(saved.path);
      return saved;
    },
    async "POST /api/image"(req, url) {
      const type = req.headers["content-type"]?.match(/^image\/(png|jpeg|webp)$/)?.[1].replace("jpeg", "jpg");
      if (!IMAGE_TYPES.includes(type)) throw new HttpError(415, "use a PNG, JPEG or WebP image");
      const bytes = await readBody(req, MAX_IMAGE);
      const name = path.parse(url.searchParams.get("name") ?? "").name.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 60) || "image";
      let file = store.resolveInWork(path.join("images", `${name}.${type}`));
      for (let n = 2; fs.existsSync(file); n++) file = store.resolveInWork(path.join("images", `${name}-${n}.${type}`));
      store.writeFile(file, bytes);
      byPerson(file);
      return { path: file };
    },
    async "POST /api/print"(req) {
      const { path: value, copies, density, paper, reprint, page } = await readJson(req);
      if (typeof page !== "string") throw new HttpError(400, "page must say which window prints");
      return { job: await print({ path: value, copies, density, paper, reprint, page, by: "person" }) };
    },
  };

  function requestUrl(req) {
    try {
      return new URL(req.url, "http://localhost");
    } catch {
      return null;
    }
  }

  function sendJson(res, status, body) {
    if (res.headersSent) return;
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify(body));
  }

  const server = http.createServer(async (req, res) => {
    try {
      const visitor = contract.visitor(req);
      if (!visitor) throw new HttpError(401, "unauthorized");
      if (visitor.readOnly && req.method !== "GET") throw new HttpError(403, "you may only watch in this window");
      const url = requestUrl(req);
      if (!url) throw new HttpError(400, "bad request");
      const route = routes[`${req.method} ${url.pathname}`];
      if (route) return sendJson(res, 200, await route(req, url));
      if (req.method !== "GET") throw new HttpError(405, "use GET");
      const file = pageFiles.get(url.pathname);
      if (!file) throw new HttpError(404, "not found");
      res.writeHead(200, { "content-type": TYPES[path.extname(file)], "cache-control": "no-cache", "x-content-type-options": "nosniff", "content-security-policy": PAGE_CSP });
      fs.createReadStream(file).pipe(res);
    } catch (err) {
      const status = err.status ?? (err instanceof Conflict || err instanceof Reprint ? 409 : err instanceof ToolError ? 422 : 500);
      if (status === 500) log("window request failed:", err.message);
      sendJson(res, status, { error: status === 500 ? "internal error" : err.message, reprint: err instanceof Reprint || undefined });
    }
  });

  // -------------------------------------------------------------------------------------------
  // WebSocket

  function connect(ws, { readOnly }) {
    ws.alive = true;
    ws.on("pong", () => (ws.alive = true));
    ws.on("error", (err) => log(`window connection: ${err.message}`));
    const send = (message) => {
      if (ws.readyState !== ws.OPEN) return false;
      ws.send(JSON.stringify(message));
      return true;
    };
    let page = null;
    ws.on("message", (data) => {
      if (readOnly) return send({ type: "error", status: 403, error: "you may only watch in this window" });
      let message;
      try {
        message = Object(JSON.parse(data));
      } catch {
        return send({ type: "error", status: 400, error: "invalid JSON" });
      }
      if (message.type === "state") {
        if (!page) {
          page = { id: typeof message.page === "string" ? message.page.slice(0, 60) : randomUUID(), send, end: () => ws.terminate() };
          // The same page over a new connection: the old one is dead, its job goes on.
          pages.get(page.id)?.end();
          pages.set(page.id, page);
        }
        const printer = printerFrom(message.printer);
        if (printer && !page.printer) page.since = Date.now();
        page.printer = printer;
        page.unsaved = typeof message.unsaved === "string" ? message.unsaved : null;
      } else if (page) {
        jobs.message(page, message);
        if (message.type === "result") send({ type: "ack", job: message.job });
      }
    });
    ws.on("close", () => {
      if (!page || pages.get(page.id) !== page) return;
      pages.delete(page.id);
      jobs.pageGone(page);
    });
    send({ type: "welcome", readOnly, simulator, labels: store.list(), job: jobs.get() });
  }

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    const refuse = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const visitor = contract.visitor(req);
    if (!visitor) return refuse("401 Unauthorized");
    const url = requestUrl(req);
    if (!url) return refuse("400 Bad Request");
    if (url.pathname !== SOCKET_PATH) return refuse("404 Not Found");
    wss.handleUpgrade(req, socket, head, (ws) => (open ? connect(ws, visitor) : ws.close(1013, "the window is not open")));
  });

  const disconnect = () => wss.clients.forEach((ws) => ws.close(1001, "the window was closed"));

  const ping = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      ws.alive = false;
      ws.ping();
    }
  }, PING_MS);
  const scan = setInterval(() => wss.clients.size && labelsChanged(), SCAN_MS);

  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "0.0.0.0", resolve));
  log(`window on http://0.0.0.0:${port}/`);

  return {
    jobs,
    print,
    labelsChanged,
    open: () => (open = true),
    /** A running print finishes first. */
    close() {
      open = false;
      if (!jobs.active()) disconnect();
    },
    /** What WorkMux gets: the files in /work, those a person changed first. */
    status() {
      const files = store.files().map(({ file, size, modified }) => ({ path: path.relative(store.resolveInWork("."), file), size, modifiedAt: modified.toISOString(), humanChangedAt: humanChanged.get(file) }));
      const changed = files.filter((file) => file.humanChangedAt).sort((a, b) => b.humanChangedAt.localeCompare(a.humanChangedAt));
      return { open, humanChangedAt: changed[0]?.humanChangedAt, files: [...changed, ...files.filter((file) => !file.humanChangedAt)].slice(0, MAX_LISTED) };
    },
    /** For printer_status: who is there and what is missing for a print. */
    printer() {
      let missing;
      let page;
      try {
        page = pageWithPrinter();
      } catch (err) {
        missing = err.message;
      }
      return { window: open ? "open" : "closed", people_connected: wss.clients.size, can_print: Boolean(page), printer: (page ?? [...pages.values()].find((other) => other.printer))?.printer ?? null, what_to_do: missing };
    },
    /** Labels somebody edits in the window and has not saved. */
    unsaved: () => [...pages.values()].map((page) => page.unsaved).filter(Boolean),
    /** The files a person changed since the last call, once. */
    takeChanges() {
      const files = [...untold];
      untold.clear();
      return files;
    },
    shutdown() {
      clearInterval(ping);
      clearInterval(scan);
      disconnect();
      server.close();
      setTimeout(() => server.closeAllConnections(), 300).unref();
    },
  };
}
