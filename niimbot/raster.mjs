// The label as a PNG on the server: previews and exactly what goes to the printer.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GlobalFonts, createCanvas, loadImage } from "@napi-rs/canvas";
import bwip from "bwip-js/generic";

import { ToolError } from "./files.mjs";
import { MODELS } from "./models.mjs";
import { createRenderer } from "./render.mjs";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_KEPT_PX = 2_000; // longer side of an image after decoding, more than a print head has dots
const MAX_CACHED = 8;

const FONTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "node_modules/dejavu-fonts-ttf/ttf");
/** File name -> file of the fonts, the page loads the same ones. */
export const FONT_FILES = { "DejaVuSans.ttf": path.join(FONTS, "DejaVuSans.ttf"), "DejaVuSans-Bold.ttf": path.join(FONTS, "DejaVuSans-Bold.ttf") };
GlobalFonts.registerFromPath(FONT_FILES["DejaVuSans.ttf"], "Label Sans");
GlobalFonts.registerFromPath(FONT_FILES["DejaVuSans-Bold.ttf"], "Label Sans Bold");

// Width and height from the header, null for anything but PNG, JPEG, GIF and WebP. Read before the image is decoded:
// a small file can claim a size that would take all the memory.
function imageSize(data) {
  if (data.length < 30) return null;
  if (data.readUInt32BE(0) === 0x89504e47) return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  if (data.toString("latin1", 0, 4) === "GIF8") return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") {
    const kind = data.toString("latin1", 12, 16);
    if (kind === "VP8X") return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 };
    if (kind === "VP8L") return { width: (data.readUInt32LE(21) & 0x3fff) + 1, height: ((data.readUInt32LE(21) >>> 14) & 0x3fff) + 1 };
    return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
  }
  if (data.readUInt16BE(0) !== 0xffd8) return null;
  for (let at = 2; at + 9 < data.length && data[at] === 0xff; at += 2 + data.readUInt16BE(at + 2)) {
    const marker = data[at + 1];
    const startOfFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (startOfFrame) return { width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) };
  }
  return null;
}

/** Decodes an image into a canvas of at most MAX_KEPT_PX, or says why it cannot be used. */
export async function decodeImage(data, name) {
  if (data.length > MAX_IMAGE_BYTES) throw new ToolError(`The image ${name} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB; make it smaller`);
  const size = imageSize(data);
  if (!size) throw new ToolError(`${name} is not a PNG, JPEG, WebP or GIF image`);
  if (size.width * size.height > MAX_IMAGE_PIXELS) throw new ToolError(`The image ${name} has ${size.width} × ${size.height} pixels, more than ${MAX_IMAGE_PIXELS / 1e6} million; make it smaller`);
  try {
    const image = await loadImage(data);
    const scale = Math.min(1, MAX_KEPT_PX / Math.max(image.width, image.height));
    const [width, height] = [image.width, image.height].map((px) => Math.max(1, Math.round(px * scale)));
    const source = createCanvas(width, height);
    const ctx = source.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, width, height);
    return { source, width, height };
  } catch (err) {
    throw new ToolError(`The image ${name} cannot be decoded: ${err.message}`);
  }
}

export function createRaster({ files }) {
  const draw = createRenderer({ encode: bwip.raw, createCanvas });
  const decoded = new Map(); // file -> { stamp, image }

  async function load(value) {
    const file = files.existingFile(value, "The image");
    const { mtimeMs, size } = fs.statSync(file);
    if (size > MAX_IMAGE_BYTES) throw new ToolError(`The image ${file} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB; make it smaller`);
    const stamp = `${mtimeMs}:${size}`;
    if (decoded.get(file)?.stamp !== stamp) {
      const image = await decodeImage(fs.readFileSync(file), file);
      decoded.set(file, { stamp, image });
      if (decoded.size > MAX_CACHED) decoded.delete(decoded.keys().next().value);
      return image;
    }
    return decoded.get(file).image;
  }

  return {
    /** The label as { png, width, height, problems }. */
    async render(label) {
      const images = new Map();
      for (const { type, path: value } of label.items) {
        if (type !== "image" || images.has(value)) continue;
        try {
          images.set(value, await load(value));
        } catch (err) {
          if (!(err instanceof ToolError)) throw err;
          images.set(value, { error: err.message });
        }
      }
      const canvas = createCanvas(1, 1);
      const problems = draw(canvas, label, { dpi: MODELS[label.model].dpi, images });
      return { png: await canvas.encode("png"), width: canvas.width, height: canvas.height, problems };
    },
    /** An image of a label for the page: decoded here, so that both sides draw the same picture. */
    async forPage(value) {
      return (await load(value)).source.encode("png");
    },
    /** Changes with the file, null when it is not there. */
    version(value) {
      try {
        return String(fs.statSync(files.existingFile(value, "The image")).mtimeMs);
      } catch {
        return null;
      }
    },
  };
}
