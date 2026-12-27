// A real page for the tests that need one: Chromium (CHROME, or the one of Playwright in ~/.cache) over its own protocol.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { WebSocket } from "ws";

const CHROME = process.env.CHROME ?? fs.globSync(path.join(os.homedir(), ".cache/ms-playwright/chromium*/*/{chrome-headless-shell,headless_shell,chrome}"))[0];
const FAKE_PRINTER = fs.readFileSync(new URL("./fake-printer.js", import.meta.url), "utf8");

/** The option `skip` of the tests that need a page. */
export const NO_CHROMIUM = CHROME ? false : "no Chromium, set CHROME";

export async function waitFor(check, what, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
    await delay(50);
  }
}

/** `open(url, options)` gives a page, `stop()` ends the browser. */
export async function startChromium() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "niimbot-chrome-"));
  const chrome = spawn(CHROME, ["--headless", "--no-sandbox", "--enable-features=WebBluetooth", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const address = await new Promise((resolve) => {
    let text = "";
    chrome.stderr.on("data", (d) => {
      text += d;
      const found = text.match(/listening on (ws:\S+)/);
      if (found) resolve(found[1]);
    });
  });
  const ws = new WebSocket(address, { maxPayload: 64 * 1024 * 1024 });
  await new Promise((resolve) => ws.once("open", resolve));
  const answers = new Map();
  const listeners = new Map(); // session -> function of its events
  ws.on("message", (data) => {
    const { id, result, error, method, params, sessionId } = JSON.parse(data);
    if (id) answers.get(id)(error ? Promise.reject(new Error(error.message)) : result);
    else listeners.get(sessionId)?.(method, params);
  });
  let ids = 0;
  const send = (method, params, sessionId) =>
    new Promise((resolve) => {
      answers.set(++ids, resolve);
      ws.send(JSON.stringify({ id: ids, method, params, sessionId }));
    });

  async function open(url, { width = 1280, height = 800, mobile = false, printer = true, script = "" }) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cdp = (method, params = {}) => send(method, params, sessionId);
    const errors = [];
    listeners.set(sessionId, (method, params) => {
      if (method === "Runtime.exceptionThrown") errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      if (method === "Log.entryAdded" && params.entry.source === "security") errors.push(params.entry.text);
    });
    await cdp("Runtime.enable");
    await cdp("Log.enable");
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
    if (mobile) await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
    await cdp("Page.enable");
    await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `${printer ? FAKE_PRINTER : ""}\n${script}` });
    await cdp("Page.navigate", { url });
    const page = {
      errors,
      eval: async (expression) => {
        const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      },
      text: (selector) => page.eval(`document.querySelector(${JSON.stringify(selector)})?.textContent.trim()`),
      /** Centre of an element that is on the screen. */
      at: (selector) =>
        waitFor(
          () => page.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e || e.disabled) return null; e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`),
          `${selector} to be usable`,
        ),
      click: async (selector) => page.drag(selector, 0, 0),
      /** Presses the mouse on an element, moves it by dx, dy and lets go. */
      drag: async (selector, dx, dy) => {
        const { x, y } = await page.at(selector);
        const mouse = (type, px, py) => cdp("Input.dispatchMouseEvent", { type, x: px, y: py, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
        await mouse("mousePressed", x, y);
        if (dx || dy) for (const part of [0.5, 1]) await mouse("mouseMoved", x + dx * part, y + dy * part);
        await mouse("mouseReleased", x + dx, y + dy);
      },
      /** Replaces the text of a field as typing does. */
      type: async (selector, text) => {
        await page.click(selector);
        await page.eval(`document.querySelector(${JSON.stringify(selector)}).select()`);
        await cdp("Input.insertText", { text });
      },
      screenshot: async (file) => fs.writeFileSync(file, Buffer.from((await cdp("Page.captureScreenshot", { format: "png" })).data, "base64")),
      close: () => send("Target.closeTarget", { targetId }),
    };
    return page;
  }

  async function stop() {
    chrome.kill("SIGKILL");
    await new Promise((resolve) => chrome.once("exit", resolve));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  return { open, stop };
}
