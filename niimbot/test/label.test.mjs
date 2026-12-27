// The label document and its picture: real sizes, codes that read back, what does not fit.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { BarcodeFormat, BinaryBitmap, DecodeHintType, HybridBinarizer, MultiFormatReader, RGBLuminanceSource } from "@zxing/library";

import { createStore, editLabel, parseLabel } from "../label.mjs";
import { renderLabel } from "../render.mjs";
import { blackCount, logo, pixels, readQr } from "./plugin.mjs";

let work;
let store;
before(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), "niimbot-label-"));
  store = createStore(work);
  fs.writeFileSync(path.join(work, "logo.png"), logo());
});
after(() => fs.rmSync(work, { recursive: true, force: true }));

const label = (elements, values = {}) => parseLabel({ width: 40, height: 30, elements, ...values });
const draw = async (elements, values, options) => {
  const picture = await renderLabel(label(elements, values), { store, ...options });
  return { ...picture, image: await pixels(picture.png()) };
};

function readBarcode({ data, width, height }) {
  const gray = new Uint8ClampedArray(width * height).map((_, i) => data[i * 4]);
  const reader = new MultiFormatReader();
  reader.setHints(new Map([[DecodeHintType.TRY_HARDER, true]]));
  const result = reader.decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(gray, width, height))));
  return [BarcodeFormat[result.getBarcodeFormat()], result.getText()];
}

describe("picture", () => {
  test("has the size of the label at the printer's resolution, black and white only", async () => {
    const picture = await draw([{ type: "text", text: "Žluťoučký kůň", x: 1, y: 1, w: 38, h: 12 }]);
    assert.deepEqual([picture.width, picture.height], [472, 354]);
    const png = picture.png();
    assert.deepEqual([png[24], png[25]], [1, 0], "one bit, gray");
    assert.equal(png.readUInt32BE(41), 11811, "300 dpi in pixels per metre");
    assert.ok(blackCount(picture.image) > 1000);
    assert.deepEqual([picture.warnings, picture.errors], [[], []]);
  });

  test("Czech letters have their accents", async () => {
    const hashOf = async (text) => (await draw([{ type: "text", text, x: 1, y: 1, w: 38, h: 12, size: 20 }])).hash;
    const missing = await hashOf("\u{10FFFD}");
    for (const [accented, plain] of [..."ěščřžýáíéůúťďňŽ"].map((c) => [c, c.normalize("NFD")[0]])) {
      const hash = await hashOf(accented);
      assert.notEqual(hash, await hashOf(plain), accented);
      assert.notEqual(hash, missing, accented);
    }
  });

  for (const rotation of [0, 90, 180, 270]) {
    test(`a QR code turned by ${rotation} reads back`, async () => {
      const { image } = await draw([{ type: "qr", data: "https://example.com/štítek", x: 5, y: 5, w: 20, h: 20, rotation }]);
      assert.equal(readQr(image), "https://example.com/štítek");
    });
  }

  for (const [format, data, name, text = data] of [["code128", "NIIM-42", "CODE_128"], ["ean13", "590123412345", "EAN_13", "5901234123457"], ["ean8", "9638507", "EAN_8", "96385074"], ["code39", "AB12", "CODE_39"], ["itf14", "1540014128876", "ITF", "15400141288763"]]) {
    test(`a ${format} barcode reads back`, async () => {
      const { image } = await draw([{ type: "barcode", format, data, x: 1, y: 5, w: 38, h: 15 }]);
      assert.deepEqual(readBarcode(image), [name, text]);
    });
  }

  test("an image keeps its proportions, dithering makes gray of dots", async () => {
    const { image } = await draw([{ type: "image", path: "logo.png", x: 0, y: 0, w: 40, h: 30 }]);
    const black = blackCount(image);
    assert.ok(Math.abs(black - (354 * 354) / 2) < 354 * 2, String(black));
    const { createCanvas } = await import("@napi-rs/canvas");
    const canvas = createCanvas(50, 50);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#808080";
    ctx.fillRect(0, 0, 50, 50);
    fs.writeFileSync(path.join(work, "gray.png"), canvas.toBuffer("image/png"));
    const gray = await draw([{ type: "image", path: "gray.png", mode: "dither", x: 0, y: 0, w: 20, h: 20 }]);
    const share = blackCount(gray.image) / (236 * 236);
    assert.ok(share > 0.4 && share < 0.6, String(share));
  });

  test("a label wider than the head of a B21 Pro is cut to 576 px in the middle, with a warning when that loses something", async () => {
    const framed = await draw([{ type: "rect", x: 0, y: 0, w: 50, h: 30 }], { width: 50 });
    assert.equal(framed.width, 591);
    assert.match(framed.warnings[0], /print head is 48\.77 mm wide/);
    const printed = await pixels(framed.printPng());
    assert.deepEqual([printed.width, printed.height], [576, 354]);
    const row = (image, y) => Array.from({ length: image.width }, (_, x) => image.data[(y * image.width + x) * 4]);
    assert.deepEqual(row(printed, 0), row(framed.image, 0).slice(7, 583), "the preview shows the same pixels");
    assert.deepEqual(row(framed.image, 0).slice(0, 7), Array(7).fill(255), "and white where nothing is printed");
    const inside = await draw([{ type: "rect", x: 2, y: 2, w: 46, h: 26 }], { width: 50 });
    assert.deepEqual(inside.warnings, []);
  });

  test("a printer that takes the label sideways cuts its height", async () => {
    const { printPng } = await draw([], {}, { target: { dpi: 203, headPx: 96, direction: "left" } });
    const { width, height } = await pixels(printPng());
    assert.deepEqual([width, height], [320, 96]);
  });

  test("names what cannot be drawn, and draws the rest", async () => {
    const { errors, warnings, image } = await draw([
      { type: "qr", data: "https://example.com", x: 0, y: 0, w: 4, h: 4 },
      { type: "qr", data: "", x: 0, y: 0, w: 14, h: 14 },
      { type: "barcode", format: "ean13", data: "12", x: 0, y: 0, w: 30, h: 10 },
      { type: "barcode", data: "a long text for a barcode", x: 0, y: 0, w: 10, h: 10 },
      { type: "image", path: "none.png", x: 0, y: 0, w: 10, h: 10 },
      { type: "text", text: "too long for its box", size: 30, x: 30, y: 25, w: 12, h: 4 },
    ]);
    assert.deepEqual(errors.map((e) => e.id), ["qr1", "qr2", "barcode1", "barcode2", "image1"]);
    assert.match(errors[0].message, /at least 6 × 6 mm/);
    assert.match(warnings.join(), /text1: reaches over the edge.*text1: the text does not fit/);
    assert.ok(blackCount(image) > 0);
  });

  test("refuses a picture that is none, and one that is too large", async () => {
    fs.writeFileSync(path.join(work, "text.png"), "no picture");
    const header = Buffer.from(logo());
    header.writeUInt32BE(100_000, 16);
    header.writeUInt32BE(100_000, 20);
    fs.writeFileSync(path.join(work, "huge.png"), header);
    const { errors } = await draw(["text.png", "huge.png"].map((file) => ({ type: "image", path: file, x: 0, y: 0, w: 10, h: 10 })));
    assert.match(errors[0].message, /not a PNG, JPEG or WebP/);
    assert.match(errors[1].message, /too large/);
  });
});

describe("document", () => {
  test("fills in ids and defaults, and says what is wrong and where", () => {
    const { elements, dpi } = label([{ type: "text", text: "a", x: 0, y: 0, w: 5, h: 5 }, { type: "text", id: "text1", text: "b", x: 0, y: 0, w: 5, h: 5 }]);
    assert.deepEqual([elements.map((e) => e.id), elements[0].font, dpi], [["text2", "text1"], "sans", 300]);
    assert.throws(() => label([{ type: "qr", x: 0, y: 0, w: 5, h: 5 }]), /elements\[0\]\.data: Required/);
    assert.throws(() => label([], { width: 500 }), /width: /);
    assert.throws(() => label([{ type: "line", id: "a", x: 0, y: 0, w: 5, h: 5 }, { type: "line", id: "a", x: 0, y: 0, w: 5, h: 5 }]), /two elements have the id "a"/);
    assert.throws(() => label(Array.from({ length: 101 }, () => ({ type: "line", x: 0, y: 0, w: 5, h: 5 }))), /elements: /);
  });

  test("an edit leaves alone what it does not name", () => {
    const before = label([{ type: "text", text: "a", x: 0, y: 0, w: 5, h: 5, bold: true }, { type: "line", x: 0, y: 0, w: 5, h: 0.5 }]);
    const after = editLabel(before, { height: 20, change: [{ id: "text1", text: "b" }], remove: ["line1"], add: [{ type: "line", x: 1, y: 1, w: 2, h: 0.5 }] });
    assert.deepEqual([after.width, after.height, after.elements.map((e) => e.id)], [40, 20, ["text1", "line1"]]);
    assert.deepEqual([after.elements[0].text, after.elements[0].bold], ["b", true]);
    assert.throws(() => editLabel(before, { change: [{ id: "nope", x: 1 }] }), /no element nope; it has: text1, line1/);
  });

  test("a stale revision writes nothing", () => {
    const { revision } = store.write("a", label([]), null);
    const { path: file } = store.write("a", label([], { height: 20 }), revision);
    assert.throws(() => store.write("a", label([], { height: 10 }), revision), /changed in the meantime/);
    assert.throws(() => store.write("a", label([]), null), /already exists/);
    assert.equal(store.read(file).label.height, 20);
    assert.deepEqual(fs.readdirSync(work).filter((name) => name.endsWith(".tmp")), []);
  });
});
