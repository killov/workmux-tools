// The page in a real browser, with the simulated B21 Pro of fake-printer.js behind Web Bluetooth and Web Serial: the
// editor, connecting, and prints through the real client of niimbluelib. SCREENSHOTS=<folder> keeps pictures of it.
import assert from "node:assert/strict";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { NO_CHROMIUM, startChromium, waitFor } from "./chromium.mjs";
import { ITEMS, TOKEN, startPlugin } from "./plugin.mjs";
import { startProxy } from "./proxy.mjs";

const { SCREENSHOTS } = process.env;
const ENV = { STALL_SECONDS: "3" };

describe("the page in a browser", { skip: NO_CHROMIUM }, () => {
  let plugin;
  let proxy;
  let browser;
  let page;
  let file;
  let names = 0;

  before(async () => {
    [plugin, browser] = await Promise.all([startPlugin(ENV), startChromium()]);
    proxy = await startProxy(plugin.ui, TOKEN);
  });
  after(async () => {
    await browser?.stop();
    proxy?.close();
    await plugin?.stop();
  });
  beforeEach(async () => {
    await plugin.workmux("POST", "/open");
    file = (await plugin.call("label_create", { path: `label${++names}`, items: ITEMS })).json.path;
  });
  afterEach(async () => {
    await page?.close();
    page = null;
    await plugin.workmux("POST", "/close");
  });

  const open = async ({ role = "control", ...options } = {}) => {
    page = await browser.open(`${proxy.url}${role}/`, options);
    await waitFor(() => page.eval(`document.getElementById("labels")?.value === ${JSON.stringify(file)}`), "the label in the page");
    await waitFor(() => page.eval(`document.querySelectorAll(".box").length === 3 && !document.querySelector(".box.bad")`), "the drawn label");
  };
  const shot = (name) => SCREENSHOTS && page.screenshot(path.join(SCREENSHOTS, `${name}.png`));
  const label = async () => (await plugin.call("label_get", { path: file })).json;
  const item = async (id) => (await label()).items.find((entry) => entry.id === id);
  const starts = () => page.eval(`fakePrinter.starts.map(({ dots, ...start }) => ({ ...start, dots: dots.length }))`);
  const notice = () => page.text("#notice:not([hidden]) #notice-text");
  async function connect(kind = "bluetooth") {
    await page.click(`#${kind}`);
    await waitFor(async () => /B21_PRO/.test(await page.text("#printer")), "the printer");
    await waitFor(async () => (await plugin.call("printer_status")).json.printer, "the printer in the plugin");
  }

  test("the page draws the very dots that are printed and breaks no policy", async () => {
    await open();
    const [same, dots] = await page.eval(`(async () => {
      const image = await createImageBitmap(await (await fetch("preview.png?path=" + encodeURIComponent(${JSON.stringify(file)}))).blob());
      const read = (source) => { const c = new OffscreenCanvas(image.width, image.height).getContext("2d"); c.drawImage(source, 0, 0); return c.getImageData(0, 0, image.width, image.height).data; };
      const [a, b] = [read(image), read(document.getElementById("canvas"))];
      let same = 0;
      for (let i = 0; i < a.length; i += 4) same += a[i] === b[i];
      return [same, a.length / 4];
    })()`);
    // Edges of letters may differ by a dot between the two Skia versions.
    assert.ok(same / dots > 0.99, `${same} of ${dots}`);
    assert.deepEqual(page.errors, []);
    await shot("desktop-editor");
  });

  test("the person edits the bot's label by typing, dragging and the keyboard, undoes, and the bot sees it", async () => {
    await open();
    await page.click('.box[data-id="title"]');
    await page.type('#item-fields [name="text"]', "Upraveno člověkem");
    await waitFor(async () => (await item("title")).text === "Upraveno člověkem", "the text in the file");

    const { x, y } = await item("title");
    await page.drag('.box[data-id="title"]', 30, 10);
    await waitFor(async () => (await item("title")).x > x && (await item("title")).y > y, "the move in the file");
    const { width } = await item("title");
    await page.drag('.box[data-id="title"] .handle', -20, 0);
    await waitFor(async () => (await item("title")).width < width, "the size in the file");
    await shot("desktop-item-selected");

    for (let i = 0; i < 3; i++) {
      await page.click("#undo");
      await delay(150);
    }
    await waitFor(async () => (await item("title")).text === ITEMS[0].text, "the undone text");
    assert.deepEqual([(await item("title")).x, (await item("title")).width], [x, width]);
    await page.click("#redo");
    await waitFor(async () => (await item("title")).text === "Upraveno člověkem", "the text again");

    // The bot changes another item meanwhile and the page shows it.
    assert.ok(!(await plugin.call("label_update", { path: file, change: [{ id: "code", x: 30 }] })).isError);
    await page.click('.box[data-id="code"]');
    await waitFor(() => page.eval(`document.querySelector('#item-fields [name="x"]')?.value === "30"`), "the bot's change");
  });

  test("a person makes a label, adds every kind of item, saves a template and previews", async () => {
    await open();
    await page.click("#new");
    await page.type('#new-dialog [name="name"]', "human");
    await page.click('#new-dialog [value="ok"]');
    await waitFor(async () => /human/.test(await page.eval(`document.getElementById("labels").value`)), "the new label");
    file = path.join(plugin.work, "human.niimlabel.json");
    for (const kind of ["text", "qr", "barcode", "frame"]) await page.click(`[data-add="${kind}"]`);
    await page.eval(`(async () => {
      const files = new DataTransfer();
      files.items.add(new File([await (await fetch("image?path=logo.png")).blob()], "mine.png", { type: "image/png" }));
      const input = document.getElementById("file");
      input.files = files.files;
      input.dispatchEvent(new Event("change"));
    })()`);
    await waitFor(async () => (await label()).items.length === 5, "five items");
    assert.equal((await label()).items.find(({ type }) => type === "image").path, "mine.png");

    await page.click("#template");
    await page.type('#template-dialog [name="name"]', "mine");
    await page.click('#template-dialog [value="ok"]');
    await waitFor(async () => (await plugin.call("label_list")).json.templates.some((entry) => /mine/.test(entry.path)), "the template");
    await page.click("#preview");
    await waitFor(() => page.eval(`document.getElementById("preview-dialog").open`), "the preview");
    assert.match(await page.text("#preview-text"), /591 × 354 dots, 50 × 30 mm on B21_PRO/);
  });

  for (const [kind, name] of [["bluetooth", "Bluetooth"], ["usb", "USB"]]) {
    test(`the bot prints two copies over ${name}: one job, the dots of the preview`, async () => {
      await open();
      await connect(kind);
      const { printer } = (await plugin.call("printer_status")).json;
      assert.deepEqual([printer.transport, printer.model, printer.task, printer.printhead_px, printer.lid_closed, printer.paper_mm], [kind, "B21_PRO", "D110M_V4", 591, true, { width: 50, height: 30 }]);
      const { json, text } = await plugin.call("print", { path: file, copies: 2, density: 4 });
      assert.equal(json?.state, "done", text);
      const [start, ...more] = await starts();
      assert.deepEqual([more.length, start.copies, start.quantity, start.density, start.labelType, start.rows, start.cols, start.ended], [0, 2, 2, 4, 1, 354, 592, true]);
      const missing = await page.eval(`(async () => {
        const image = await createImageBitmap(await (await fetch("preview.png?path=" + encodeURIComponent(${JSON.stringify(file)}))).blob());
        const c = new OffscreenCanvas(image.width, image.height).getContext("2d");
        c.drawImage(image, 0, 0);
        const { data } = c.getImageData(0, 0, image.width, image.height);
        const wanted = new Set();
        for (let i = 0; i < data.length; i += 4) if (data[i] === 0) wanted.add(Math.floor(i / 4 / image.width) * 1000 + (i / 4) % image.width);
        const dots = fakePrinter.starts[0].dots;
        return [wanted.size === dots.length, dots.filter((dot) => !wanted.has(dot)).length];
      })()`);
      assert.deepEqual(missing, [true, 0]);
      await shot(`desktop-printed-${kind}`);
    });
  }

  test("the person prints with the button; the heartbeat goes on afterwards", async () => {
    await open();
    await connect();
    await page.click("#go");
    await waitFor(async () => /Printed, 1 copy/.test(await page.text("#job")), "the print");
    await page.eval(`fakePrinter.lidClosed = false`);
    await waitFor(async () => (await plugin.call("printer_status")).json.printer.lid_closed === false, "the open lid");
    assert.equal((await starts()).length, 1);
  });

  for (const at of ["start", "data", "status"]) {
    test(`Bluetooth lost at the ${at} of a print is unknown and never printed twice`, async () => {
      await open();
      await connect();
      await page.eval(`fakePrinter.fail = { at: "${at}", how: "drop" }`);
      const { json } = await plugin.call("print", { path: file, copies: 2 });
      assert.equal(json.state, "unknown");
      assert.match(json.message, /reprint: true/);
      await connect();
      await delay(1_000);
      assert.equal((await starts()).length, 1);
      assert.match((await plugin.call("print", { path: file })).text, /not certain whether the labels came out/);
      assert.equal((await starts()).length, 1);

      await page.click("#go");
      await waitFor(async () => /it may have come out/.test(await notice()), "the question");
      if (at === "data") await shot("desktop-unknown");
      await page.click("#notice-action");
      await waitFor(async () => (await starts()).length === 2, "the print the person asked for");
      await waitFor(async () => /Printed/.test(await page.text("#job")), "its end");
    });
  }

  test("USB pulled out in the middle is unknown", async () => {
    await open();
    await connect("usb");
    await page.eval(`fakePrinter.fail = { at: "data", how: "drop" }`);
    assert.equal((await plugin.call("print", { path: file })).json.state, "unknown");
    assert.equal((await starts()).length, 1);
  });

  test("a printer that stands still ends as unknown with its reason", async () => {
    await open();
    await connect();
    await page.eval(`Object.assign(fakePrinter, { fail: { at: "status", how: "stall" }, paper: false })`);
    const { json } = await plugin.call("print", { path: file });
    assert.equal(json.state, "unknown");
    assert.match(json.reason, /no progress for 3 s: it reports no paper/);
    assert.deepEqual((await starts()).map(({ ended }) => ended), [true]);
  });

  test("a page that loses WorkMux in the middle finishes, tells it later and prints once", async () => {
    await open({ script: `{ const Socket = WebSocket; window.sockets = []; window.WebSocket = class extends Socket { constructor(...args) { super(...args); sockets.push(this); } }; }` });
    await connect();
    await page.eval(`fakePrinter.fail = { at: "status", how: "stall" }`);
    const printing = plugin.call("print", { path: file });
    await waitFor(async () => (await starts()).length === 1, "the start");
    await page.eval(`sockets.at(-1).close()`);
    const { json } = await printing;
    assert.equal(json.state, "unknown");
    await page.eval(`fakePrinter.fail = null`);
    await waitFor(async () => (await plugin.call("print_status", { job_id: json.job_id })).json.state === "done", "the late report");
    assert.equal((await starts()).length, 1);
  });

  test("not picking a printer, no adapter and a failed connection each have their next step", async () => {
    await open();
    for (const [refuse, message] of [
      [["User cancelled the requestDevice() chooser.", "NotFoundError"], /No printer was picked/],
      [["Bluetooth adapter not available.", "NotFoundError"], /Bluetooth is off/],
      [["Connection failed for unknown reason.", "NetworkError"], /could not be connected.*close the NIIMBOT app/],
      [["Access denied by policy", "SecurityError"], /turned off for this window/],
    ]) {
      await page.eval(`fakePrinter.refuse = ${JSON.stringify(refuse)}`);
      await page.click("#bluetooth");
      await waitFor(async () => message.test(await notice()), String(message));
      await page.click("#notice-close");
    }
  });

  test("a browser without both ways to the printer says what to use, designing and the preview work", async () => {
    await open({ printer: false, script: `for (const api of ["bluetooth", "serial"]) Object.defineProperty(navigator, api, { value: undefined });` });
    assert.match(await page.text("#why"), /cannot use Bluetooth from a web page.*Chrome or Edge.*cannot use USB/);
    assert.deepEqual(await page.eval(`[bluetooth.disabled, usb.disabled]`), [true, true]);
    await page.click('[data-add="text"]');
    await waitFor(async () => (await label()).items.length === 4, "the new text");
    await shot("desktop-unsupported-browser");
    await page.click("#preview");
    await waitFor(() => page.eval(`document.getElementById("preview-dialog").open`), "the preview");
  });

  test("in a frame below the Permissions-Policy of WorkMux USB is off and says why, Bluetooth is allowed", async () => {
    page = await browser.open(`${proxy.url}framed/control/`, {});
    const frame = "document.querySelector('iframe').contentDocument";
    await waitFor(() => page.eval(`document.querySelector("iframe")?.contentDocument?.querySelector("#why p")?.textContent`), "the reason");
    assert.deepEqual(await page.eval(`["bluetooth", "serial"].map((name) => ${frame}.featurePolicy.allowsFeature(name))`), [true, false]);
    assert.match(await page.eval(`${frame}.querySelector("#why").textContent`), /^USB is turned off for this window.*Permissions-Policy/);
    assert.deepEqual(await page.eval(`["bluetooth", "usb"].map((id) => ${frame}.getElementById(id).disabled)`), [false, true]);
  });

  test("somebody who only watches sees the label and has nothing to change or print with", async () => {
    await open({ role: "view" });
    const visible = await page.eval(`[...document.querySelectorAll("button, input, select, textarea")].filter((e) => e.offsetParent && !e.disabled).map((e) => e.id)`);
    assert.deepEqual(visible, ["labels", "preview", "download"]);
    await page.drag('.box[data-id="title"]', 40, 10);
    await delay(700);
    assert.equal((await label()).revision, 1);
    await shot("desktop-view-role");
    await page.click("#preview");
    await waitFor(() => page.eval(`document.getElementById("preview-dialog").open`), "the preview");
  });

  test("on a phone everything is within the width and a finger can edit and print", async () => {
    await open({ width: 390, height: 844, mobile: true });
    assert.ok(await page.eval(`document.documentElement.scrollWidth <= innerWidth`));
    await shot("mobile-editor");
    await page.click('.box[data-id="title"]');
    await page.type('#item-fields [name="text"]', "Z mobilu");
    await waitFor(async () => (await item("title")).text === "Z mobilu", "the text in the file");
    await connect();
    await page.click("#go");
    await waitFor(async () => /Printed, 1 copy/.test(await page.text("#job")), "the print");
    await shot("mobile-printed");
  });
});
