// The only renderer of labels: the preview for the bot, the picture in the window and what goes to the printer are the
// same black and white pixels at the printer's resolution.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";

import { GlobalFonts, createCanvas, loadImage } from "@napi-rs/canvas";
import { imageSize } from "image-size";
import JsBarcode from "jsbarcode";
import qrcode from "qrcode-generator";

import { IMAGE_TYPES, ToolError } from "./label.mjs";

const require = createRequire(import.meta.url);
const FONT_DIR = path.join(path.dirname(require.resolve("dejavu-fonts-ttf/package.json")), "ttf");
const FONT_FILES = { sans: "DejaVuSans", condensed: "DejaVuSansCondensed", serif: "DejaVuSerif", mono: "DejaVuSansMono" };
for (const [font, file] of Object.entries(FONT_FILES)) {
  GlobalFonts.registerFromPath(path.join(FONT_DIR, `${file}.ttf`), `label-${font}`);
  GlobalFonts.registerFromPath(path.join(FONT_DIR, `${file}-Bold.ttf`), `label-${font}-bold`);
}

// Width of the print head of the common printers of a resolution: B21 Pro (300 dpi), B21 and B1 (203 dpi).
const HEAD_PX = { 300: 576, 203: 384 };
const MM_PER_INCH = 25.4;
const MAX_IMAGE_FILE = 20 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;
const QR_QUIET = 4; // modules of white around a code, inside its box
const BARCODE_QUIET = 10;
const MIN_MODULE_PX = 2;
const SMALL_QR_MODULE_MM = 0.25; // phones have trouble below this
const SMALL_BARCODE_MODULE_MM = 0.19;
const BLACK_BELOW = 128;
const BARCODE_NAMES = { code128: "CODE128", code39: "CODE39", ean13: "EAN13", ean8: "EAN8", upc: "UPC", itf14: "ITF14" };

/** What a label is drawn for when no printer is connected. `direction`: the edge of the label that goes along the head. */
export const defaultTarget = (label) => ({ dpi: label.dpi, headPx: HEAD_PX[label.dpi], direction: "top" });

export const toPx = (mm, dpi) => Math.round((mm / MM_PER_INCH) * dpi);
const toMm = (px, dpi) => (px / dpi) * MM_PER_INCH;
const round = (value) => Math.round(value * 100) / 100;

function setFont(ctx, { font, bold }, size) {
  ctx.font = `${size}px label-${font}${bold ? "-bold" : ""}`;
}

// Lines of `text` at most `width` wide. A word that is wider is cut, or gives null with `keepWords`.
function wrap(ctx, text, width, keepWords) {
  const fits = (s) => ctx.measureText(s).width <= width;
  const lines = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const longer = line ? `${line} ${word}` : word;
      if (fits(longer)) {
        line = longer;
        continue;
      }
      if (line) lines.push(line);
      line = word;
      if (fits(word)) continue;
      if (keepWords) return null;
      line = "";
      for (const char of word) {
        if (line && !fits(line + char)) {
          lines.push(line);
          line = "";
        }
        line += char;
      }
    }
    lines.push(line);
  }
  return lines;
}

function layoutText(ctx, element, width, height, dpi) {
  const at = (size, keepWords) => {
    setFont(ctx, element, size);
    const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } = ctx.measureText("Hg");
    const lines = wrap(ctx, element.text, width, keepWords);
    return { size, lines, ascent, lineHeight: ascent + descent, fits: lines !== null && lines.length * (ascent + descent) <= height + 1 };
  };
  if (element.size !== null) return at((element.size / 72) * dpi, false);
  let [low, high] = [4, Math.max(4, Math.ceil(height))];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (at(middle, true).fits) low = middle;
    else high = middle - 1;
  }
  const best = at(low, true);
  return best.lines ? best : at(low, false);
}

function drawText(ctx, element, width, height, { dpi, warn }) {
  const { lines, ascent, lineHeight, fits } = layoutText(ctx, element, width, height, dpi);
  if (!fits) warn("the text does not fit into its box; enlarge the box, shorten the text or make it smaller");
  const free = Math.max(0, height - lines.length * lineHeight);
  const top = { top: 0, middle: free / 2, bottom: free }[element.valign];
  const x = { left: 0, center: width / 2, right: width }[element.align];
  ctx.textAlign = element.align;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  lines.forEach((line, i) => ctx.fillText(line, x, top + i * lineHeight + ascent));
  ctx.restore();
}

function drawQr(ctx, element, width, height, { dpi, warn }) {
  if (!element.data) throw new ToolError("the QR code has no data");
  const qr = qrcode(0, element.ecc);
  qr.addData(Buffer.from(element.data, "utf8").toString("latin1"), "Byte");
  try {
    qr.make();
  } catch {
    throw new ToolError("the data is too long for a QR code; shorten it or lower ecc");
  }
  const count = qr.getModuleCount();
  const modules = count + 2 * QR_QUIET;
  const module = Math.floor(Math.min(width, height) / modules);
  if (module < MIN_MODULE_PX) throw new ToolError(`the box is too small for this QR code: it needs at least ${Math.ceil(toMm(modules * MIN_MODULE_PX, dpi))} × ${Math.ceil(toMm(modules * MIN_MODULE_PX, dpi))} mm`);
  if (toMm(module, dpi) < SMALL_QR_MODULE_MM) warn(`the QR code is small (${round(toMm(module, dpi))} mm per square), phones may not read it; enlarge the box or shorten the data`);
  const left = Math.floor((width - count * module) / 2);
  const top = Math.floor((height - count * module) / 2);
  for (let row = 0; row < count; row++) for (let col = 0; col < count; col++) if (qr.isDark(row, col)) ctx.fillRect(left + col * module, top + row * module, module, module);
}

function drawBarcode(ctx, element, width, height, { dpi, warn }) {
  const target = {};
  let valid = element.data !== "";
  if (valid) {
    try {
      JsBarcode(target, element.data, { format: BARCODE_NAMES[element.format], flat: true, valid: (ok) => (valid = ok) });
    } catch {
      valid = false;
    }
  }
  if (!valid) throw new ToolError(`${JSON.stringify(element.data)} is not valid data for a ${element.format} barcode`);
  const bars = target.encodings.map((part) => part.data).join("");
  const text = target.encodings.map((part) => part.text ?? "").join("");
  const modules = bars.length + 2 * BARCODE_QUIET;
  const module = Math.floor(width / modules);
  if (module < MIN_MODULE_PX) throw new ToolError(`the box is too narrow for this barcode: it needs at least ${Math.ceil(toMm(modules * MIN_MODULE_PX, dpi))} mm`);
  if (toMm(module, dpi) < SMALL_BARCODE_MODULE_MM) warn(`the bars are narrow (${round(toMm(module, dpi))} mm), some readers may fail; widen the box or shorten the data`);
  const textSize = element.show_text ? Math.min(Math.round(height * 0.25), toPx(3.5, dpi)) : 0;
  const barHeight = height - Math.round(textSize * 1.15);
  const left = Math.floor((width - bars.length * module) / 2);
  for (let i = 0; i < bars.length; i++) if (bars[i] === "1") ctx.fillRect(left + i * module, 0, module, barHeight);
  if (textSize) {
    setFont(ctx, { font: "sans", bold: false }, textSize);
    ctx.textAlign = "center";
    ctx.fillText(text, width / 2, height - textSize * 0.12, width);
  }
}

// Black and white by a threshold, or by Floyd-Steinberg dithering; what is left white stays transparent.
function blackAndWhite({ data, width, height }, { mode, threshold }) {
  const gray = new Float32Array(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  for (let i = 0; i < gray.length; i++) {
    const black = gray[i] < threshold;
    data.fill(0, i * 4, i * 4 + 3);
    data[i * 4 + 3] = black ? 255 : 0;
    if (mode !== "dither") continue;
    const error = gray[i] - (black ? 0 : 255);
    const x = i % width;
    if (x + 1 < width) gray[i + 1] += (error * 7) / 16;
    if (x > 0) gray[i + width - 1] += (error * 3) / 16;
    gray[i + width] += (error * 5) / 16;
    if (x + 1 < width) gray[i + width + 1] += error / 16;
  }
}

async function drawImage(ctx, element, width, height, { store }) {
  const file = store.existingFile(element.path, "image", MAX_IMAGE_FILE);
  const bytes = fs.readFileSync(file);
  let size;
  try {
    size = imageSize(bytes);
  } catch {}
  if (!IMAGE_TYPES.includes(size?.type)) throw new ToolError(`${file} is not a PNG, JPEG or WebP image`);
  if (size.width * size.height > MAX_IMAGE_PIXELS) throw new ToolError(`${file} is too large (${size.width} × ${size.height} px); the limit is ${MAX_IMAGE_PIXELS / 1e6} million pixels`);
  let image;
  try {
    image = await loadImage(bytes);
  } catch (err) {
    throw new ToolError(`${file} cannot be read: ${err.message}`);
  }
  const scale = Math.min(width / image.width, height / image.height);
  const [w, h] = element.stretch ? [width, height] : [image.width, image.height].map((side) => Math.max(1, Math.round(side * scale)));
  const canvas = createCanvas(w, h);
  const own = canvas.getContext("2d");
  own.fillStyle = "#fff";
  own.fillRect(0, 0, w, h);
  own.imageSmoothingQuality = "high";
  own.drawImage(image, 0, 0, w, h);
  const pixels = own.getImageData(0, 0, w, h);
  blackAndWhite(pixels, element);
  own.putImageData(pixels, 0, 0);
  ctx.drawImage(canvas, Math.floor((width - w) / 2), Math.floor((height - h) / 2));
}

function drawRect(ctx, element, width, height, { dpi }) {
  const stroke = Math.max(1, toPx(element.stroke, dpi));
  if (element.fill || 2 * stroke >= Math.min(width, height)) return ctx.fillRect(0, 0, width, height);
  ctx.fillRect(0, 0, width, stroke);
  ctx.fillRect(0, height - stroke, width, stroke);
  ctx.fillRect(0, 0, stroke, height);
  ctx.fillRect(width - stroke, 0, stroke, height);
}

const DRAW = { text: drawText, qr: drawQr, barcode: drawBarcode, image: drawImage, line: (ctx, _element, width, height) => ctx.fillRect(0, 0, width, height), rect: drawRect };

// The content of an element is drawn from 0,0 and turned into its box by whole pixels, so that codes stay sharp.
const TURN = {
  0: (x, y) => [1, 0, 0, 1, x, y],
  90: (x, y, w) => [0, 1, -1, 0, x + w, y],
  180: (x, y, w, h) => [-1, 0, 0, -1, x + w, y + h],
  270: (x, y, _w, h) => [0, -1, 1, 0, x, y + h],
};

function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}

/** PNG with one bit per pixel and the resolution, so that programs show the label in its real size. */
function encodePng({ width, height, black, dpi }) {
  const stride = Math.ceil(width / 8) + 1; // the first byte of a row is its filter
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (!black[y * width + x]) rows[y * stride + 1 + (x >> 3)] |= 0x80 >> (x & 7);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([1, 0, 0, 0, 0], 8);
  const resolution = Buffer.alloc(9);
  resolution.writeUInt32BE(Math.round((dpi / MM_PER_INCH) * 1000), 0);
  resolution.writeUInt32BE(Math.round((dpi / MM_PER_INCH) * 1000), 4);
  resolution[8] = 1;
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("pHYs", resolution), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * Draws `label` for `target`. `errors` names the elements that could not be drawn (a code that does not fit, a missing
 * image): such a label is shown, but never printed. The part of a label wider than the print head stays white, as on paper.
 */
export async function renderLabel(label, { store, target = defaultTarget(label) }) {
  const { dpi, headPx, direction } = target;
  const [width, height] = [toPx(label.width, dpi), toPx(label.height, dpi)];
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#000";
  ctx.imageSmoothingEnabled = false;
  const warnings = [];
  const errors = [];

  for (const element of label.elements) {
    const [x, y] = [toPx(element.x, dpi), toPx(element.y, dpi)];
    const [w, h] = [Math.max(1, toPx(element.x + element.w, dpi) - x), Math.max(1, toPx(element.y + element.h, dpi) - y)];
    if (x < -1 || y < -1 || x + w > width + 1 || y + h > height + 1) warnings.push(`${element.id}: reaches over the edge of the label`);
    const turned = element.rotation % 180 !== 0;
    ctx.save();
    ctx.setTransform(...TURN[element.rotation](x, y, w, h));
    try {
      await DRAW[element.type](ctx, element, turned ? h : w, turned ? w : h, { dpi, store, warn: (text) => warnings.push(`${element.id}: ${text}`) });
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      errors.push({ id: element.id, message: err.message });
    }
    ctx.restore();
  }

  const { data } = ctx.getImageData(0, 0, width, height);
  const black = new Uint8Array(width * height);
  for (let i = 0; i < black.length; i++) black[i] = data[i * 4] < BLACK_BELOW ? 1 : 0;

  const across = direction === "left" ? height : width;
  const cut = Math.max(0, across - headPx);
  const from = Math.floor(cut / 2);
  let lost = false;
  if (cut) {
    for (let i = 0; i < black.length; i++) {
      const position = direction === "left" ? Math.floor(i / width) : i % width;
      if (position >= from && position < from + headPx) continue;
      lost ||= black[i] === 1;
      black[i] = 0;
    }
    if (lost) warnings.push(`the print head is ${round(toMm(headPx, dpi))} mm wide, the label ${round(toMm(across, dpi))} mm: what is closer than ${round(toMm(cut - from, dpi))} mm to its edges is cut off`);
  }

  // What goes to the printer: only the part under the head.
  function printed() {
    if (!cut) return { width, height, black, dpi };
    if (direction === "left") return { width, height: headPx, black: black.subarray(from * width, (from + headPx) * width), dpi };
    const part = new Uint8Array(headPx * height);
    for (let y = 0; y < height; y++) part.set(black.subarray(y * width + from, y * width + from + headPx), y * headPx);
    return { width: headPx, height, black: part, dpi };
  }

  return {
    width,
    height,
    dpi,
    warnings,
    errors,
    png: () => encodePng({ width, height, black, dpi }),
    printPng: () => encodePng(printed()),
    hash: createHash("sha256").update(`${width}x${height} `).update(black).digest("hex"),
  };
}

export const errorText = (errors) => errors.map(({ id, message }) => `${id}: ${message}`).join("; ");
