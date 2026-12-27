// A real page for the tests of the window: Chromium (CHROME, or the one of Playwright in ~/.cache) over its own protocol.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { WebSocket } from "ws";

import { EDITOR, waitFor } from "./plugin.mjs";

const CHROME = process.env.CHROME ?? fs.globSync(path.join(os.homedir(), ".cache/ms-playwright/chromium*/*/{chrome-headless-shell,chrome}"))[0];

/** The option `skip` of the tests that need a page. */
export const NO_CHROMIUM = CHROME ? false : "no Chromium, set CHROME";

/** `open(url, options)` gives a page of the window, `stop()` ends the browser. */
export async function startChromium() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "niimbot-chrome-"));
  const chrome = spawn(CHROME, ["--headless", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const address = await new Promise((resolve) => {
    let text = "";
    chrome.stderr.on("data", (d) => {
      text += d;
      const found = text.match(/listening on (ws:\S+)/);
      if (found) resolve(found[1]);
    });
  });
  const ws = new WebSocket(address);
  await new Promise((resolve) => ws.once("open", resolve));
  const answers = new Map();
  const errors = new Map(); // session -> what its page complained about
  ws.on("message", (data) => {
    const { id, result, error, method, params, sessionId } = JSON.parse(data);
    if (id) answers.get(id)(error ? Promise.reject(new Error(error.message)) : result);
    if (method === "Runtime.exceptionThrown") errors.get(sessionId)?.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === "Log.entryAdded" && params.entry.source === "security") errors.get(sessionId)?.push(params.entry.text);
    if (method === "Page.javascriptDialogOpening") send("Page.handleJavaScriptDialog", { accept: true }, sessionId);
  });
  let ids = 0;
  const send = (method, params, sessionId) =>
    new Promise((resolve) => {
      answers.set(++ids, resolve);
      ws.send(JSON.stringify({ id: ids, method, params, sessionId }));
    });

  /** `script` runs before those of the page, `mobile` makes it a phone. */
  async function open(url, { headers = EDITOR, script = "", mobile = false } = {}) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cdp = (method, params = {}) => send(method, params, sessionId);
    errors.set(sessionId, []);
    await Promise.all(["Network.enable", "Page.enable", "Runtime.enable", "Log.enable"].map((method) => cdp(method)));
    await cdp("Emulation.setDeviceMetricsOverride", mobile ? { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } : { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    if (mobile) await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
    await cdp("Network.setExtraHTTPHeaders", { headers });
    await cdp("Page.addScriptToEvaluateOnNewDocument", { source: script });
    await cdp("Page.navigate", { url });
    const page = {
      errors: () => errors.get(sessionId),
      async eval(expression) {
        const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      },
      text: (id) => page.eval(`document.getElementById(${JSON.stringify(id)}).textContent`),
      visible: (id) => page.eval(`Boolean(document.getElementById(${JSON.stringify(id)}).checkVisibility())`),
      /** Presses the button `id` like a person: it must be there and enabled. */
      async press(id) {
        await waitFor(() => page.eval(`(() => { const b = document.getElementById(${JSON.stringify(id)}); return b.checkVisibility() && !b.disabled; })()`), `the button ${id}`);
        await page.eval(`document.getElementById(${JSON.stringify(id)}).click()`);
      },
      fill: (selector, value) => page.eval(`(() => { const i = document.querySelector(${JSON.stringify(selector)}); i.value = ${JSON.stringify(value)}; for (const type of ["input", "change"]) i.dispatchEvent(new Event(type, { bubbles: true })); })()`),
      /** Drags from the middle of the element `selector` by pixels, with the mouse or a finger. */
      async drag(selector, dx, dy) {
        const [x, y] = await page.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
        const at = (part) => ({ x: x + dx * part, y: y + dy * part });
        for (const [mouse, touch, part] of [["mousePressed", "touchStart", 0], ["mouseMoved", "touchMove", 0.5], ["mouseMoved", "touchMove", 1], ["mouseReleased", "touchEnd", 1]]) {
          if (mobile) await cdp("Input.dispatchTouchEvent", { type: touch, touchPoints: touch === "touchEnd" ? [] : [at(part)] });
          else await cdp("Input.dispatchMouseEvent", { type: mouse, ...at(part), button: "left", buttons: 1, clickCount: 1 });
        }
      },
      screenshot: async (file) => fs.writeFileSync(file, Buffer.from((await cdp("Page.captureScreenshot", { captureBeyondViewport: true, ...(mobile && { clip: { x: 0, y: 0, width: 390, height: await page.eval("document.documentElement.scrollHeight"), scale: 1 } }) })).data, "base64")),
      reload: () => cdp("Page.reload"),
      close: () => send("Target.closeTarget", { targetId }),
    };
    await waitFor(() => page.eval(`document.getElementById("labels")?.options.length > 0`), "the page to hear from the server");
    return page;
  }

  async function stop() {
    chrome.kill("SIGKILL");
    await new Promise((resolve) => chrome.once("exit", resolve));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); // its helpers end a moment later
  }
  return { open, stop };
}
