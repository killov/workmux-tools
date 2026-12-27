// The plugin as a process for the tests: its MCP tools, the calls of WorkMux, the window's API and a page made of a WebSocket.

import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import jsQR from "jsqr";
import { WebSocket } from "ws";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const TOKEN = "window-token";
export const EDITOR = { "x-workmux-ui-token": TOKEN, "x-workmux-ui-role": "control" };
export const VIEWER = { "x-workmux-ui-token": TOKEN, "x-workmux-ui-role": "view" };
/** What the page says about a connected B21 Pro. */
export const B21_PRO = { model: "B21_PRO", task: "D110M_V4", connection: "bluetooth", firmware: "3.13", dpi: 300, head_px: 576, direction: "top", density: { min: 1, max: 5, default: 3 }, papers: ["gaps", "black_mark", "continuous", "transparent"] };

export async function waitFor(check, what, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

export async function startPlugin(env = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "niimbot-test-"));
  const [port, uiPort] = [await freePort(), await freePort()];
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, PORT: String(port), UI_PORT: String(uiPort), HOST: "127.0.0.1", WORK_DIR: work, WORKMUX_UI_TOKEN: TOKEN, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let logs = "";
  child.stderr.on("data", (c) => (logs += c));
  await waitFor(() => fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false), "the server");
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  const sockets = [];

  const plugin = {
    work,
    child,
    mcpUrl: `http://127.0.0.1:${port}/mcp`,
    windowUrl: `http://127.0.0.1:${uiPort}/`,
    logs: () => logs,
    raw: (name, args = {}) => client.callTool({ name, arguments: args }),
    /** A tool that has to work: its JSON. */
    async call(name, args) {
      const result = await plugin.raw(name, args);
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    /** A tool that has to fail: its text. */
    async refusal(name, args) {
      const result = await plugin.raw(name, args);
      if (!result.isError) throw new Error(`${name} did not fail: ${result.content[0].text}`);
      return result.content[0].text;
    },
    workmux: (route = "", { method = route ? "POST" : "GET", headers = EDITOR } = {}) => fetch(`http://127.0.0.1:${port}/workmux/ui${route}`, { method, headers }),
    get: (route, headers = EDITOR) => fetch(new URL(route, plugin.windowUrl), { headers }),
    post: (route, body, headers = EDITOR) => fetch(new URL(route, plugin.windowUrl), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }),
    /** A page of the window; `messages` is what it got. */
    async page({ id = "page-1", printer = B21_PRO, headers = EDITOR } = {}) {
      const ws = new WebSocket(new URL("ws", plugin.windowUrl.replace("http", "ws")), { headers });
      sockets.push(ws);
      const messages = [];
      ws.on("message", (data) => messages.push(JSON.parse(data)));
      await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
      const page = {
        ws,
        messages,
        send: (message) => ws.send(JSON.stringify(message)),
        got: (type) => waitFor(() => messages.find((m) => m.type === type), `the message ${type}`),
        count: (type) => messages.filter((m) => m.type === type).length,
        /** Takes the next job up to its label. */
        async take() {
          const { job } = await page.got("offer");
          page.send({ type: "accept", job });
          return page.got("start");
        },
      };
      await page.got("welcome");
      page.send({ type: "state", page: id, printer, unsaved: null });
      return page;
    },
    async stop() {
      for (const ws of sockets) ws.terminate();
      await client.close();
      child.kill("SIGTERM");
      if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once("exit", resolve));
      fs.rmSync(work, { recursive: true, force: true });
    },
  };
  return plugin;
}

/** `{ data, width, height }` of a PNG. */
export async function pixels(png) {
  const image = await loadImage(png);
  const ctx = createCanvas(image.width, image.height).getContext("2d");
  ctx.drawImage(image, 0, 0);
  return ctx.getImageData(0, 0, image.width, image.height);
}

export const readQr = ({ data, width, height }) => jsQR(new Uint8ClampedArray(data), width, height)?.data;
export const blackCount = ({ data }) => data.reduce((n, value, i) => n + (i % 4 === 0 && value === 0 ? 1 : 0), 0);

/** A picture with a black left half. */
export function logo(width = 40, height = 40) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, width / 2, height);
  return canvas.toBuffer("image/png");
}
