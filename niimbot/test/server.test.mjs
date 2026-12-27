// The tools and the window of the running plugin. Pages speak the protocol of web/app.js without a browser; the page
// itself and the printer client are in browser.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import { WebSocket } from "ws";

import { waitFor } from "./chromium.mjs";
import { B21_PRO, CONTROL, ITEMS, VIEW, logo, startPlugin } from "./plugin.mjs";

const HUMAN_CHANGED = "workmux/human-changed";
const PRINT_ENV = { CLAIM_SECONDS: "1", STALL_SECONDS: "4", PRINT_WAIT_SECONDS: "2" };

let plugin;
let names = 0;
const newLabel = async (more = {}) => {
  const { json } = await plugin.call("label_create", { path: `label${++names}`, items: ITEMS, ...more });
  return json.path;
};
before(async () => (plugin = await startPlugin(PRINT_ENV)));
after(async () => assert.equal(await plugin.stop(), 0));

describe("tools without a window", () => {
  test("ten tools, short names, an unknown session is 404", async () => {
    const names = (await plugin.tools()).map(({ name }) => name);
    assert.deepEqual(names, ["label_create", "label_update", "label_get", "label_list", "label_preview", "template_save", "label_open", "printer_status", "print", "print_status"]);
    const answer = await fetch(`${plugin.base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": "nope" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(answer.status, 404);
  });

  test("a label is made, changed by item and previewed", async () => {
    const file = await newLabel({ width_mm: 40, height_mm: 20 });
    const { json } = await plugin.call("label_update", { path: file, width_mm: 50, height_mm: 30, change: [{ id: "title", bold: true }], add: [{ type: "frame", x: 0.5, y: 0.5, width: 49, height: 29 }], remove: ["logo"] });
    assert.deepEqual([json.revision, json.width_mm, json.problems], [2, 50, undefined]);
    assert.deepEqual(json.items.map(({ id }) => id), ["title", "code", "frame1"]);
    const preview = await plugin.call("label_preview", { path: file });
    assert.deepEqual([preview.json.width_px, preview.json.height_px, preview.json.dpi], [591, 354, 300]);
    assert.ok(fs.statSync(preview.json.preview).size > 500);
    assert.doesNotMatch(preview.text, /base64|iVBOR/);
  });

  test("wrong arguments are explained and nothing is saved", async () => {
    const file = await newLabel();
    for (const [name, args, message] of [
      ["label_create", { path: file }, /already exists/],
      ["label_create", { path: "../x" }, /outside/],
      ["label_create", { path: "x", model: "X9" }, /unknown printer model/],
      ["label_create", { path: "x", items: [{ type: "qr", text: "a", bold: true, x: 1, y: 1, width: 9, height: 9 }] }, /Unrecognized key: "bold"/],
      ["label_update", { path: file, change: [{ id: "nothing", x: 1 }] }, /has no item "nothing"; it has title, code, logo/],
      ["label_update", { path: file, add: [{ id: "title", type: "text", text: "a", x: 1, y: 1, width: 9, height: 9 }] }, /already has an item "title"/],
      ["label_get", { path: "nothing" }, /There is no label/],
      ["print", { path: file, copies: 0 }, /copies/],
    ]) {
      const { isError, text } = await plugin.call(name, args);
      assert.ok(isError, name);
      assert.match(text, message);
    }
    assert.equal((await plugin.call("label_get", { path: file })).json.revision, 1);
  });

  test("print without the window says at once what the person has to do", async () => {
    const file = await newLabel();
    const start = Date.now();
    const { isError, text } = await plugin.call("print", { path: file });
    assert.ok(isError && Date.now() - start < 5_000);
    assert.match(text, /window is not open.*Chrome or Edge.*press Connect/);
    const { json } = await plugin.call("printer_status");
    assert.deepEqual([json.window_open, json.printer], [false, null]);
  });
});

describe("the window", () => {
  beforeEach(() => plugin.workmux("POST", "/open"));

  test("nothing without the token, on both ports", async () => {
    for (const headers of [{}, { "x-workmux-ui-token": "wrong" }, { "x-workmux-ui-role": "control" }]) {
      assert.equal((await plugin.workmux("GET", "", headers)).status, 401);
      assert.equal((await plugin.workmux("POST", "/open", headers)).status, 401);
      for (const name of ["", "app.js", "preview.png?path=a", "image?path=logo.png"]) assert.equal((await fetch(plugin.ui + name, { headers })).status, 401, name);
      const refused = await new Promise((resolve) => new WebSocket(plugin.ui.replace("http", "ws") + "page", { headers }).once("unexpected-response", (_req, res) => resolve(res.statusCode)).on("error", () => {}));
      assert.equal(refused, 401);
    }
    assert.doesNotMatch(plugin.logs(), /test-token/);
  });

  test("the calls of WorkMux answer the state, the files and one WebSocket", async () => {
    const file = await newLabel();
    const open = await (await plugin.workmux("GET")).json();
    assert.deepEqual([open.state, open.webSocketPaths], ["open", ["/page"]]);
    assert.ok(open.files.some((entry) => entry.path === path.basename(file) && entry.size > 0 && entry.modifiedAt));
    assert.equal((await (await plugin.workmux("POST", "/close")).json()).state, "closed");
    const late = new WebSocket(plugin.ui.replace("http", "ws") + "page", { headers: CONTROL });
    assert.equal(await new Promise((resolve) => late.once("close", resolve)), 1013);
  });

  test("the page, its modules and the pictures are there, files of /work are not", async () => {
    const get = (name) => fetch(plugin.ui + name, { headers: VIEW });
    const page = await get("");
    assert.match(page.headers.get("content-security-policy"), /default-src 'self'.*worker-src 'self' blob:/);
    for (const name of ["app.js", "render.mjs", "vendor/niimbluelib.min.js", "vendor/bwip-js-gen.mjs", "vendor/bwipp.mjs", "vendor/DejaVuSans.ttf", "image?path=logo.png"]) assert.equal((await get(name)).status, 200, name);
    fs.writeFileSync(path.join(plugin.work, "secret.txt"), "secret text that is long enough to have a header");
    for (const [name, status] of [["secret.txt", 404], ["..%2f..%2fetc%2fpasswd", 404], ["image?path=secret.txt", 422], ["image?path=../../etc/passwd", 422], ["preview.png?path=nothing", 422]]) assert.equal((await get(name)).status, status, name);
    assert.equal((await fetch(plugin.ui, { method: "POST", headers: CONTROL })).status, 405);
  });

  test("the person changes the bot's label, the bot sees it and does not overwrite it", async () => {
    const file = await newLabel();
    const page = await plugin.page();
    page.send({ type: "open", path: file });
    const { label } = await page.take("label");
    const title = label.items.find(({ id }) => id === "title");
    assert.ok((await page.ask({ type: "change", path: file, base: 1, items: { title: { ...title, text: "Od člověka" } } })).ok);

    const stale = await plugin.call("label_update", { path: file, change: [{ id: "title", text: "Od bota" }] });
    assert.ok(stale.isError);
    assert.match(stale.text, /changed since you read it: item "title"[^]*Od člověka/);
    assert.match(stale.meta[HUMAN_CHANGED].summary, new RegExp(path.basename(file)));
    const next = await plugin.call("label_update", { path: file, change: [{ id: "title", text: "Od člověka i bota" }] });
    assert.deepEqual([next.isError, next.meta, next.json.revision], [false, undefined, 3]);
    await waitFor(() => page.messages.find((m) => m.type === "label" && m.label.revision === 3), "the bot's change in the page");

    const state = await (await plugin.workmux("GET")).json();
    assert.equal(state.files[0].path, path.basename(file));
    assert.equal(state.humanChangedAt, state.files[0].humanChangedAt);
    page.ws.close();
  });

  test("a page uploads a picture in parts, starts from a template and gets shown a label", async () => {
    const page = await plugin.page();
    const [data, upload] = [logo(), crypto.randomUUID()];
    await page.ask({ type: "upload", upload, name: "../../logo.png", data: data.subarray(0, 100).toString("base64"), last: false });
    const { path: name } = await page.ask({ type: "upload", upload, name: "../../logo.png", data: data.subarray(100).toString("base64"), last: true });
    assert.equal(name, "logo (2).png");
    assert.ok(fs.readFileSync(path.join(plugin.work, name)).equals(data));
    const wrong = await page.ask({ type: "upload", upload: crypto.randomUUID(), name: "a.svg", data: Buffer.from("<svg/>").toString("base64"), last: true });
    assert.match(wrong.error, /not a PNG/);

    const file = await newLabel();
    await page.ask({ type: "template", path: file, name: "shelf", overwrite: false });
    const created = await page.ask({ type: "create", name: "from-template", template: "templates/shelf" });
    assert.equal((await plugin.call("label_get", { path: created.path })).json.items.length, 3);
    assert.equal((await plugin.call("label_open", { path: file })).json.shown_in_pages, 1);
    assert.equal((await page.take("show")).path, file);
    page.ws.close();
  });

  test("somebody who only watches changes nothing and prints nothing, also by hand", async () => {
    const file = await newLabel();
    const before = fs.readdirSync(plugin.work, { recursive: true }).sort();
    const content = fs.readFileSync(file, "utf8");
    const page = await plugin.page({ headers: VIEW });
    assert.equal(page.welcome.readOnly, true);
    page.send({ type: "open", path: file });
    const { label } = await page.take("label");
    for (const message of [
      { type: "change", path: file, base: 1, items: { title: null } },
      { type: "create", name: "x" },
      { type: "template", path: file, name: "x", overwrite: true },
      { type: "upload", upload: crypto.randomUUID(), name: "x.png", data: logo().toString("base64"), last: true },
      { type: "printer", printer: B21_PRO },
      { type: "print", path: file, copies: 1, reprint: false },
      { type: "claim", job: "x" },
      { type: "report", job: "x", state: "done", started: true },
    ]) {
      const { ok, error } = await page.ask(message);
      assert.ok(!ok && /only watch/.test(error), message.type);
    }
    assert.equal(label.items.length, 3);
    assert.equal(fs.readFileSync(file, "utf8"), content);
    assert.deepEqual(fs.readdirSync(plugin.work, { recursive: true }).sort(), before);
    assert.equal((await plugin.call("printer_status")).json.printer, null);
    page.ws.close();
  });
});

describe("printing through a page", () => {
  let page;
  let file;
  beforeEach(async () => {
    await plugin.workmux("POST", "/close");
    await plugin.workmux("POST", "/open");
    page = await plugin.page();
    file = await newLabel();
  });
  const connect = (printer = {}) => page.ask({ type: "printer", printer: { ...B21_PRO, ...printer } });
  const print = (args = {}) => plugin.call("print", { path: file, ...args });
  const report = (job, state) => page.send({ type: "report", job, started: true, ...state });
  /** Takes the job as web/app.js does. */
  async function take() {
    const { job, png } = await page.take("run");
    page.send({ type: "claim", job: job.id });
    await page.take("grant");
    report(job.id, { state: "sending" });
    return { ...job, png };
  }
  const nothingMore = () => assert.equal(page.messages.filter((m) => m.type === "run").length, 0);

  test("without a printer the bot hears it at once", async () => {
    const start = Date.now();
    const { isError, text } = await print();
    assert.ok(isError && Date.now() - start < 5_000);
    assert.match(text, /no printer is connected/);
  });

  test("the bot prints two copies, the page gets the very PNG of the preview", async () => {
    await connect();
    const status = (await plugin.call("printer_status")).json;
    assert.deepEqual([status.printer.model, status.printer.dpi, status.printer.printhead_px, status.printer.age_s], ["B21_PRO", 300, 591, 0]);
    const printing = print({ copies: 2, density: 4 });
    const job = await take();
    assert.deepEqual([job.copies, job.density, job.label_type, job.model], [2, 4, 1, "B21_PRO"]);
    report(job.id, { state: "done" });
    const { json } = await printing;
    assert.deepEqual([json.state, json.message], ["done", "Printed, 2 copies."]);
    const { preview } = (await plugin.call("label_preview", { path: file })).json;
    assert.equal(fs.readFileSync(preview).toString("base64"), job.png);
    nothingMore();
  });

  test("a person prints on their own printer, the bot on the one connected last", async () => {
    await connect();
    const other = await plugin.page();
    const ask = (from) => from.ask({ type: "print", path: file, copies: 1, reprint: false });
    const refused = await ask(other);
    assert.deepEqual([refused.ok, refused.noPrinter], [false, true]);
    nothingMore();

    await other.ask({ type: "printer", printer: B21_PRO });
    assert.equal((await ask(page)).ok, true);
    report((await take()).id, { state: "done" });
    await waitFor(async () => (await plugin.call("print_status")).json.state === "done", "the end");
    assert.equal(other.messages.filter((m) => m.type === "run").length, 0);

    const printing = print();
    const { job } = await other.take("run");
    other.send({ type: "claim", job: job.id });
    other.send({ type: "report", job: job.id, started: true, state: "done" });
    assert.equal((await printing).json.state, "done");
    nothingMore();
  });

  test("a print that takes longer goes on after the answer", async () => {
    await connect();
    const printing = print();
    const { id } = await take();
    report(id, { state: "printing", page: 0, progress: 50 });
    const { json } = await printing;
    assert.deepEqual([json.state, json.progress_percent], ["printing", 50]);
    assert.match((await print()).text, /Another print is running/);
    report(id, { state: "done" });
    await waitFor(async () => (await plugin.call("print_status", { job_id: id })).json.state === "done", "the end");
    nothingMore();
  });

  test("a page that does not take the job prints nothing", async () => {
    await connect();
    const printing = print();
    const { job } = await page.take("run");
    const { isError, text } = await printing;
    assert.ok(isError);
    assert.match(text, /Nothing was printed: the page with the printer did not answer within 1 s/);
    page.send({ type: "claim", job: job.id });
    assert.equal((await page.take("deny")).job, job.id);
  });

  test("a connection lost before the claim is failed, after the grant unknown, and nothing is sent again", async () => {
    await connect();
    const first = print();
    await page.take("run");
    page.ws.terminate();
    assert.match((await first).text, /Nothing was printed/);

    page = await plugin.page();
    await connect();
    const second = print();
    const { id } = await take();
    page.ws.terminate();
    const { json } = await second;
    assert.equal(json.state, "unknown");
    assert.match(json.message, /not certain.*reprint: true/);

    // The same page comes back with its printer: no job by itself, none without the consent of a person.
    page = await plugin.page({ id: page.id });
    await connect();
    const refused = await print();
    assert.ok(refused.isError);
    assert.match(refused.text, /not certain whether the labels came out/);
    const byPerson = await page.ask({ type: "print", path: file, copies: 1, reprint: false });
    assert.deepEqual([byPerson.ok, byPerson.needsReprint], [false, true]);
    nothingMore();

    // It printed on without the connection and says so later.
    report(id, { state: "done" });
    await waitFor(async () => (await plugin.call("print_status", { job_id: id })).json.state === "done", "the late report");
  });

  test("a failure in the middle is unknown, reprint prints again", async () => {
    await connect();
    const first = print();
    report((await take()).id, { state: "failed", reason: "The connection to the printer was lost" });
    assert.equal((await first).json.state, "unknown");
    const again = print({ reprint: true });
    report((await take()).id, { state: "done" });
    assert.equal((await again).json.state, "done");
    nothingMore();
  });

  test("a label that is not for this printer is refused, never scaled", async () => {
    for (const [printer, message] of [
      [{ model: "B1", model_id: 4096, task: "B1" }, /made for B21_PRO \(300 dpi\), but the connected printer is B1 \(203 dpi\)/],
      [{ printhead_px: 384 }, /591 dots across the print head, but the head of the B21_PRO has 384 \(32\.5 mm\)/],
      [{ model: null, model_id: 9999 }, /model id 9999.*issues\/1/],
      [{ task: null }, /does not know the print protocol.*issues\/1/],
    ]) {
      await connect(printer);
      const { isError, text } = await print();
      assert.ok(isError);
      assert.match(text, message);
    }
    await connect();
    assert.match((await print({ density: 9 })).text, /from 1 to 5, not 9/);
    await plugin.call("label_update", { path: file, change: [{ id: "code", width: 3, height: 3 }] });
    assert.match((await print()).text, /cannot be printed: code: the QR code is too small/);
    nothingMore();
  });

  test("closing the window during a print is unknown", async () => {
    await connect();
    const printing = print();
    await take();
    await plugin.workmux("POST", "/close");
    assert.equal((await printing).json.state, "unknown");
  });
});
