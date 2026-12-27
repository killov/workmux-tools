// The tools of the bot, and the window's API next to them: who may do what, and that both work on the same files.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { WebSocket } from "ws";

import { EDITOR, VIEWER, blackCount, logo, pixels, readQr, startPlugin, waitFor } from "./plugin.mjs";

const HUMAN_CHANGED = "workmux/human-changed";
const ELEMENTS = [
  { type: "text", text: "Žluťoučký kůň", x: 1, y: 1, w: 38, h: 8 },
  { type: "qr", data: "https://example.com", x: 1, y: 11, w: 17, h: 17 },
  { type: "image", path: "/work/logo.png", x: 21, y: 11, w: 17, h: 17 },
];

let plugin;
let outside;
const inWork = (name) => path.join(plugin.work, name);
const elements = () => ELEMENTS.map((e) => (e.path ? { ...e, path: inWork("logo.png") } : e));
const create = (name, values = {}) => plugin.call("label_create", { path: name, width: 40, height: 30, elements: elements(), ...values });

before(async () => {
  plugin = await startPlugin();
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "niimbot-outside-"));
  fs.writeFileSync(path.join(outside, "secret.png"), logo());
  fs.writeFileSync(inWork("logo.png"), logo());
  fs.symlinkSync(outside, inWork("way-out"));
  fs.symlinkSync(path.join(outside, "new.niimbot.json"), inWork("dangling.niimbot.json"));
  await plugin.workmux("/open");
});
after(async () => {
  await plugin.stop();
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("labels of the bot", () => {
  test("text, a QR code and an image in millimetres, and a preview PNG", async () => {
    const label = await create("shelf");
    assert.equal(label.path, inWork("shelf.niimbot.json"));
    assert.deepEqual(label.warnings, []);
    const { preview, width_px, height_px } = await plugin.call("label_preview", { path: "shelf" });
    assert.equal(preview, inWork("shelf.preview.png"));
    const image = await pixels(fs.readFileSync(preview));
    assert.deepEqual([image.width, image.height, width_px, height_px], [472, 354, 472, 354]);
    assert.ok(image.data.every((value) => value === 0 || value === 255), "black and white");
    assert.equal(readQr(image), "https://example.com");
    assert.ok(blackCount(image) > 20_000, "the logo is there");
  });

  test("an update changes, adds and removes elements", async () => {
    await create("update");
    await plugin.call("label_update", { path: "update", height: 40, density: 4, change: [{ id: "text1", text: "Nový" }], remove: ["image1"], add: [{ type: "barcode", data: "A-1", x: 2, y: 29, w: 36, h: 10 }] });
    const label = await plugin.call("label_get", { path: "update" });
    assert.deepEqual([label.height, label.density, label.elements.map((e) => e.id)], [40, 4, ["text1", "qr1", "barcode1"]]);
    assert.equal(label.elements[0].text, "Nový");
  });

  test("a label that cannot be printed is not saved, an existing one not replaced unasked", async () => {
    assert.match(await plugin.refusal("label_create", { path: "small", width: 40, height: 30, elements: [{ type: "qr", data: "https://example.com", x: 1, y: 1, w: 3, h: 3 }] }), /Nothing was saved.*qr1: the box is too small/);
    assert.equal(fs.existsSync(inWork("small.niimbot.json")), false);
    await create("once");
    await assert.rejects(create("once"), /already exists/);
    await create("once", { overwrite: true });
  });

  test("a template becomes a label with another text", async () => {
    await create("base");
    assert.equal((await plugin.call("template_save", { path: "base", name: "box" })).template, inWork("templates/box.niimbot.json"));
    await plugin.call("template_use", { template: "box", path: "box-7", change: [{ id: "text1", text: "Box 7" }] });
    assert.equal((await plugin.call("label_get", { path: "box-7" })).elements[0].text, "Box 7");
    const { labels, templates } = await plugin.call("label_list");
    assert.deepEqual(templates.map((t) => t.name), ["templates/box"]);
    assert.ok(labels.some((l) => l.name === "box-7"));
  });

  test("template_use takes the label its path names, not a template of the same name", async () => {
    await create("twin");
    await plugin.call("template_save", { path: "twin", name: "twin" });
    await plugin.call("label_update", { path: "twin", change: [{ id: "text1", text: "Newer" }] });
    const textFrom = async (template, path) => {
      await plugin.call("template_use", { template, path });
      return (await plugin.call("label_get", { path })).elements[0].text;
    };
    assert.equal(await textFrom(inWork("twin"), "twin-1"), "Newer");
    assert.notEqual(await textFrom("twin", "twin-2"), "Newer");
    assert.notEqual(await textFrom("templates/twin", "twin-3"), "Newer");
  });

  test("no path leads out of /work", async () => {
    const image = (file) => plugin.refusal("label_create", { path: "leak", width: 40, height: 30, elements: [{ type: "image", path: file, x: 0, y: 0, w: 10, h: 10 }] });
    assert.match(await image("/etc/passwd"), /outside/);
    assert.match(await image("way-out/secret.png"), /symlink/);
    assert.match(await plugin.refusal("label_get", { path: "../x" }), /outside/);
    assert.match(await plugin.refusal("label_create", { path: "way-out/x", width: 40, height: 30, elements: [] }), /symlink/);
    assert.match(await plugin.refusal("label_create", { path: "dangling", width: 40, height: 30, elements: [], overwrite: true }), /symlink/);
    await create("inside");
    assert.match(await plugin.refusal("label_preview", { path: "inside", output: "way-out/x.png" }), /symlink/);
    assert.match(await plugin.refusal("label_preview", { path: "inside", output: "logo.txt" }), /must end with \.png/);
    assert.deepEqual(fs.readdirSync(outside), ["secret.png"]);
  });
});

describe("window", () => {
  test("answers only with the token, on both ports", async () => {
    for (const headers of [{}, { "x-workmux-ui-token": "wrong", "x-workmux-ui-role": "control" }]) {
      for (const route of ["", "/open", "/close"]) assert.equal((await plugin.workmux(route, { headers })).status, 401);
      for (const route of ["", "app.js", "api/labels", "api/label?path=shelf"]) assert.equal((await plugin.get(route, headers)).status, 401);
      assert.equal((await plugin.post("api/label", {}, headers)).status, 401);
      const status = await new Promise((resolve) => new WebSocket(new URL("ws", plugin.windowUrl.replace("http", "ws")), { headers }).on("unexpected-response", (_req, res) => resolve(res.statusCode)).on("error", () => {}));
      assert.equal(status, 401);
    }
  });

  test("the page loads under its policy; the simulator is not there unasked", async () => {
    const res = await plugin.get("");
    assert.match(res.headers.get("content-security-policy"), /default-src 'self'.*worker-src blob:/);
    assert.match(await res.text(), /<title>Niimbot labels/);
    for (const file of ["app.js", "printer.js", "style.css", "niimbluelib.js"]) assert.equal((await plugin.get(file)).status, 200, file);
    for (const file of ["simulator.js", "server.mjs", "%2e%2e/server.mjs"]) assert.equal((await plugin.get(file)).status, 404, file);
  });

  test("a person's change reaches the bot, once with a message", async () => {
    await create("shared");
    await plugin.raw("label_list");
    const { label, revision, path: file } = await (await plugin.get("api/label?path=shared")).json();
    label.elements[0].text = "Od člověka";
    const res = await plugin.post("api/label", { path: file, label, revision });
    assert.equal(res.status, 200);
    const result = await plugin.raw("label_get", { path: "shared" });
    assert.match(result.content[0].text, /Od člověka/);
    assert.match(result._meta[HUMAN_CHANGED].summary, /shared\.niimbot\.json/);
    assert.equal((await plugin.raw("label_get", { path: "shared" }))._meta, undefined);
    const state = await (await plugin.workmux()).json();
    const entry = state.files.find((f) => f.path === "shared.niimbot.json");
    assert.deepEqual([state.state, state.webSocketPaths, state.humanChangedAt], ["open", ["/ws"], entry.humanChangedAt]);
    assert.equal(state.files.find((f) => f.path === "logo.png").humanChangedAt, undefined);
  });

  test("the bot's change reaches the window, and a save over it is refused", async () => {
    await create("both");
    const page = await plugin.page({ printer: null });
    const old = await (await plugin.get("api/label?path=both")).json();
    page.messages.length = 0;
    const { revision } = await plugin.call("label_update", { path: "both", height: 20 });
    const { labels } = await page.got("labels");
    assert.equal(labels.find((l) => l.name === "both").revision, revision);
    const res = await plugin.post("api/label", { path: old.path, label: old.label, revision: old.revision });
    assert.equal(res.status, 409);
    assert.equal((await plugin.call("label_get", { path: "both" })).height, 20);
    page.messages.length = 0;
    fs.copyFileSync(inWork("both.niimbot.json"), inWork("uploaded.niimbot.json"));
    assert.ok((await page.got("labels")).labels.some((l) => l.name === "uploaded"), "a file from outside is found too");
    page.send({ type: "state", page: "page-1", printer: null, unsaved: inWork("both.niimbot.json") });
    const note = await waitFor(async () => (await plugin.raw("label_get", { path: "both" })).content[1]?.text, "the note");
    assert.match(note, /editing .*both\.niimbot\.json.*not saved/);
    page.ws.close();
  });

  test("who only watches reads, and changes nothing", async () => {
    await create("watched");
    const before = await (await plugin.get("api/label?path=watched", VIEWER)).json();
    assert.equal((await plugin.get("api/picture?path=watched", VIEWER)).status, 200);
    const files = fs.readdirSync(plugin.work, { recursive: true }).sort();
    for (const [route, body] of [["api/label", { path: "watched", label: { ...before.label, height: 10 }, revision: before.revision }], ["api/label", { path: "new", label: before.label, revision: null }], ["api/print", { path: "watched", page: "page-1" }], ["api/picture", { label: before.label }], ["api/image?name=x", {}]]) {
      assert.equal((await plugin.post(route, body, VIEWER)).status, 403, route);
    }
    assert.equal((await plugin.post("api/label", {}, { "x-workmux-ui-token": EDITOR["x-workmux-ui-token"] })).status, 403, "no role is no right");
    assert.deepEqual(fs.readdirSync(plugin.work, { recursive: true }).sort(), files);
    assert.equal((await plugin.call("label_get", { path: "watched" })).revision, before.revision);
    const page = await plugin.page({ id: "viewer", headers: VIEWER });
    assert.equal((await page.got("error")).status, 403, "its printer is not taken");
    assert.match(await plugin.refusal("print", { path: "watched", confirm: true }), /only for people who may watch/);
    page.ws.close();
  });

  test("takes an uploaded image and nothing else", async () => {
    const upload = (name, type, body) => fetch(new URL(`api/image?name=${encodeURIComponent(name)}`, plugin.windowUrl), { method: "POST", headers: { ...EDITOR, "content-type": type }, body });
    const first = await (await upload("../../My logo.png", "image/png", logo())).json();
    const second = await (await upload("../../My logo.png", "image/png", logo())).json();
    assert.deepEqual([first.path, second.path], [inWork("images/My-logo.png"), inWork("images/My-logo-2.png")]);
    assert.equal((await upload("a.html", "text/html", "<p>")).status, 415);
    assert.equal((await plugin.post("api/label", {}, { ...EDITOR, "content-type": "text/plain" })).status, 415);
  });
});

test("an unknown MCP session is 404, and SIGTERM ends the plugin", async () => {
  const other = await startPlugin();
  const res = await fetch(other.mcpUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": "nope" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(res.status, 404);
  await other.workmux("/open");
  await other.page();
  const start = Date.now();
  await other.stop();
  assert.ok(Date.now() - start < 3_000);
  assert.doesNotMatch(other.logs(), /window-token/);
});
