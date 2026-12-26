// Tests of the cloud version of the window with real programs, each skipped where its programs are missing:
//   - Xvnc, openbox, zenity, xev and xdotool: a file dialog and several connections (the application stays the fake one);
//   - Chromium (CHROME, or the headless shell of Playwright in ~/.cache): the page web/cloud.js against a display that
//     answers exactly what the test wants.
//
//   npm ci --prefix craft-common && npm ci --prefix craft-common/gui && node --test craft-common/test/desktop.test.mjs

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { loadContract } from "../gui/contract.mjs";
import { WebSocket } from "../gui/node_modules/ws/wrapper.mjs";
import { InputFilter, SIZE_ENCODINGS } from "../gui/rfb.mjs";
import { startWeb } from "../gui/web.mjs";
import { CHECK_MS, retryDelay, watchPicture } from "../gui/web/first-frame.js";
import { EDITOR, HANDSHAKE, UI_TOKEN, delay, socket, waitFor, withPlugin } from "./plugin.mjs";

const missing = ["Xvnc", "openbox", "zenity", "xev", "xdotool", "xprop", "xwininfo"].filter((name) => spawnSync("which", [name]).status !== 0);
const skipReal = missing.length ? `not installed: ${missing.join(", ")}` : false;

const real = {
  prepare({ dir }) {
    for (const name of ["Xvnc", "openbox", "zenity"]) {
      fs.rmSync(path.join(dir, "bin", name));
      fs.symlinkSync(spawnSync("which", [name], { encoding: "utf8" }).stdout.trim(), path.join(dir, "bin", name));
    }
  },
};

describe("a real display", { skip: skipReal }, () => {
  const display = (plugin) => fs.readFileSync(`/proc/${plugin.appPid()}/environ`, "utf8").match(/(?:^|\0)DISPLAY=(:\d+)/)[1];

  /** Runs a program on the plugin's display; `find` waits for a window, `stack` lists them from the lowest to the highest. */
  const desktop = (plugin) => {
    const env = { ...process.env, DISPLAY: display(plugin) };
    const x = (command, ...args) => spawnSync(command, args, { env, encoding: "utf8" }).stdout.trim();
    const find = (...what) => waitFor(() => x("xdotool", "search", "--onlyvisible", ...what).split("\n")[0], what.join(" "));
    const stack = () => (x("xprop", "-root", "_NET_CLIENT_LIST_STACKING").match(/0x[0-9a-f]+/g) ?? []).map(Number);
    return { x, find, stack };
  };

  test("a file dialog stays above the application and can be cancelled after a click beside it", withPlugin(real, async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    const { x, find, stack } = desktop(plugin);
    await plugin.person("main window");
    const main = await find("--name", "Event Tester");
    // The window manager maximizes it, as it does with the application.
    await waitFor(() => /WIDTH=1600\n/.test(x("xdotool", "getwindowgeometry", "--shell", main)), "the main window to fill the display");
    const file = path.join(plugin.work, "taken.fake");
    fs.writeFileSync(file, "x");
    await plugin.person("file dialog", { args: ["--file-selection", "--save", "--confirm-overwrite", `--filename=${file}`] });
    const dialog = await find("--class", "zenity");

    await waitFor(() => stack().includes(Number(dialog)) && x("xprop", "-id", dialog, "_NET_WM_STATE").includes("ABOVE"), "the dialog");
    x("xdotool", "mousemove", "20", "880", "click", "1");
    await waitFor(() => x("xdotool", "getactivewindow") === main, "the click to reach the application");
    assert.equal(stack().at(-1), Number(dialog));
    assert.match((await s.call("add", { item: "b" })).text, /a file dialog/);

    // The question whether to replace the file is a dialog of the dialog.
    x("xdotool", "windowactivate", "--sync", dialog, "key", "Return");
    const question = await waitFor(() => stack().find((id) => ![Number(main), Number(dialog)].includes(id)), "the question");
    x("xdotool", "mousemove", "20", "880", "click", "1");
    await waitFor(() => x("xdotool", "getactivewindow") === main, "the click to reach the application again");
    assert.deepEqual(stack().slice(-2), [Number(dialog), question]);
    x("xdotool", "windowactivate", "--sync", String(question), "key", "Escape");
    await waitFor(() => !stack().includes(question), "the question to close");

    x("xdotool", "windowactivate", "--sync", dialog, "key", "Escape");
    await waitFor(() => !stack().includes(Number(dialog)), "the dialog to close");
    await waitFor(async () => !(await s.call("add", { item: "b" })).error, "the agent to go on");
    assert.equal(fs.readFileSync(file, "utf8"), "x");
  }));

  test("no button of a file dialog's title bar hides it", withPlugin(real, async (plugin) => {
    const s = await plugin.session();
    await s.call("add", { item: "a" });
    await plugin.open();
    const { x, find, stack } = desktop(plugin);
    await plugin.person("file dialog", { args: ["--file-selection", "--save"] });
    const dialog = await find("--class", "zenity");
    await waitFor(() => stack().includes(Number(dialog)) && x("xprop", "-id", dialog, "_NET_FRAME_EXTENTS").includes("="), "the dialog");

    // From the title to the right edge, where the last button closes it; one on the way maximizes it.
    const open = () => stack().includes(Number(dialog));
    for (let right = 80; right > 0 && open(); right -= 6) {
      for (const button of ["3", "1"]) {
        const [left, top, width] = x("xwininfo", "-id", dialog).match(/(?<=Absolute upper-left [XY]: +|Width: )\d+/g).map(Number);
        x("xdotool", "mousemove", String(left + width - right), String(top - 10), "click", button);
        await delay(200);
        if (!open()) break;
        assert.doesNotMatch(x("xprop", "-id", dialog, "_NET_WM_STATE"), /HIDDEN/, `button ${button} ${right} px from the edge`);
      }
    }
    assert.equal(open(), false);
    await waitFor(async () => !(await s.call("add", { item: "b" })).error, "the agent to go on");
  }));

  // SetDesktopSize with one screen.
  const resize = (width, height) => {
    const message = Buffer.alloc(24);
    message[0] = 251;
    message[6] = 1;
    for (const [value, ...offsets] of [[width, 2, 16], [height, 4, 18]]) for (const offset of offsets) message.writeUInt16BE(value, offset);
    return message;
  };
  const ending = (ws) => new Promise((resolve) => ws.once("close", () => resolve("closed")));

  test("somebody's new size does not close a connection that is just starting", withPlugin(real, async (plugin) => {
    await plugin.open();
    const env = { ...process.env, DISPLAY: display(plugin) };
    const first = await socket(plugin, "vnc");
    first.send(Buffer.concat([HANDSHAKE, SIZE_ENCODINGS]));
    await delay(300);
    for (let i = 0; i < 5; i++) {
      // The browser answers a round trip later; until then its connection has sent the handshake only.
      const second = await socket(plugin, "vnc");
      for (const part of [HANDSHAKE.subarray(0, 12), HANDSHAKE.subarray(12, 13), HANDSHAKE.subarray(13)]) {
        second.send(part);
        await delay(30);
      }
      const width = 1200 + 10 * i;
      first.send(resize(width, 800));
      await waitFor(() => spawnSync("xdotool", ["getdisplaygeometry"], { env, encoding: "utf8" }).stdout.startsWith(`${width} `), "the new size");
      assert.equal(await Promise.race([ending(second), delay(200)]), undefined);
      second.terminate();
    }
    first.terminate();
    assert.doesNotMatch(plugin.log(), /does not support desktop size/);
  }));

  test("connections broken off do not keep the next one out", withPlugin(real, async (plugin) => {
    await plugin.open();
    for (let i = 0; i < 15; i++) {
      const ws = await socket(plugin, "vnc");
      await ws.first;
      ws.terminate();
    }
    const ws = await socket(plugin, "vnc");
    const received = [];
    ws.on("message", (data) => received.push(data));
    ws.send(HANDSHAKE);
    await waitFor(() => Buffer.concat(received).length > 24, "the display to answer");
    ws.terminate();
    assert.doesNotMatch(plugin.log(), /blacklist/i);
  }));
});

describe("the first picture", () => {
  const [columns, rows] = [8, 4];
  const picture = (paint, { size = "800x600", wants = size } = {}) => {
    const pixels = new Uint8ClampedArray(columns * rows * 4);
    for (let i = 0; i < columns * rows; i++) pixels.set(paint(i % columns, Math.floor(i / columns)), 4 * i);
    return { columns, rows, pixels, size, wants };
  };
  const app = (x, y) => [20 + x, 20 + y, 30, 255];
  // When a picture that does not change counts, in ms; null = not within 5 s.
  const shownAfter = (sample, watch = watchPicture()) => {
    for (let now = 0; now < 5_000; now += CHECK_MS) if (watch(sample, now)) return now;
    return null;
  };

  test("counts at once in the size the page wants, in another one after a while", () => {
    assert.equal(shownAfter(picture(app)), 0);
    assert.equal(shownAfter(picture(app, { wants: "1024x768" })), 1_000);
  });

  test("never counts before every pixel arrived", () => {
    assert.equal(shownAfter(picture(() => [0, 0, 0, 0])), null);
    assert.equal(shownAfter(picture((x, y) => (x > 5 ? [0, 0, 0, 0] : app(x, y)))), null);
  });

  test("waits for the application to draw, but not for ever", () => {
    for (const paint of [() => [0, 0, 0, 255], () => [40, 40, 40, 255], (x, y) => (x > 5 ? [0, 0, 0, 255] : app(x, y)), (x, y) => (y > 2 ? [0, 0, 0, 255] : app(x, y))]) {
      assert.equal(shownAfter(picture(paint)), 2_000);
    }
  });

  test("a size that changes starts again", () => {
    const watch = watchPicture();
    for (let now = 0; now < 3_000; now += CHECK_MS) assert.equal(watch(picture(app, { size: now % 1_000 < 500 ? "1x1" : "2x2", wants: "3x3" }), now), false);
  });

  test("attempts get rarer and end", () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6].map(retryDelay), [1_000, 2_000, 4_000, 8_000, null, null]);
  });
});

const CHROME = process.env.CHROME ?? fs.globSync(path.join(os.homedir(), ".cache/ms-playwright/chromium*/*/{chrome-headless-shell,chrome}"))[0];

describe("the page in Chromium", { skip: CHROME ? false : "no Chromium, set CHROME" }, () => {
  let dir;
  let chrome;
  let send;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fakewindow-"));
    chrome = spawn(CHROME, ["--headless", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${path.join(dir, "chrome")}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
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
    send = (method, params, sessionId) =>
      new Promise((resolve) => {
        answers.set(++ids, resolve);
        ws.send(JSON.stringify({ id: ids, method, params, sessionId }));
      });
  });
  after(async () => {
    chrome.kill("SIGKILL");
    await new Promise((resolve) => chrome.once("exit", resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // A display that gets as far as the test lets it. The input it received is what a filter for viewers would drop.
  async function startDisplay(size = [800, 600]) {
    const vncSocket = path.join(dir, `vnc-${Math.random()}`);
    const d = { connections: [], refuse: false };
    const server = net.createServer((client) => {
      const connection = { client, input: 0, ready: false };
      d.connections.push(connection);
      client.on("error", () => {});
      if (d.refuse) return client.destroy();
      const viewer = new InputFilter({ readOnly: true, onInput() {} });
      let received = Buffer.alloc(0);
      let passed = 0;
      let step = 0;
      const init = Buffer.alloc(24 + 4);
      init.writeUInt16BE(size[0], 0);
      init.writeUInt16BE(size[1], 2);
      init.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16], 4);
      init.writeUInt32BE(4, 20);
      init.write("fake", 24);
      const answers = [[12, Buffer.from([1, 1])], [13, Buffer.alloc(4)], [14, init]];
      client.write("RFB 003.008\n");
      client.on("data", (data) => {
        received = Buffer.concat([received, data]);
        passed += viewer.push(data).length;
        while (step < answers.length && received.length >= answers[step][0]) client.write(answers[step++][1]);
        connection.ready = step === answers.length && received.length > 14 + SIZE_ENCODINGS.length;
        connection.input = received.length + SIZE_ENCODINGS.length - passed;
      });
    });
    await new Promise((resolve) => server.listen(vncSocket, resolve));
    /** Sends the whole picture, `paint(x, y)` gives its colours. */
    d.draw = ({ client }, paint) => {
      const [width, height] = size;
      const head = Buffer.alloc(16);
      head.writeUInt16BE(1, 2);
      head.writeUInt16BE(width, 8);
      head.writeUInt16BE(height, 10);
      const pixels = Buffer.alloc(width * height * 4, 255);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels.set(paint(x, y), 4 * (y * width + x));
      client.write(Buffer.concat([head, pixels]));
    };
    const window = { status: () => ({ state: "open", message: "", version: "cloud", versions: ["browser", "cloud"] }), vncSocket: () => vncSocket, personInput() {}, start() {}, choose() {}, browser: () => null, record: () => null };
    const port = await new Promise((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address();
        probe.close(() => resolve(free));
      });
    });
    const web = await startWeb({ port, contract: loadContract({ WORKMUX_UI_TOKEN: UI_TOKEN }), name: "FakeCraft", log() {}, window });
    d.url = `http://127.0.0.1:${port}/`;
    d.stop = async () => {
      for (const { client } of d.connections) client.destroy();
      server.close();
      await web.close();
    };
    return d;
  }

  async function openPage(url) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank", width: 1000, height: 700 });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cdp = (method, params = {}) => send(method, params, sessionId);
    await cdp("Network.enable");
    await cdp("Network.setExtraHTTPHeaders", { headers: EDITOR });
    await cdp("Page.enable");
    await cdp("Page.navigate", { url });
    const page = {
      eval: async (expression) => (await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value,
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

  const withPage = (run) => async () => {
    const display = await startDisplay();
    const page = await openPage(display.url);
    try {
      await run(display, page);
    } finally {
      await page.close();
      await display.stop();
    }
  };
  const app = (x, y) => [40 + (x % 100), 40 + (y % 100), 90, 255];
  const paste = `{ const text = document.getElementById("clip-text"); text.value = "early"; text.dispatchEvent(new Event("input")); }`;

  test("is connected with the first picture and sends nothing of the person before it", withPage(async (display, page) => {
    const connection = await waitFor(() => display.connections.find((c) => c.ready), "the handshake");
    const early = async () => {
      await page.eval(`document.querySelector("#screen canvas").focus()`);
      await page.click(400, 400);
      await page.key("keyDown");
      await page.key("keyUp");
      await page.eval(paste);
      await page.eval(`document.getElementById("clipboard").click(); document.getElementById("clipboard").click()`);
      await page.key("keyDown", { key: "v", code: "KeyV", text: undefined, modifiers: 2 });
      await delay(600);
      const { bar, notice } = await page.see();
      assert.deepEqual([bar, notice, connection.input], ["FakeCraft · Connecting…", "Connecting…", 0]);
    };
    await early();
    display.draw(connection, () => [0, 0, 0, 255]); // the display before the application drew
    await early();
    await page.key("keyDown");
    display.draw(connection, app);
    await waitFor(async () => (await page.see()).notice === null, "the picture");
    assert.equal((await page.see()).bar, "FakeCraft");
    await page.key("keyDown", { autoRepeat: true });
    await delay(200);
    assert.equal(connection.input, 0, "neither what waited nor a key held since before");

    await page.key("keyUp");
    await page.key("keyDown");
    await waitFor(() => connection.input > 0, "the key");
    const sofar = connection.input;
    await page.click(400, 400);
    await waitFor(() => connection.input > sofar, "the click");
    assert.equal(display.connections.length, 1);
  }));

  test("starts again after the picture was lost, without input meanwhile", withPage(async (display, page) => {
    const first = await waitFor(() => display.connections.find((c) => c.ready), "the handshake");
    display.draw(first, app);
    await waitFor(async () => (await page.see()).notice === null, "the picture");
    first.client.destroy();
    const second = await waitFor(() => display.connections[1]?.ready && display.connections[1], "the next connection");
    assert.equal((await page.see()).notice, "Connecting…");
    await page.click(400, 400);
    await page.eval(paste);
    await delay(300);
    assert.equal(second.input, 0);
    display.draw(second, app);
    await waitFor(async () => (await page.see()).notice === null, "the picture again");
    assert.equal(display.connections.length, 2);
  }));

  test("stops trying after five attempts and offers another start", withPage(async (display, page) => {
    display.refuse = true;
    for (const { client } of display.connections) client.destroy();
    const seen = await waitFor(async () => {
      const now = await page.see();
      return now.again && now;
    }, "the end of the attempts", 25_000);
    assert.match(seen.notice, /picture of the application does not arrive/);
    assert.equal(seen.cloud, false, "this is the Cloud version");
    const attempts = display.connections.length;
    assert.ok(attempts >= 5 && attempts <= 6, `${attempts} attempts`);
    await delay(1_500);
    assert.equal(display.connections.length, attempts);
    display.refuse = false;
    await page.eval(`document.getElementById("start").click()`);
    const connection = await waitFor(() => display.connections.find((c) => c.ready), "the new connection");
    display.draw(connection, app);
    await waitFor(async () => (await page.see()).notice === null, "the picture");
  }));
});
