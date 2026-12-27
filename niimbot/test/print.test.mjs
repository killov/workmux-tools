// Print jobs against pages made of a WebSocket: the connection breaks at every moment, and no label comes out twice.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

import { B21_PRO, VIEWER, pixels, startPlugin, waitFor } from "./plugin.mjs";

let plugin;
let name;
let count = 0;
before(async () => {
  plugin = await startPlugin();
  await plugin.workmux("/open");
});
after(() => plugin.stop());
beforeEach(async () => {
  name = `label-${++count}`;
  // Different pixels every time, or the guard against a second print would see the same label.
  await plugin.call("label_create", { path: name, width: 40, height: 30, elements: [{ type: "text", text: name, x: 1, y: 1, w: 38, h: 10 }] });
});

const print = (values = {}) => plugin.raw("print", { path: name, confirm: true, ...values }).then((r) => ({ failed: Boolean(r.isError), text: r.content[0].text, get json() { return JSON.parse(r.content[0].text); } }));
const status = () => plugin.call("print_status");
const quick = async (promise) => {
  const start = Date.now();
  const result = await promise;
  assert.ok(Date.now() - start < 4_000, `took ${Date.now() - start} ms`);
  return result;
};

describe("without a printer", () => {
  test("the reason and what to do, at once", async () => {
    const closed = await quick(print());
    assert.ok(closed.failed);
    assert.match(closed.text, /window is not open.*Chrome or Edge.*Connect Bluetooth/);
    const page = await plugin.page({ printer: null });
    assert.match((await quick(print())).text, /window is open, but no printer is connected/);
    assert.deepEqual([(await plugin.call("printer_status")).can_print, (await plugin.call("printer_status")).window], [false, "open"]);
    page.ws.close();
    const unsure = await plugin.page({ id: "unsure", printer: { ...B21_PRO, model: "B31", task: null } });
    assert.match((await quick(print())).text, /B31 is connected, but.*Print protocol/);
    const { can_print, printer } = await plugin.call("printer_status");
    assert.deepEqual([can_print, printer.model], [false, "B31"]);
    unsure.ws.close();
    const viewer = await plugin.page({ headers: VIEWER });
    assert.match((await quick(print())).text, /only for people who may watch/);
    viewer.ws.close();
    await waitFor(async () => (await plugin.call("printer_status")).people_connected === 0, "the pages to go");
  });
});

describe("with a printer", () => {
  let page;
  before(async () => (page = await plugin.page({ id: "main" })));
  beforeEach(() => (page.messages.length = 0));
  after(() => page.ws.close());

  const answer = (job, values) => page.send({ type: "result", job, state: "done", copies: 2, printed: true, ...values });

  test("prints once and is done when the printer confirmed all copies", async () => {
    const running = print({ copies: 2, density: 4 });
    const { job, png, ...order } = await page.take();
    assert.deepEqual([order.copies, order.density, order.paper], [2, 4, 1]);
    const image = await pixels(Buffer.from(png, "base64"));
    assert.deepEqual([image.width, image.height], [472, 354]);
    page.send({ type: "accept", job }); // a message that comes twice starts nothing
    page.send({ type: "progress", job, copies: 1 });
    await waitFor(async () => (await status()).copies_confirmed === 1, "the progress");
    answer(job);
    const { json } = await running;
    assert.deepEqual([json.state, json.copies_confirmed, json.by], ["done", 2, "bot"]);
    assert.equal(page.count("start"), 1);
    assert.equal((await page.got("ack")).job, job);
  });

  test("not without confirm, nor with settings the printer does not have, nor a broken label", async () => {
    assert.match(await plugin.refusal("print", { path: name }), /Nothing was printed.*confirm: true/s);
    assert.match(await plugin.refusal("print", { path: name, confirm: "true" }), /Nothing was printed/);
    assert.match((await print({ density: 9 })).text, /density must be a whole number from 1 to 5/);
    assert.match((await print({ paper: "perforated" })).text, /does not print on paper/);
    assert.match((await print({ copies: 0 })).text, /copies must be/);
    assert.match(await plugin.refusal("print", { path: "none", confirm: true }), /does not exist/);
    assert.equal(page.count("offer"), 0);
  });

  test("a page that does not answer gets nothing, not even when it says yes later", async () => {
    const { failed, json } = await quick(print());
    assert.ok(failed);
    assert.deepEqual([json.state, json.may_have_printed], ["cancelled", undefined]);
    assert.match(json.message, /Nothing was printed/);
    const { job } = await page.got("offer");
    page.send({ type: "accept", job });
    await plugin.call("label_list");
    assert.equal(page.count("start"), 0);
  });

  test("a page that refuses says why", async () => {
    const running = print();
    page.send({ type: "refuse", job: (await page.got("offer")).job, reason: "the printer is busy." });
    assert.match((await running).json.message, /Nothing was printed: the printer is busy/);
  });

  test("one job at a time, and nobody else may speak about it", async () => {
    const other = await plugin.page({ id: "other", printer: null });
    const running = print({ copies: 2 });
    const { job } = await page.take();
    assert.match((await print()).text, /Another print is running/);
    other.send({ type: "result", job, state: "done", copies: 2, printed: true });
    await other.got("ack");
    assert.equal((await status()).state, "printing");
    answer(job);
    assert.equal((await running).json.state, "done");
    other.ws.close();
  });

  test("done with fewer copies than ordered is not done", async () => {
    const running = print({ copies: 3 });
    answer((await page.take()).job, { copies: 2 });
    assert.deepEqual([(await running).json.state, (await status()).copies_confirmed], ["unknown", 2]);
  });

  test("an error before anything was sent leaves the way open, one after that does not", async () => {
    let running = print();
    answer((await page.take()).job, { state: "failed", copies: 0, printed: false, message: "The cover is open." });
    assert.match((await running).json.message, /cover is open\. Nothing was printed/);
    page.messages.length = 0;
    running = print({ copies: 3 });
    answer((await page.take()).job, { state: "failed", copies: 1, printed: true, message: "The paper ran out." });
    const { json } = await running;
    assert.match(json.message, /paper ran out\. At least 1 of 3 copies confirmed/);
    assert.match((await print()).text, /not certain what came out.*reprint: true/);
  });

  test("a person prints from the window by the same way, the bot sees it", async () => {
    const res = await plugin.post("api/print", { path: name, page: "main", copies: 2 });
    assert.equal(res.status, 200);
    const { job } = await page.take();
    answer(job);
    await waitFor(async () => (await status()).state === "done", "the job");
    assert.equal((await status()).by, "person");
    assert.equal((await plugin.post("api/print", { path: name, page: "nobody" })).status, 422);
  });
});

describe("the connection breaks", () => {
  test("before the start: nothing was printed", async () => {
    const page = await plugin.page({ id: "before" });
    const running = print();
    await page.got("offer");
    page.ws.terminate();
    assert.deepEqual([(await running).json.state], ["cancelled"]);
  });

  test("during the print: unknown, no second start after the return, and no reprint unasked", async () => {
    const page = await plugin.page({ id: "lost" });
    const running = print({ copies: 2 });
    const { job } = await page.take();
    page.send({ type: "progress", job, copies: 1 });
    await waitFor(async () => (await status()).copies_confirmed === 1, "the progress");
    page.ws.terminate();
    const { failed, json } = await quick(running);
    assert.deepEqual([failed, json.state, json.may_have_printed], [true, "unknown", true]);
    assert.match(json.message, /may have been printed.*1 of 2 copies confirmed.*Look at the printer/);

    const reloaded = await plugin.page({ id: "after-reload" });
    reloaded.send({ type: "accept", job });
    reloaded.send({ type: "result", job, state: "done", copies: 2, printed: true });
    await reloaded.got("ack");
    assert.equal(reloaded.count("start") + reloaded.count("offer"), 0, "nothing starts on its own");
    assert.equal((await status()).state, "unknown", "another page does not know");
    assert.match((await print()).text, /not certain/);
    const copy = `${name}-copy`;
    await plugin.call("template_use", { template: `${name}.niimbot.json`, path: copy });
    assert.match(await plugin.refusal("print", { path: copy, confirm: true }), /not certain/, "the same pixels under another name");
    const person = await plugin.post("api/print", { path: name, page: "after-reload" });
    assert.deepEqual([person.status, (await person.json()).reprint], [409, true]);

    const again = print({ reprint: true });
    const second = await reloaded.take();
    assert.notEqual(second.job, job);
    reloaded.send({ type: "result", job: second.job, state: "done", copies: 1, printed: true });
    assert.equal((await again).json.state, "done");
    reloaded.ws.close();
  });

  test("the same page returns and tells how it ended", async () => {
    const page = await plugin.page({ id: "same" });
    const running = print();
    const { job } = await page.take();
    page.ws.terminate();
    assert.equal((await running).json.state, "unknown");
    const back = await plugin.page({ id: "same" });
    back.send({ type: "result", job, state: "done", copies: 1, printed: true });
    await waitFor(async () => (await status()).state === "done", "the result");
    assert.equal(back.count("offer") + back.count("start"), 0);
    back.ws.close();
  });

  test("a new connection of the page while the old one still hangs does not end the job", async () => {
    const page = await plugin.page({ id: "twice" });
    const running = print();
    const { job } = await page.take();
    const back = await plugin.page({ id: "twice" });
    await new Promise((resolve) => page.ws.once("close", resolve));
    back.send({ type: "result", job, state: "done", copies: 1, printed: true });
    assert.equal((await running).json.state, "done");
    back.ws.close();
  });

  test("WorkMux closes the window: a running print ends first", async () => {
    const page = await plugin.page({ id: "closing" });
    const running = print();
    const { job } = await page.take();
    assert.equal((await (await plugin.workmux("/close")).json()).state, "closed");
    assert.equal(page.ws.readyState, page.ws.OPEN);
    page.send({ type: "result", job, state: "done", copies: 1, printed: true });
    assert.equal((await running).json.state, "done");
    await new Promise((resolve) => (page.ws.readyState === page.ws.CLOSED ? resolve() : page.ws.once("close", resolve)));
    await plugin.workmux("/open");
  });
});

test("what a page says about its printer is checked", async () => {
  const page = await plugin.page({ id: "odd", printer: { ...B21_PRO, head_px: 1e9 } });
  assert.equal((await plugin.call("printer_status")).can_print, false);
  page.ws.close();
});
