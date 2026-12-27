// The plugin as a process with its own /work, the way WorkMux and a bot see it.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createCanvas } from "@napi-rs/canvas";
import { WebSocket } from "ws";

import { waitFor } from "./chromium.mjs";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
export const TOKEN = "test-token";
export const CONTROL = { "x-workmux-ui-token": TOKEN, "x-workmux-ui-role": "control" };
export const VIEW = { "x-workmux-ui-token": TOKEN, "x-workmux-ui-role": "view" };

export const QR_TEXT = "https://example.com/a1";
export const ITEMS = [
  { id: "title", type: "text", text: "Příliš žluťoučký kůň", x: 2, y: 2, width: 28, height: 12 },
  { id: "code", type: "qr", text: QR_TEXT, x: 32, y: 2, width: 16, height: 16 },
  { id: "logo", type: "image", path: "logo.png", x: 2, y: 16, width: 12, height: 12 },
];

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

export function logo() {
  const canvas = createCanvas(64, 64);
  const ctx = canvas.getContext("2d");
  ctx.fillRect(8, 8, 48, 48);
  return canvas.toBuffer("image/png");
}

export async function startPlugin(env = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "niimbot-test-"));
  fs.writeFileSync(path.join(work, "logo.png"), logo());
  const [port, uiPort] = [await freePort(), await freePort()];
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), UI_PORT: String(uiPort), WORK_DIR: work, WORKMUX_UI_TOKEN: TOKEN, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let logs = "";
  child.stderr.on("data", (c) => (logs += c));
  const base = `http://127.0.0.1:${port}`;
  await waitFor(() => fetch(`${base}/healthz`).then((r) => r.ok, () => false), "the plugin to start");

  async function connect() {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const { text } = result.content[0];
      return { text, isError: Boolean(result.isError), meta: result._meta, json: result.isError ? null : JSON.parse(text) };
    };
    return { call, tools: async () => (await client.listTools()).tools, close: () => client.close() };
  }
  const bot = await connect();
  const pages = [];

  return {
    base,
    ui: `http://127.0.0.1:${uiPort}/`,
    work,
    child,
    logs: () => logs,
    ...bot,
    connect,
    workmux: (method, name = "", headers = CONTROL) => fetch(`${base}/workmux/ui${name}`, { method, headers }),
    /** A page without a browser: speaks the protocol of web/app.js over the WebSocket. */
    async page({ headers = CONTROL, id = randomUUID() } = {}) {
      const ws = new WebSocket(`ws://127.0.0.1:${uiPort}/page`, { headers });
      const messages = [];
      ws.on("message", (data) => messages.push(JSON.parse(data)));
      await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
      const page = {
        ws,
        id,
        messages,
        send: (message) => ws.send(JSON.stringify(message)),
        /** The first message of this type that was not taken yet. */
        async take(type, ms = 5_000) {
          const index = await waitFor(() => messages.findIndex((m) => m.type === type) + 1, `a ${type} message`, ms);
          return messages.splice(index - 1, 1)[0];
        },
        async ask(message) {
          page.send({ ...message, id: 1 });
          return page.take("reply");
        },
      };
      page.send({ type: "hello", page: id, path: null });
      page.welcome = await page.take("welcome");
      pages.push(page);
      return page;
    },
    async stop() {
      for (const { ws } of pages) ws.terminate();
      await bot.close();
      const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
      child.kill("SIGTERM");
      const code = await exited;
      fs.rmSync(work, { recursive: true, force: true });
      return code;
    },
  };
}

/** What web/printer.js says about a connected B21 Pro. */
export const B21_PRO = {
  transport: "bluetooth",
  name: "B21_Pro-FAKE",
  model: "B21_PRO",
  model_id: 785,
  task: "D110M_V4",
  printhead_px: 591,
  battery_percent: 100,
  lid_closed: true,
  paper_inserted: true,
  paper_mm: null,
  firmware: "3.06",
  hardware: "3.01",
};
