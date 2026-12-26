// GENERATED from craft-common/gui/web.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The window's web app on ui.port: the page, and three WebSockets behind it. `vnc` carries the picture and the input,
// `audio` the sound (s16le, 48 kHz, stereo), `status` the state of the window as JSON. Every request and every upgrade
// needs the platform's token (contract.mjs); what a person may do is decided here, not in the page.

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { Transform, pipeline } from "node:stream";
import { fileURLToPath } from "node:url";

import { WebSocketServer, createWebSocketStream } from "ws";

import { SOCKET_PATHS } from "./contract.mjs";
import { InputFilter } from "./rfb.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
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

// Null when the request line holds no valid URL (`GET //`).
function requestPath(req) {
  try {
    return new URL(req.url, "http://localhost").pathname;
  } catch {
    return null;
  }
}

export async function startWeb({ port, contract, name, log, window }) {
  const files = pageFiles();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 });
  const statusSockets = new Set();
  const listeners = new Set();
  let recorder = null;

  const server = http.createServer((req, res) => {
    const refuse = (code, text) => res.writeHead(code, { "content-type": "text/plain" }).end(text);
    if (!contract.visitor(req)) return refuse(401, "unauthorized");
    if (req.method !== "GET") return refuse(405, "use GET");
    const pathname = requestPath(req);
    if (pathname === null) return refuse(400, "bad request");
    const file = files.get(pathname);
    if (!file) return refuse(404, "not found");
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file)],
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'",
    });
    fs.createReadStream(file).pipe(res);
  });

  function vnc(ws, visitor) {
    const socketPath = window.vncSocket();
    if (!socketPath) return ws.close(1013, "the window is not open");
    const filter = new InputFilter({ readOnly: visitor.readOnly, onInput: window.personInput });
    const input = new Transform({
      transform(chunk, _encoding, done) {
        try {
          done(null, filter.push(chunk));
        } catch (err) {
          done(err);
        }
      },
    });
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

  const statusText = (ws) => JSON.stringify({ ...window.status(), name, readOnly: ws.visitor.readOnly });

  function status(ws, visitor) {
    ws.visitor = visitor;
    statusSockets.add(ws);
    ws.on("close", () => statusSockets.delete(ws));
    ws.on("message", (data) => {
      if (String(data) === "start" && !visitor.readOnly) window.start();
    });
    ws.send(statusText(ws));
  }

  const sockets = { [SOCKET_PATHS.vnc]: vnc, [SOCKET_PATHS.audio]: audio, [SOCKET_PATHS.status]: status };

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    const refuse = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const visitor = contract.visitor(req);
    if (!visitor) return refuse("401 Unauthorized");
    const pathname = requestPath(req);
    if (pathname === null) return refuse("400 Bad Request");
    const connect = sockets[pathname];
    if (!connect) return refuse("404 Not Found");
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.alive = true;
      ws.on("pong", () => (ws.alive = true));
      ws.on("error", (err) => log(`window connection: ${err.message}`));
      connect(ws, visitor);
    });
  });

  // A browser that disappeared without closing its connections must not count as somebody at the window.
  const ping = setInterval(() => {
    for (const ws of wss.clients) {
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
      for (const ws of statusSockets) ws.send(statusText(ws));
    },
    async close() {
      clearInterval(ping);
      stopRecording();
      for (const ws of wss.clients) ws.close(1001, "the window was closed");
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeIdleConnections();
      const force = setTimeout(() => {
        for (const ws of wss.clients) ws.terminate();
        server.closeAllConnections();
      }, 500);
      await closed;
      clearTimeout(force);
    },
  };
}
