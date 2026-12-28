// GENERATED from craft-common/gui/web.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The window's web app on ui.port: the page, and the WebSockets behind it. `vnc` carries the picture and the input,
// `audio` the sound (s16le, 48 kHz, stereo), `status` the state of the window as JSON, `page` the version that runs in
// the browser (browser.mjs). That version also gets its application as static files under app/ and the media of the
// project in pieces under media/. Every request and every upgrade needs the platform's token (contract.mjs); what a
// person may do is decided here, not in the page.

import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { Transform, pipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";

import { WebSocketServer, createWebSocketStream } from "ws";

import { SOCKET_PATHS } from "./contract.mjs";
import { InputFilter } from "./rfb.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};
const PAGE_CSP = "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'";
const MAX_MEDIA_PART = 8 * 1024 * 1024;
const MAX_PROJECT = 256 * 1024 * 1024; // the application in the browser reads no larger one
// A listener on a slow line loses sound instead of hearing it ever later (about 0.5 s).
const MAX_AUDIO_BACKLOG = 96_000;
const PING_MS = 30_000;

// Request path -> file; everything else is 404. Paths are relative, WorkMux may serve the page under a prefix.
function pageFiles() {
  const files = new Map([["/", path.join(HERE, "web", "index.html")]]);
  for (const name of fs.readdirSync(path.join(HERE, "web"))) files.set(`/${name}`, path.join(HERE, "web", name));
  const novnc = path.join(HERE, "node_modules", "@novnc", "novnc");
  for (const dir of ["core", "vendor"]) {
    for (const name of fs.readdirSync(path.join(novnc, dir), { recursive: true })) {
      if (name.endsWith(".js")) files.set(`/novnc/${dir}/${name}`, path.join(novnc, dir, name));
    }
  }
  return files;
}

// The application for the browser below `dir`: request path -> { file, gzip }. Large files are there only compressed.
function appFiles(dir) {
  const files = new Map();
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const gzip = file.endsWith(".gz");
    files.set(`/app/${path.relative(dir, gzip ? file.slice(0, -3) : file).split(path.sep).join("/")}`, { file, gzip });
  }
  return files;
}

// index.html of the application with our script before its own, and the policy that lets exactly its inline scripts run.
function appIndex(file) {
  const html = fs.readFileSync(file, "utf8");
  const hashes = [...html.matchAll(/<script[^>]*>([^]*?)<\/script>/g)].filter(([, code]) => code).map(([, code]) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`);
  return {
    html: html.replace(/<head>/, '<head><script src="../frame.js"></script>'),
    csp: `default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval' ${hashes.join(" ")}`,
  };
}

// Null when the request line holds no valid URL (`GET //`).
function requestUrl(req) {
  try {
    return new URL(req.url, "http://localhost");
  } catch {
    return null;
  }
}

/** `appDir` holds the application for the browser, when the plugin has one, `settings` JSON files for it (`gui.web.settings`). */
export async function startWeb({ port, contract, name, log, window, appDir, settings = {} }) {
  const files = pageFiles();
  const app = appDir ? appFiles(appDir) : new Map();
  const appSettings = new Map(Object.entries(settings).map(([file, value]) => [`/app/${file}`, JSON.stringify(value)]));
  let index = null;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 });
  // The projects a page sends; they compress well.
  const projects = new WebSocketServer({ noServer: true, perMessageDeflate: true, maxPayload: MAX_PROJECT });
  const clients = () => [...wss.clients, ...projects.clients];
  const statusSockets = new Set();
  const controllers = new Map(); // connections to the picture whose person may work in it -> room(), 0 until they ask for a size
  const listeners = new Set();
  let recorder = null;

  const server = http.createServer((req, res) => {
    const refuse = (code, text) => res.writeHead(code, { "content-type": "text/plain" }).end(text);
    if (!contract.visitor(req)) return refuse(401, "unauthorized");
    if (req.method !== "GET") return refuse(405, "use GET");
    const url = requestUrl(req);
    if (!url) return refuse(400, "bad request");
    const { pathname } = url;
    if (appSettings.has(pathname)) return res.writeHead(200, { "content-type": TYPES[".json"], "cache-control": "no-cache", "x-content-type-options": "nosniff" }).end(appSettings.get(pathname));
    if (app.has(pathname)) return sendApp(req, res, url);
    if (pathname.startsWith("/media/")) return sendMedia(res, url, refuse);
    const file = files.get(pathname);
    if (!file) return refuse(404, "not found");
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file)],
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": PAGE_CSP,
    });
    fs.createReadStream(file).pipe(res);
  });

  function sendApp(req, res, url) {
    const { file, gzip } = app.get(url.pathname);
    const headers = { "content-type": TYPES[path.extname(url.pathname)] ?? "application/octet-stream", "x-content-type-options": "nosniff" };
    if (url.pathname === "/app/index.html") {
      index ??= appIndex(file);
      return res.writeHead(200, { ...headers, "cache-control": "no-cache", "content-security-policy": index.csp }).end(index.html);
    }
    // The application names its files with the hash of the build.
    headers["cache-control"] = url.searchParams.has("v") ? "private, max-age=31536000, immutable" : "no-cache";
    headers.vary = "accept-encoding";
    const plain = gzip && !/\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
    if (gzip && !plain) headers["content-encoding"] = "gzip";
    res.writeHead(200, headers);
    pipeline([fs.createReadStream(file), ...(plain ? [createGunzip()] : []), res], () => {});
  }

  // Part of a media file of the open project. The range is in the address: a proxy may drop the Range header.
  function sendMedia(res, url, refuse) {
    const entry = window.browser()?.media(url.pathname.slice("/media/".length));
    if (!entry) return refuse(404, "not found");
    const [offset, length] = ["offset", "length"].map((key) => Number(url.searchParams.get(key) ?? NaN));
    if (![offset, length].every(Number.isSafeInteger) || offset < 0 || length < 1 || length > MAX_MEDIA_PART || offset + length > entry.size) return refuse(416, "no such part");
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
    pipeline(fs.createReadStream(entry.file, { start: offset, end: offset + length - 1 }), res, () => {});
  }

  // How much of the width the application needs a page has. The desktop follows the page with the most room, of several such
  // the one that asked last: a phone must not change the desktop of a person at a computer.
  const room = (width) => Math.min(width, window.minSize?.width ?? 0);

  function vnc(ws, visitor) {
    const socketPath = window.vncSocket();
    if (!socketPath) return ws.close(1013, "the window is not open");
    const allowSize = (width) => {
      if (!controllers.has(ws)) return false; // it closed before this was read
      controllers.set(ws, room(width));
      return room(width) >= Math.max(...controllers.values());
    };
    const filter = new InputFilter({ readOnly: visitor.readOnly, onInput: window.personInput, minSize: window.minSize, allowSize });
    const input = new Transform({
      transform(chunk, _encoding, done) {
        try {
          const bytes = filter.push(chunk);
          if (filter.hold) setTimeout(done, filter.hold, null, bytes);
          else done(null, bytes);
        } catch (err) {
          done(err);
        }
      },
    });
    if (!visitor.readOnly) {
      controllers.set(ws, 0);
      ws.on("close", () => {
        controllers.delete(ws);
        tellStatus();
      });
      tellStatus();
    }
    const duplex = createWebSocketStream(ws);
    const done = (err) => {
      if (err && err.code !== "ERR_STREAM_PREMATURE_CLOSE") log(`window connection: ${err.message}`);
      ws.terminate();
    };
    const x = net.connect({ path: socketPath });
    pipeline(duplex, input, x, done);
    pipeline(x, duplex, done);
  }

  // One recording for all listeners, only while there is one.
  function audio(ws) {
    listeners.add(ws);
    ws.on("close", () => {
      listeners.delete(ws);
      if (!listeners.size) stopRecording();
    });
    record();
  }

  function record() {
    if (recorder || !listeners.size) return;
    const child = window.record();
    if (!child) return;
    recorder = child;
    let rest = Buffer.alloc(0);
    child.stdout.on("data", (chunk) => {
      const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const whole = data.length - (data.length % 4);
      rest = Buffer.from(data.subarray(whole));
      const frames = data.subarray(0, whole);
      // Silence is not sent: the player has it when nothing arrives.
      if (frames.every((byte) => byte === 0)) return;
      for (const ws of listeners) if (ws.bufferedAmount < MAX_AUDIO_BACKLOG) ws.send(frames);
    });
    child.on("error", (err) => log(`cannot record the sound: ${err.message}`));
    child.on("close", () => {
      if (recorder === child) recorder = null;
    });
  }

  function stopRecording() {
    recorder?.kill("SIGKILL");
    recorder = null;
  }

  const statusText = (ws) => JSON.stringify({ ...window.status(), name, controllers: controllers.size, readOnly: ws.visitor.readOnly });
  const tellStatus = () => statusSockets.forEach((ws) => ws.readyState === ws.OPEN && ws.send(statusText(ws)));

  function status(ws, visitor) {
    ws.visitor = visitor;
    statusSockets.add(ws);
    ws.on("close", () => statusSockets.delete(ws));
    ws.on("message", (data) => {
      if (visitor.readOnly) return;
      if (String(data) === "start") window.start();
      else window.choose(String(data));
    });
    ws.send(statusText(ws));
  }

  function page(ws, visitor) {
    const browser = window.browser();
    if (browser) browser.connect(ws, visitor);
    else ws.close(1013, "the window is not open");
  }

  const sockets = { [SOCKET_PATHS.vnc]: vnc, [SOCKET_PATHS.audio]: audio, [SOCKET_PATHS.status]: status, ...(appDir && { [SOCKET_PATHS.page]: page }) };

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    const refuse = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const visitor = contract.visitor(req);
    if (!visitor) return refuse("401 Unauthorized");
    const url = requestUrl(req);
    if (!url) return refuse("400 Bad Request");
    const connect = sockets[url.pathname];
    if (!connect) return refuse("404 Not Found");
    // Somebody who only watches sends no project.
    (connect === page && !visitor.readOnly ? projects : wss).handleUpgrade(req, socket, head, (ws) => {
      ws.alive = true;
      ws.on("pong", () => (ws.alive = true));
      ws.on("error", (err) => log(`window connection: ${err.message}`));
      connect(ws, visitor);
    });
  });

  // A browser that disappeared without closing its connections must not count as somebody at the window.
  const ping = setInterval(() => {
    for (const ws of clients()) {
      if (!ws.alive) ws.terminate();
      ws.alive = false;
      ws.ping();
    }
  }, PING_MS);
  ping.unref();

  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "0.0.0.0", resolve));
  log(`window on http://0.0.0.0:${port}/`);

  return {
    viewers: () => statusSockets.size,
    statusChanged() {
      stopRecording();
      if (window.status().state === "open") record();
      tellStatus();
    },
    async close() {
      clearInterval(ping);
      stopRecording();
      for (const ws of clients()) ws.close(1001, "the window was closed");
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeIdleConnections();
      const force = setTimeout(() => {
        for (const ws of clients()) ws.terminate();
        server.closeAllConnections();
      }, 500);
      await closed;
      clearTimeout(force);
    },
  };
}
