// Label files and drawing, without the server.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";

import { createCanvas, loadImage } from "@napi-rs/canvas";
import jsQR from "jsqr";

import { createFiles } from "../files.mjs";
import { Conflict, createLabels } from "../labels.mjs";
import { MODELS } from "../models.mjs";
import { createRaster } from "../raster.mjs";
import { ITEMS, QR_TEXT, logo } from "./plugin.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "niimbot-labels-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let work;
let labels;
let raster;
beforeEach(() => {
  work = fs.mkdtempSync(path.join(root, "work-"));
  fs.writeFileSync(path.join(work, "logo.png"), logo());
  const files = createFiles({ workDir: work, log: assert.fail });
  labels = createLabels({ files, onChange: () => {} });
  raster = createRaster({ files });
});

const make = (items, properties) => labels.create("a", { by: "bot", items, properties });

async function pixels(label) {
  const { png, width, height, problems } = await raster.render(label);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(await loadImage(png), 0, 0);
  const { data } = ctx.getImageData(0, 0, width, height);
  const black = (x, y) => data[(y * width + x) * 4] === 0;
  const count = (x0, y0, x1, y1) => {
    let n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) n += black(x, y);
    return n;
  };
  return { data, width, height, problems, black, count };
}

describe("drawing", () => {
  test("a 50 × 30 mm label of a B21 Pro has 591 × 354 dots, black and white only, and a QR code that reads", async () => {
    const image = await pixels(make(ITEMS).label);
    assert.deepEqual([image.width, image.height, image.problems], [591, 354, []]);
    assert.ok(image.data.every((value, i) => (i % 4 === 3 ? value === 255 : value === 0 || value === 255)));
    assert.equal(jsQR(image.data, image.width, image.height)?.data, QR_TEXT);
    assert.ok(image.count(24, 189, 165, 330) > 5_000, "the picture is there");
  });

  test("the resolution follows the model", async () => {
    const { width, height } = await raster.render(make([], { model: "B1", width_mm: 50, height_mm: 30 }).label);
    assert.deepEqual([width, height], [400, 240]);
  });

  test("Czech letters have shapes of their own, not the box of a missing one", async () => {
    const shapes = new Set();
    const letters = [..."řžčšůěťňď\u{E000}"];
    for (const [i, text] of letters.entries()) {
      const { label } = labels.create(`letter${i}`, { items: [{ type: "text", text, x: 1, y: 1, width: 10, height: 10 }] });
      shapes.add((await raster.render(label)).png.toString("base64"));
    }
    assert.equal(shapes.size, letters.length);
  });

  for (const rotation of [90, 180, 270]) {
    test(`content turns by ${rotation}° inside its box`, async () => {
      const box = { x: 5, y: 5, width: 20, height: 20, rotation };
      const image = await pixels(make([{ type: "qr", text: QR_TEXT, ...box }]).label);
      assert.equal(jsQR(image.data, image.width, image.height)?.data, QR_TEXT);
      const outside = image.count(0, 0, 591, 354) - image.count(59, 59, 59 + 236, 59 + 236);
      assert.equal(outside, 0);
    });
  }

  test("text turned by 90° runs down its box", async () => {
    const image = await pixels(make([{ type: "text", text: "Down the side", x: 2, y: 2, width: 5, height: 26, rotation: 90 }]).label);
    assert.deepEqual(image.problems, []);
    assert.ok(image.count(24, 200, 83, 331) > 100);
  });

  test("bars and modules are whole dots", async () => {
    const image = await pixels(make([{ type: "barcode", format: "ean13", text: "590123412345", x: 1, y: 1, width: 48, height: 15 }]).label);
    const runs = [];
    for (let x = 0, start = 0; x <= image.width; x++) {
      if (x < image.width && image.black(x, 30) === image.black(start, 30)) continue;
      runs.push(x - start);
      start = x;
    }
    const bars = runs.slice(1, -1); // without the white at both ends
    assert.equal(bars.length, 59);
    const module = Math.min(...bars);
    assert.ok(module >= 2 && bars.every((run) => run % module === 0));
  });

  test("what cannot be read or does not fit is a problem, not a smaller print", async () => {
    const box = { x: 1, y: 1 };
    const { label } = make([
      { id: "small", type: "qr", text: QR_TEXT, ...box, width: 5, height: 5 },
      { id: "narrow", type: "barcode", text: "A long value 1234567890", ...box, width: 15, height: 8 },
      { id: "digits", type: "barcode", format: "ean13", text: "abc", ...box, width: 40, height: 8 },
      { id: "long", type: "text", text: "Too long for this font size", font_size_pt: 30, ...box, width: 20, height: 5 },
      { id: "outside", type: "text", text: "Out", x: 45, y: 1, width: 10, height: 5 },
      { id: "gone", type: "image", path: "nothing.png", ...box, width: 5, height: 5 },
    ]);
    const { problems } = await raster.render(label);
    assert.deepEqual(problems.map(({ id }) => id), ["small", "narrow", "digits", "long", "outside", "gone"]);
    assert.match(problems[0].message, /at least 8\.\d × 8\.\d mm/);
    assert.match(problems[4].message, /outside the label/);
  });

  test("an image that claims a huge size is refused before it is decoded", async () => {
    const bomb = logo();
    bomb.writeUInt32BE(60_000, 16);
    bomb.writeUInt32BE(60_000, 20);
    fs.writeFileSync(path.join(work, "bomb.png"), bomb);
    const { problems } = await raster.render(make([{ type: "image", path: "bomb.png", x: 1, y: 1, width: 5, height: 5 }]).label);
    assert.match(problems[0].message, /60000 × 60000 pixels/);
  });
});

describe("label files", () => {
  test("a new label has the values of the B21 Pro", () => {
    const { label } = make([]);
    const { items, ...properties } = label;
    assert.deepEqual(properties, { format: "workmux-niimbot-label", version: 1, revision: 1, model: "B21_PRO", width_mm: 50, height_mm: 30, label_type: "with_gaps", density: 3 });
    assert.deepEqual(MODELS.B21_PRO, { model: "B21_PRO", dpi: 300, direction: "top", density: { min: 1, max: 5, default: 3 }, label_types: ["with_gaps", "black", "continuous", "transparent"], head_px: 591 });
  });

  test("paths outside /work and symlinks out of it are refused", async () => {
    fs.writeFileSync(path.join(root, "outside.niimlabel.json"), "{}");
    fs.symlinkSync(root, path.join(work, "link"));
    for (const value of ["../outside", "/etc/passwd", "link/outside", "", "a\0b"]) assert.throws(() => labels.load(value), /outside|needs a path/, JSON.stringify(value));
    assert.throws(() => labels.create("link/new", {}), /symlink/);
    const { problems } = await raster.render(make([{ type: "image", path: "/etc/hostname", x: 1, y: 1, width: 5, height: 5 }]).label);
    assert.match(problems[0].message, /outside/);
  });

  test("changes of different items meet, a stale change of the same item does not win", () => {
    const { file, label } = make(ITEMS);
    const [title, code] = label.items;
    labels.change(file, { base: 1, by: "person", items: { title: { ...title, text: "Person" } } });
    const both = labels.change(file, { base: 1, by: "bot", items: { code: { ...code, x: 30 } } }).label;
    assert.deepEqual([both.revision, both.items[0].text, both.items[1].x], [3, "Person", 30]);
    assert.throws(
      () => labels.change(file, { base: 1, by: "bot", items: { title: { ...title, text: "Bot" } } }),
      (err) => err instanceof Conflict && err.ids[0] === "title" && err.label.items[0].text === "Person",
    );
    // Its own earlier change is not in the way of the next one.
    assert.equal(labels.change(file, { base: 1, by: "person", items: { title: null } }).label.items.length, 2);
  });

  test("a file replaced from outside is read again and counts as changed", () => {
    const { file, label } = make(ITEMS);
    fs.writeFileSync(file, JSON.stringify({ ...label, width_mm: 40 }));
    assert.deepEqual([labels.load(file).label.revision, labels.load(file).label.width_mm], [2, 40]);
    assert.throws(() => labels.change(file, { base: 1, by: "bot", items: { title: null } }), Conflict);
  });

  test("a broken file says what is wrong with it", () => {
    const { file, label } = make(ITEMS);
    for (const [content, message] of [
      ["{", /is not a label/],
      [JSON.stringify({ ...label, model: "X9" }), /unknown printer model/],
      [JSON.stringify({ ...label, items: [label.items[0], label.items[0]] }), /two items have the id "title"/],
      [JSON.stringify({ ...label, density: 9 }), /B21_PRO takes 1 to 5/],
    ]) {
      fs.writeFileSync(file, content);
      assert.throws(() => labels.load(file), message);
    }
  });

  test("another model brings its own density and paper", () => {
    const { file } = make([], { density: 5, label_type: "transparent" });
    const { label } = labels.change(file, { by: "bot", properties: { model: "D11" } });
    assert.ok(MODELS.D11.label_types.includes(label.label_type));
    assert.ok(label.density <= MODELS.D11.density.max);
  });

  test("a template is a copy that new labels start from", () => {
    make(ITEMS);
    labels.saveTemplate("a", "shelf", { by: "bot" });
    assert.throws(() => labels.saveTemplate("a", "shelf", { by: "bot" }), /overwrite: true/);
    assert.throws(() => labels.saveTemplate("a", "../b", { by: "bot" }), /plain name/);
    const { label } = labels.create("b", { by: "bot", template: "templates/shelf", items: [{ type: "text", text: "B", x: 1, y: 1, width: 5, height: 5 }] });
    assert.deepEqual(label.items.map(({ id }) => id), ["title", "code", "logo", "text1"]);
    const { labels: all, templates } = labels.list();
    assert.deepEqual([all.length, templates.map((entry) => path.basename(entry.path))], [2, ["shelf.niimlabel.json"]]);
  });
});

test("contract.mjs is the one of craft-common", () => {
  const read = (file) => fs.readFileSync(new URL(file, import.meta.url));
  assert.ok(read("../contract.mjs").equals(read("../../craft-common/gui/contract.mjs")));
});
