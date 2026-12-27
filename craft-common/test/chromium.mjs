// A real page for the tests that need one: Chromium (CHROME, or the one of Playwright in ~/.cache) over its own protocol.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { WebSocket } from "../gui/node_modules/ws/wrapper.mjs";
import { EDITOR, waitFor } from "./plugin.mjs";

const CHROME = process.env.CHROME ?? fs.globSync(path.join(os.homedir(), ".cache/ms-playwright/chromium*/*/{chrome-headless-shell,chrome}"))[0];

/** The option `skip` of the tests that need a page. */
export const NO_CHROMIUM = CHROME ? false : "no Chromium, set CHROME";

/** `open(url)` gives a page of the window, `stop()` ends the browser. */
export async function startChromium() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fakewindow-"));
  const chrome = spawn(CHROME, ["--headless", "--no-sandbox", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", `--user-data-dir=${path.join(dir, "chrome")}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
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
  ws.on("message", (data) => {
    const { id, result, error } = JSON.parse(data);
    if (id) answers.get(id)(error ? Promise.reject(new Error(error.message)) : result);
  });
  let ids = 0;
  const send = (method, params, sessionId) =>
    new Promise((resolve) => {
      answers.set(++ids, resolve);
      ws.send(JSON.stringify({ id: ids, method, params, sessionId }));
    });

  async function open(url) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank", width: 1000, height: 700 });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cdp = (method, params = {}) => send(method, params, sessionId);
    await cdp("Network.enable");
    await cdp("Network.setExtraHTTPHeaders", { headers: EDITOR });
    await cdp("Page.enable");
    await cdp("Page.navigate", { url });
    const page = {
      eval: async (expression) => {
        const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      },
      click: async (x, y) => {
        for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      },
      key: (type, extra = {}) => cdp("Input.dispatchKeyEvent", { type, key: "a", code: "KeyA", text: type === "keyDown" ? "a" : undefined, windowsVirtualKeyCode: 65, ...extra }),
      close: () => send("Target.closeTarget", { targetId }),
      see: () => page.eval(`({ bar: document.getElementById("state").textContent, notice: document.getElementById("notice").hidden ? null : document.getElementById("notice-text").textContent, again: !document.getElementById("start").hidden, cloud: !document.getElementById("use-cloud").hidden })`),
    };
    await waitFor(() => page.eval(`Boolean(document.getElementById("state"))`), "the page");
    return page;
  }

  async function stop() {
    chrome.kill("SIGKILL");
    await new Promise((resolve) => chrome.once("exit", resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { open, stop };
}
