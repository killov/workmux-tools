// The page in a real browser with the real client of niimbluelib, against a B21 Pro made of JavaScript (web/simulator.js).
// SCREENSHOTS=<folder> keeps pictures of the window.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { NO_CHROMIUM, startChromium } from "./chromium.mjs";
import { VIEWER, logo, startPlugin, waitFor } from "./plugin.mjs";

// The browser's own ways to a printer, with the simulated one behind them.
const fakeHardware = (answers = {}) => `
  const simulated = import(new URL("simulator.js", location.href)).then(({ Simulator }) => (window.b21 = new Simulator(${JSON.stringify(answers)})));
  Object.defineProperty(navigator, "bluetooth", { value: { requestDevice: async (options) => { window.asked = options; return (await simulated).bluetoothDevice(); } } });
  Object.defineProperty(navigator, "serial", { value: { requestPort: async () => (await simulated).serialPort() } });
`;
const NO_HARDWARE = `for (const name of ["bluetooth", "serial"]) Object.defineProperty(navigator, name, { value: undefined });`;

describe("the page", { skip: NO_CHROMIUM }, () => {
  let plugin;
  let browser;
  const inWork = (name) => path.join(plugin.work, name);
  const printed = (page) => page.eval("(window.b21 ?? window.niimbotSimulator).pages.length");
  const print = (values) => plugin.raw("print", { confirm: true, ...values }).then((r) => JSON.parse(r.content[0].text));
  const shot = async (page, name) => process.env.SCREENSHOTS && page.screenshot(path.join(process.env.SCREENSHOTS, `${name}.png`));
  const create = (name, elements = [{ type: "text", text: name, x: 1, y: 1, w: 38, h: 10 }]) => plugin.call("label_create", { path: name, width: 40, height: 30, elements });
  // Opens the label in the page and waits for its picture.
  async function show(page, name) {
    await waitFor(() => page.eval(`[...document.querySelectorAll("#labels option")].some((o) => o.text === ${JSON.stringify(name)})`), `${name} in the list`);
    await page.eval(`(() => { const s = document.getElementById("labels"); s.value = ${JSON.stringify(inWork(`${name}.niimbot.json`))}; s.dispatchEvent(new Event("change")); })()`);
    await waitFor(() => page.eval(`document.getElementById("state").textContent === "Saved" && document.getElementById("labels").selectedOptions[0].text === ${JSON.stringify(name)} && document.getElementById("picture").naturalWidth > 0`), `${name} on the screen`);
  }
  async function connected(page, button, model = "B21_PRO") {
    await page.press(button);
    await waitFor(async () => (await page.text("printer-state")).startsWith(model), "the printer", 20_000);
    await waitFor(async () => (await plugin.call("printer_status")).printer?.model === model, "the server to know the printer");
  }

  before(async () => {
    plugin = await startPlugin({ NIIMBOT_SIMULATOR: "1" });
    fs.writeFileSync(inWork("logo.png"), logo());
    await plugin.workmux("/open");
    browser = await startChromium();
  });
  after(async () => {
    await browser?.stop();
    await plugin?.stop();
  });

  test("a person changes the bot's label, the bot sees it, and the other way round", async () => {
    await create("shared", [{ type: "text", text: "Žluťoučký kůň", x: 2, y: 2, w: 36, h: 9 }, { type: "qr", data: "https://example.com", x: 2, y: 12, w: 16, h: 16 }, { type: "image", path: inWork("logo.png"), x: 21, y: 12, w: 16, h: 16 }]);
    const page = await browser.open(plugin.windowUrl);
    await show(page, "shared");
    await page.drag('.box[data-id="qr1"]', 40, 0);
    await waitFor(async () => (await page.text("state")) === "Not saved", "the change");
    await page.drag('.box[data-id="text1"]', 1, 0);
    await page.fill('[data-key="text"]', "Od člověka");
    await shot(page, "desktop-editor");
    await page.press("save");
    await waitFor(async () => (await page.text("state")) === "Saved", "the save");
    const result = await plugin.raw("label_get", { path: "shared" });
    const { elements } = JSON.parse(result.content[0].text);
    assert.equal(elements[0].text, "Od člověka");
    assert.ok(elements[1].x > 2, String(elements[1].x));
    assert.ok(result._meta["workmux/human-changed"]);

    await plugin.call("label_update", { path: "shared", height: 25 });
    await waitFor(async () => (await page.text("size")).startsWith("40 × 25 mm"), "the bot's change");
    await page.fill("#width", "38");
    await plugin.call("label_update", { path: "shared", height: 20 });
    await waitFor(async () => /changed this label while you were editing/.test(await page.text("notice-text")), "the conflict");
    assert.match(await page.text("size"), /^38 × 25 mm/, "the person's work stays");
    await page.eval(`document.querySelector("#notice-actions button").click()`);
    await waitFor(async () => (await page.text("size")).startsWith("40 × 20 mm"), "the bot's version");
    assert.deepEqual(page.errors(), []);
    await page.close();
  });

  test("a new label with every kind of element, saved, as a template and undone", async () => {
    const page = await browser.open(plugin.windowUrl);
    await page.press("new");
    for (const type of ["text", "qr", "barcode", "line", "rect"]) await page.eval(`document.querySelector('[data-add="${type}"]').click()`);
    assert.equal(await page.eval(`document.querySelectorAll(".box").length`), 5);
    await page.press("undo");
    assert.equal(await page.eval(`document.querySelectorAll(".box").length`), 4);
    await page.press("save");
    await page.fill("#dialog-input", "mine");
    await page.press("dialog-ok");
    await waitFor(async () => (await page.text("state")) === "Saved", "the save");
    assert.deepEqual((await plugin.call("label_get", { path: "mine" })).elements.map((e) => e.type), ["text", "qr", "barcode", "line"]);
    await page.press("save-template");
    await page.press("dialog-ok");
    await waitFor(async () => (await plugin.call("label_list")).templates.length === 1, "the template");
    await page.close();
  });

  for (const [button, connection] of [["connect-bluetooth", "bluetooth"], ["connect-usb", "usb"]]) {
    test(`the bot prints two copies over ${connection}`, async () => {
      const name = `over-${connection}`;
      await create(name);
      const page = await browser.open(plugin.windowUrl, { script: fakeHardware() });
      await connected(page, button);
      const { printer } = await plugin.call("printer_status");
      assert.deepEqual([printer.model, printer.connection, printer.dpi, printer.head_px, printer.firmware, printer.density.default, printer.roll], ["B21_PRO", connection, 300, 576, "3.13", 3, { width: 40, height: 60 }]);
      assert.equal(JSON.stringify(printer).includes("SIMULATOR"), false, "the serial number stays in the browser");
      if (connection === "bluetooth") assert.deepEqual(await page.eval("window.asked.filters"), [{ namePrefix: "B21" }]);
      const job = await print({ path: name, copies: 2, density: 5 });
      assert.deepEqual([job.state, job.copies_confirmed], ["done", 2], job.message);
      assert.equal(await printed(page), 2);
      // What came out are the pixels of the preview.
      const { preview } = await plugin.call("label_preview", { path: name });
      const expected = `data:image/png;base64,${fs.readFileSync(preview).toString("base64")}`;
      const differences = await page.eval(`(async () => {
        const image = new Image();
        image.src = ${JSON.stringify(expected)};
        await image.decode();
        const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        const { data } = ctx.getImageData(0, 0, image.width, image.height);
        const { width, height, black } = window.b21.pages[0];
        let wrong = height === image.height ? 0 : Infinity;
        for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) if ((data[(y * image.width + x) * 4] === 0) !== (black[y * width + x] === 1)) wrong++;
        return [wrong, window.b21.density];
      })()`);
      assert.deepEqual(differences, [0, 5]);
      const second = await print({ path: name });
      assert.equal(second.state, "done", second.message);
      assert.equal(await printed(page), 3);
      assert.deepEqual(page.errors(), []);
      await page.close();
    });
  }

  test("the person picks the protocol of a model niimbluelib has data on but no print job", async () => {
    await create("other-model");
    // A B31 with protocol 3.
    const page = await browser.open(plugin.windowUrl, { script: fakeHardware({ "40 08": "48 16 00", "a5 01": "b5 30 30 07 d0 00 64 00 00 00 0f 01 02 04 03 f5 00" }) });
    await connected(page, "connect-other", "B31");
    assert.equal(await page.visible("task-row"), true);
    assert.match(await page.text("notice-text"), /Choose its print protocol/);
    assert.equal(await page.text("print"), "Choose the print protocol to print");
    assert.match(await plugin.refusal("print", { path: "other-model", confirm: true }), /B31 is connected.*Print protocol/);
    for (const task of ["B1", "D110M_V4"]) {
      await page.fill("#task", task);
      await waitFor(async () => (await plugin.call("printer_status")).printer.task === task, "the protocol");
      assert.equal(await page.visible("task-row"), true, "it can be changed");
      assert.equal(await page.eval(`document.getElementById("print").disabled`), false);
    }
    const job = await print({ path: "other-model" });
    assert.equal(job.state, "done", job.message);
    assert.equal(await printed(page), 1);
    await page.close();
  });

  test("a broken connection never prints twice", async () => {
    await create("broken");
    const page = await browser.open(plugin.windowUrl);
    await connected(page, "connect-simulator");
    await show(page, "broken");
    for (const [fault, most] of [["drop-while-sending", 0], ["drop-while-printing", 2]]) {
      await page.fill("#simulator-fault", fault);
      const before = await printed(page);
      const job = await print({ path: "broken", copies: 2, reprint: true });
      assert.equal(job.state, "unknown", job.message);
      assert.match(job.message, /connection to the printer was lost.*may have been printed/i);
      await connected(page, "connect-simulator");
      await new Promise((r) => setTimeout(r, 1_000));
      assert.equal((await printed(page)) - before, most, "only what the printer had in its memory");
      assert.match(await plugin.refusal("print", { path: "broken", confirm: true }), /not certain/);
    }
    // The person is asked as well.
    await page.press("print");
    await waitFor(() => page.visible("dialog"), "the question");
    assert.match(await page.text("dialog-text"), /Look at the printer first/);
    const before = await printed(page);
    await page.press("dialog-cancel");
    await page.press("print");
    await waitFor(() => page.visible("dialog"), "the question");
    await page.press("dialog-ok");
    await waitFor(async () => (await plugin.call("print_status")).state === "done", "the print");
    assert.equal((await printed(page)) - before, 1);
    await shot(page, "desktop-printed");
    await page.close();
  });

  test("an open cover: nothing was printed, the next print works", async () => {
    await create("cover");
    const page = await browser.open(plugin.windowUrl);
    await connected(page, "connect-simulator");
    await page.fill("#simulator-fault", "cover-open");
    const job = await print({ path: "cover" });
    assert.deepEqual([job.state, job.may_have_printed], ["failed", false]);
    assert.match(job.message, /the cover is open\. Nothing was printed/);
    assert.equal((await print({ path: "cover" })).state, "done");
    await page.close();
  });

  test("a page reloaded during the print leaves it unknown", async () => {
    await create("reload");
    const page = await browser.open(plugin.windowUrl);
    await connected(page, "connect-simulator");
    const running = print({ path: "reload", copies: 50 });
    await waitFor(() => printed(page), "the first copy");
    await page.reload();
    assert.equal((await running).state, "unknown");
    await waitFor(async () => (await plugin.call("printer_status")).people_connected === 1, "the page");
    assert.equal((await plugin.call("printer_status")).can_print, false);
    await page.close();
  });

  test("a browser without Bluetooth and USB says so, design and PNG go on", async () => {
    await create("design-only");
    const page = await browser.open(plugin.windowUrl, { script: NO_HARDWARE });
    await show(page, "design-only");
    assert.match(await page.text("printer-help"), /cannot reach a printer.*Chrome or Edge on a computer/);
    for (const id of ["connect-bluetooth", "connect-usb", "connect-other"]) assert.equal(await page.visible(id), false, id);
    await page.eval(`HTMLAnchorElement.prototype.click = function () { window.saved = [this.download, this.href]; }`);
    await page.press("download");
    const [name, href] = await page.eval("window.saved");
    assert.equal(name, "design-only.png");
    assert.ok(href.startsWith("data:image/png;base64,iVBOR"));
    await shot(page, "desktop-unsupported-browser");
    await page.close();
  });

  test("who only watches sees the label and no way to change or print it", async () => {
    await create("watched");
    const page = await browser.open(plugin.windowUrl, { headers: VIEWER });
    await show(page, "watched");
    for (const id of ["save", "add", "print-card", "connect", "undo"]) assert.equal(await page.visible(id), false, id);
    assert.match(await page.text("printer-state"), /only watch/);
    assert.deepEqual(page.errors(), []);
    await page.close();
  });

  test("on a phone nothing sticks out and a finger moves an element", async () => {
    await create("phone", [{ type: "text", text: "Sklad A-12", x: 2, y: 2, w: 36, h: 9 }, { type: "qr", data: "https://example.com", x: 2, y: 12, w: 16, h: 16 }]);
    const page = await browser.open(plugin.windowUrl, { mobile: true });
    await show(page, "phone");
    await page.drag('.box[data-id="qr1"]', 60, 0);
    await waitFor(async () => (await page.text("state")) === "Not saved", "the change");
    assert.ok((await page.eval("document.documentElement.scrollWidth")) <= 390);
    assert.ok((await page.eval(`Number(document.querySelector('[data-key="x"]').value)`)) > 5);
    await page.press("save");
    await connected(page, "connect-simulator");
    await shot(page, "mobile-editor");
    await page.close();
  });
});
