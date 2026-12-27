// The window people open from WorkMux: the three calls on mcp.port, and on ui.port the page with one WebSocket. The page
// reads with GET and does everything else over the WebSocket: it changes labels, says which printer it has connected and
// prints. What a person may do is decided here: from somebody who only watches nothing but reading is taken.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

import { WebSocketServer } from "ws";
import { z } from "zod";

import { CLOSE_PATH, OPEN_PATH, SOCKET_PATHS, STATE_PATH } from "./contract.mjs";
import { ToolError, replaceFile } from "./files.mjs";
import { UnclearPrint, createJobs } from "./jobs.mjs";
import { Conflict } from "./labels.mjs";
import { DEFAULT_MODEL, LABEL_TYPES, MODELS, MODELS_URL } from "./models.mjs";
import { FONT_FILES, MAX_IMAGE_BYTES, decodeImage } from "./raster.mjs";
import { BARCODE_FORMATS, labelSize } from "./render.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ttf": "font/ttf",
};
// niimbluelib times its packets in a worker from a blob; without it the browser slows them down in the background.
const PAGE_CSP = "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'";
const MAX_MESSAGE = 2 * 1024 * 1024;
const PING_MS = 30_000;
const WATCH_MS = 2_000; // files uploaded or replaced from outside show up in the page after this long
const PICK_PRINTER = "Ask the person to open the Niimbot window in WorkMux in Chrome or Edge (Safari and iPhones cannot reach the printer), press Connect and pick the printer, then call print again. Nothing was printed.";

/** No page with a printer: `print` has nobody to print. */
class NoPrinter extends ToolError {}

const dependency = (...parts) => path.join(HERE, "node_modules", ...parts);
const compress = promisify(gzip);

// Request path -> file; everything else is 404. Paths are relative, WorkMux may serve the page under a prefix.
function pageFiles() {
  const web = path.join(HERE, "web");
  return new Map([
    ["/", path.join(web, "index.html")],
    ...fs.readdirSync(web).map((name) => [`/${name}`, path.join(web, name)]),
    ["/render.mjs", path.join(HERE, "render.mjs")],
    ["/vendor/niimbluelib.min.js", dependency("@mmote/niimbluelib/dist/umd/niimbluelib.min.js")],
    ["/vendor/bwip-js-gen.mjs", dependency("bwip-js/dist/bwip-js-gen.mjs")],
    ["/vendor/bwipp.mjs", dependency("bwip-js/dist/bwipp.mjs")],
    ...Object.entries(FONT_FILES).map(([name, file]) => [`/vendor/${name}`, file]),
  ]);
}

// What a page says; everything it sends goes through one of these.
const short = z.string().max(300);
const change = { properties: z.record(z.string(), z.unknown()).optional(), items: z.record(z.string(), z.record(z.string(), z.unknown()).nullable()).optional() };
const MESSAGES = {
  hello: z.object({ page: z.string().uuid(), path: short.nullable() }),
  open: z.object({ path: short }),
  create: z.object({ name: short, template: short.optional(), properties: change.properties }),
  change: z.object({ path: short, base: z.number().int(), ...change }),
  template: z.object({ path: short, name: short, overwrite: z.boolean() }),
  upload: z.object({ upload: z.string().uuid(), name: short, data: z.string(), last: z.boolean() }),
  printer: z.object({
    printer: z
      .object({
        transport: z.enum(["bluetooth", "usb"]),
        name: short,
        model: short.nullable(),
        model_id: z.number().nullable(),
        task: short.nullable(),
        printhead_px: z.number().positive().nullable(),
        battery_percent: z.number().nullable(),
        lid_closed: z.boolean().nullable(),
        paper_inserted: z.boolean().nullable(),
        paper_mm: z.object({ width: z.number(), height: z.number() }).nullable(),
        firmware: short.nullable(),
        hardware: short.nullable(),
      })
      .nullable(),
  }),
  print: z.object({ path: short, copies: z.number().int().min(1).max(100), reprint: z.boolean() }),
  claim: z.object({ job: short }),
  report: z.object({ job: short, state: z.enum(["sending", "printing", "done", "failed"]), started: z.boolean(), reason: short.optional(), page: z.number().optional(), progress: z.number().optional() }),
};
const READ_ONLY = ["hello", "open"];

/** `onHumanChange(file)` hears of what a person changed in the page. */
export function createWindow({ contract, files, labels, raster, log, claimMs, silenceMs, stallMs, onHumanChange }) {
  const pages = new Map(); // id the page gave itself -> { id, ws, printer, printerAt }, only of people who may work here
  const sockets = new Set();
  let requested = false; // WorkMux has the window open
  let shown = null; // the label a page that opens starts with
  let web = null;

  const send = (ws, message) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(message));
  const tellAll = (message) => sockets.forEach((ws) => send(ws, message));
  const jobs = createJobs({ claimMs, silenceMs, onChange: (job) => tellAll({ type: "job", job }) });

  // -------------------------------------------------------------------------------------------
  // Labels in the pages

  function labelMessage(file) {
    try {
      const { label } = labels.load(file);
      const images = Object.fromEntries(label.items.filter((item) => item.type === "image").map((item) => [item.path, raster.version(item.path)]));
      return { type: "label", path: file, label, images };
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      return { type: "gone", path: file, error: err.message };
    }
  }

  /** Sends every page what is new in the label it shows and in the list. */
  function refresh() {
    if (!sockets.size) return;
    const messages = new Map([[null, JSON.stringify({ type: "list", ...labels.list() })]]);
    for (const ws of sockets) {
      for (const key of [null, ...(ws.path ? [ws.path] : [])]) {
        if (!messages.has(key)) messages.set(key, JSON.stringify(labelMessage(key)));
        const slot = key ? "label" : "list";
        if (ws.sent[slot] === messages.get(key) || ws.readyState !== ws.OPEN) continue;
        ws.sent[slot] = messages.get(key);
        ws.send(messages.get(key));
      }
    }
  }

  function show(ws, file) {
    ws.path = file;
    ws.sent.label = null;
    refresh();
  }

  // -------------------------------------------------------------------------------------------
  // Printing

  // The page with a printer that connected last; the bot prints there.
  const printerPage = () => [...pages.values()].filter((page) => page.printer).sort((a, b) => b.connectedAt - a.connectedAt)[0];

  /** The page that prints: `pageId` for a person, who prints only on their own printer; without it the one for the bot. */
  function requirePrinter(pageId) {
    if (!requested) throw new NoPrinter(`The Niimbot window is not open and only a person's browser can reach the printer. ${PICK_PRINTER}`);
    const page = pageId ? pages.get(pageId) : printerPage();
    if (page?.printer) return page;
    if (!pages.size) throw new NoPrinter(`The Niimbot window has no page of a person who may print. ${PICK_PRINTER}`);
    throw new NoPrinter(`The Niimbot window is open, but no printer is connected in it. ${PICK_PRINTER}`);
  }

  function checkPrinter(label, { model, model_id: modelId, task, printhead_px: reported }, density, labelType) {
    const known = MODELS[model];
    if (!known) throw new ToolError(`The connected printer (model id ${modelId ?? "unknown"}) is not in the model table of niimbluelib, so it is not known how to print on it. Nothing was printed. Tested models: ${MODELS_URL}`);
    if (!task) throw new ToolError(`niimbluelib does not know the print protocol of the connected ${model}. Nothing was printed. Tested models: ${MODELS_URL}`);
    if (label.model !== model) throw new ToolError(`The label is made for ${label.model} (${MODELS[label.model].dpi} dpi), but the connected printer is ${model} (${known.dpi} dpi). Nothing was printed. Set the model of the label to ${model} (label_update {"model":"${model}"}, or Model in the window), check the preview and print again.`);
    if (density < known.density.min || density > known.density.max) throw new ToolError(`${model} takes a density from ${known.density.min} to ${known.density.max}, not ${density}. Nothing was printed.`);
    if (!known.label_types.includes(labelType)) throw new ToolError(`${model} takes the label types ${known.label_types.join(", ")}, not ${labelType}. Nothing was printed.`);
    const head = reported ?? known.head_px;
    const { width, height } = labelSize(label, known.dpi);
    const across = known.direction === "left" ? height : width;
    if (head && across > head) throw new ToolError(`The label is ${across} dots across the print head, but the head of the ${model} has ${head} (${Math.floor((head * 254) / known.dpi) / 10} mm). Nothing was printed. Make the label ${known.direction === "left" ? "lower" : "narrower"}; it is never scaled down on its own.`);
  }

  /** Starts a print on the printer of the page `pageId`, or of the bot's choice, and returns the id of the job. */
  async function print({ path: value, copies, density, label_type: labelType, reprint }, pageId) {
    requirePrinter(pageId);
    const { file, label } = labels.load(value);
    if (!label.items.length) throw new ToolError(`${file} is empty. Nothing was printed.`);
    const { png, problems } = await raster.render(label);
    if (problems.length) throw new ToolError(`${file} cannot be printed: ${describeProblems(problems)}. Nothing was printed.`);
    // The page may have gone while the label was drawn.
    const page = requirePrinter(pageId);
    density ??= label.density;
    labelType ??= label.label_type;
    checkPrinter(label, page.printer, density, labelType);
    const offer = { job: { model: label.model, label_type: LABEL_TYPES[labelType] }, png: png.toString("base64") };
    return jobs.start({ path: file, revision: label.revision, copies, density, labelType, reprint, offer }, { id: page.id, send: (message) => send(page.ws, message) });
  }

  function printerStatus() {
    const page = printerPage();
    const status = { window_open: requested, pages: pages.size, printer: null, job: jobs.running() ?? undefined };
    if (!page) {
      try {
        requirePrinter();
      } catch (err) {
        status.message = err.message;
      }
      return status;
    }
    const known = MODELS[page.printer.model];
    return { ...status, printer: { ...page.printer, dpi: known?.dpi ?? null, density: known?.density, label_types: known?.label_types, age_s: Math.round((Date.now() - page.printerAt) / 1000) } };
  }

  // -------------------------------------------------------------------------------------------
  // Messages of a page

  const HANDLERS = {
    hello(ws, { page: id, path: value }) {
      if (!ws.visitor.readOnly) {
        // The same page after a lost connection: its printer is still there, the old socket only has not noticed yet.
        const before = pages.get(id);
        pages.set(id, { printer: null, ...before, id, ws });
        ws.pageId = id;
        before?.ws.terminate();
      }
      send(ws, { type: "welcome", readOnly: ws.visitor.readOnly, models: MODELS, defaultModel: DEFAULT_MODEL, barcodeFormats: BARCODE_FORMATS, stallMs, shown: value ?? shown, job: jobs.running() });
      refresh();
    },
    open(ws, { path: value }) {
      show(ws, labels.resolve(value));
    },
    create(ws, { name, template, properties }) {
      const { file } = labels.create(name, { by: ws.pageId, template, properties });
      show(ws, file);
      return { path: file };
    },
    change(ws, { path: value, base, properties, items }) {
      const { label } = labels.change(value, { base, by: ws.pageId, properties, items });
      return { revision: label.revision };
    },
    template(ws, { path: value, name, overwrite }) {
      return { path: labels.saveTemplate(value, name, { by: ws.pageId, overwrite }).file };
    },
    async upload(ws, { upload: id, name, data, last }) {
      if (ws.upload?.id !== id) ws.upload = { id, parts: [], size: 0 };
      const { upload } = ws;
      const part = Buffer.from(data, "base64");
      upload.size += part.length;
      if (upload.size > MAX_IMAGE_BYTES) {
        ws.upload = null;
        throw new ToolError(`The image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB; make it smaller`);
      }
      upload.parts.push(part);
      if (!last) return {};
      ws.upload = null;
      const whole = Buffer.concat(upload.parts);
      const clean = path.basename(name.replaceAll("\\", "/")).replace(/[^\p{L}\p{N} ._()-]/gu, "_").replace(/^\.+/, "").slice(-80) || "image";
      await decodeImage(whole, clean);
      const file = files.freeFile(clean);
      replaceFile(file, whole);
      files.changedByPerson(file);
      return { path: path.relative(files.workDir, file) };
    },
    printer(ws, { printer }) {
      const page = pages.get(ws.pageId);
      if (printer && !page.printer) page.connectedAt = Date.now();
      Object.assign(page, { printer, printerAt: Date.now() });
    },
    async print(ws, args) {
      return { job: jobs.status(await print(args, ws.pageId)) };
    },
    claim(ws, { job }) {
      send(ws, { type: jobs.claim(ws.pageId, job) ? "grant" : "deny", job });
    },
    report(ws, { job, ...report }) {
      jobs.report(ws.pageId, job, report);
    },
  };

  async function receive(ws, data) {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    const { type, id } = message ?? {};
    if (!Object.hasOwn(MESSAGES, type)) return;
    const reply = (result) => id !== undefined && send(ws, { type: "reply", id, ...result });
    if (ws.visitor.readOnly && !READ_ONLY.includes(type)) return reply({ ok: false, error: "You can only watch here, not change labels or print." });
    if (!READ_ONLY.includes(type) && !ws.pageId) return;
    try {
      const { success, data: args, error } = MESSAGES[type].safeParse(message);
      if (!success) throw new ToolError(`The page sent an invalid ${type}: ${error.issues[0].path.join(".")} ${error.issues[0].message}`);
      reply({ ok: true, ...(await HANDLERS[type](ws, args)) });
    } catch (err) {
      if (!(err instanceof ToolError)) log(`${type} of a page failed:`, err);
      reply({
        ok: false,
        error: err instanceof ToolError ? err.message : "Something went wrong in the plugin; try it again.",
        conflict: err instanceof Conflict ? { label: err.label, ids: err.ids } : undefined,
        noPrinter: err instanceof NoPrinter || undefined,
        needsReprint: err instanceof UnclearPrint || undefined,
      });
    }
  }

  function connect(ws, visitor) {
    Object.assign(ws, { visitor, alive: true, path: null, sent: {}, pageId: null, upload: null });
    sockets.add(ws);
    ws.on("pong", () => (ws.alive = true));
    ws.on("error", (err) => log(`window connection: ${err.message}`));
    ws.on("message", (data) => receive(ws, data));
    ws.on("close", () => {
      sockets.delete(ws);
      if (pages.get(ws.pageId)?.ws !== ws) return;
      pages.delete(ws.pageId);
      jobs.pageGone(ws.pageId);
    });
  }

  // -------------------------------------------------------------------------------------------
  // HTTP

  const answer = () => JSON.stringify({ ...contract.answer({ state: "open", requested, wanted: true }, files.forWorkMux()), webSocketPaths: [SOCKET_PATHS.page] });

  function setOpen(open) {
    requested = open;
    if (!open) for (const ws of sockets) ws.close(1001, "the window was closed");
  }

  /** The calls of WorkMux on mcp.port; false = not one of them. */
  function handle(req, res, pathname) {
    const method = { [STATE_PATH]: "GET", [OPEN_PATH]: "POST", [CLOSE_PATH]: "POST" }[pathname];
    if (!method) return false;
    const refuse = (code, text) => res.writeHead(code, { "content-type": "text/plain" }).end(text);
    if (!contract.allows(req)) refuse(401, "unauthorized");
    else if (req.method !== method) refuse(405, `use ${method}`);
    else {
      if (pathname !== STATE_PATH) setOpen(pathname === OPEN_PATH);
      res.writeHead(200, { "content-type": "application/json" }).end(answer());
    }
    return true;
  }

  // Null when the request line holds no valid URL (`GET //`).
  function requestUrl(req) {
    try {
      return new URL(req.url, "http://localhost");
    } catch {
      return null;
    }
  }

  async function serve(port) {
    const page = pageFiles();
    const compressed = new Map(); // file -> Promise of it as gzip; they do not change while the plugin runs
    const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_MESSAGE });

    async function sendPng(res, png) {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store", "x-content-type-options": "nosniff" }).end(await png);
    }

    async function get(req, res, { pathname, searchParams }) {
      if (pathname === "/image") return sendPng(res, await raster.forPage(searchParams.get("path")));
      if (pathname === "/preview.png") {
        const { png, problems } = await raster.render(labels.load(searchParams.get("path")).label);
        if (problems.length) throw new ToolError(describeProblems(problems));
        return sendPng(res, png);
      }
      const file = page.get(pathname);
      if (!file) return res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      const headers = { "content-type": TYPES[path.extname(file)], "cache-control": "no-cache", vary: "accept-encoding", "x-content-type-options": "nosniff", "content-security-policy": PAGE_CSP };
      if (!/\bgzip\b/.test(req.headers["accept-encoding"] ?? "")) return res.writeHead(200, headers).end(await fs.promises.readFile(file));
      if (!compressed.has(file)) compressed.set(file, fs.promises.readFile(file).then((data) => compress(data)));
      res.writeHead(200, { ...headers, "content-encoding": "gzip" }).end(await compressed.get(file));
    }

    const server = http.createServer(async (req, res) => {
      const refuse = (code, text) => res.writeHead(code, { "content-type": "text/plain; charset=utf-8" }).end(text);
      if (!contract.visitor(req)) return refuse(401, "unauthorized");
      if (req.method !== "GET") return refuse(405, "use GET");
      const url = requestUrl(req);
      if (!url) return refuse(400, "bad request");
      try {
        await get(req, res, url);
      } catch (err) {
        if (!(err instanceof ToolError)) log(`GET ${url.pathname} failed:`, err);
        if (res.headersSent) res.destroy();
        else if (err instanceof ToolError) refuse(422, err.message);
        else refuse(500, "internal error");
      }
    });

    server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      const refuse = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      const visitor = contract.visitor(req);
      if (!visitor) return refuse("401 Unauthorized");
      if (requestUrl(req)?.pathname !== SOCKET_PATHS.page) return refuse("404 Not Found");
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (requested) connect(ws, visitor);
        else ws.close(1013, "the window is not open");
      });
    });

    // A browser that disappeared without closing its connection must not count as one with a printer.
    const ping = setInterval(() => {
      for (const ws of sockets) {
        if (!ws.alive) ws.terminate();
        ws.alive = false;
        ws.ping();
      }
    }, PING_MS);
    const watch = setInterval(refresh, WATCH_MS);
    ping.unref();
    watch.unref();

    await new Promise((resolve, reject) => server.once("error", reject).listen(port, "0.0.0.0", resolve));
    log(`window on http://0.0.0.0:${port}/`);
    web = {
      close() {
        clearInterval(ping);
        clearInterval(watch);
        setOpen(false);
        server.close();
        server.closeAllConnections();
      },
    };
  }

  return {
    handle,
    serve,
    close: () => web?.close(),
    print,
    printerStatus,
    jobs,
    /** A label was saved, by a page or by the bot. */
    labelChanged(file, by) {
      if (!labels.isTemplate(file)) shown = file;
      if (pages.has(by)) {
        files.changedByPerson(file);
        onHumanChange(file);
      }
      refresh();
    },
    /** Shows a label in every page; says how many there are. */
    show(file) {
      shown = file;
      tellAll({ type: "show", path: file });
      return sockets.size;
    },
    isOpen: () => requested,
  };
}

export const describeProblems = (problems) => problems.map(({ id, message }) => `${id}: ${message}`).join("; ");
