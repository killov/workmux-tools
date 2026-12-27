// Draws a label in the dots of the printer, black and white only. The server (previews and everything that is printed)
// and the page (the editor) use this one module; the canvas and the barcode encoder come from outside.
//
// x, y, width and height of an item are the box it takes on the label after the rotation; the content turns inside it.
// Everything is drawn as black dots on whatever is below, so the order of items does not matter.

const MM_PER_INCH = 25.4;
const FONT = { false: "Label Sans", true: "Label Sans Bold" }; // by `bold`; registered by the server and the page
const ASCENT = 1901 / 2048; // DejaVu Sans, hhea table
const DESCENT = 483 / 2048;
const LINE_HEIGHT = 1.2;
const MIN_TEXT_PT = 4;
// Bars and modules are whole dots of at least this size, smaller ones a phone or a scanner cannot read reliably.
const MIN_MODULE_MM = { qr: 0.25, barcode: 0.16 };
const QUIET_MODULES = { qr: 4, barcode: 10 };
const BARCODES = { code128: "code128", code39: "code39", ean13: "ean13", ean8: "ean8", upca: "upca", itf: "interleaved2of5" };
const DIGITS = { ean13: 12, ean8: 7, upca: 11 }; // without the check digit

const MAX_CODES = 100;

export const BARCODE_FORMATS = Object.keys(BARCODES);
export const toPx = (mm, dpi) => Math.round((mm * dpi) / MM_PER_INCH);
export const ptToPx = (pt, dpi) => (pt * dpi) / 72;
export const labelSize = (label, dpi) => ({ width: toPx(label.width_mm, dpi), height: toPx(label.height_mm, dpi) });

// An item that cannot be printed as it is; the message says what to change.
class Problem extends Error {}

const minModule = (kind, dpi) => Math.ceil((MIN_MODULE_MM[kind] * dpi) / MM_PER_INCH - 0.01);

function withCheckDigit(format, text) {
  if (text.length !== DIGITS[format]) return text;
  // Weights 3, 1, 3… from the right.
  const sum = [...text].reverse().reduce((total, digit, i) => total + Number(digit) * (i % 2 ? 1 : 3), 0);
  return text + ((10 - (sum % 10)) % 10);
}

function wrap(ctx, text, width) {
  const lines = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/[ \t]+/)) {
      if (ctx.measureText(word).width > width) return null;
      const longer = line ? `${line} ${word}` : word;
      if (ctx.measureText(longer).width <= width) line = longer;
      else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
  }
  return lines;
}

/** `encode` is `raw` of bwip-js, `createCanvas(width, height)` gives a canvas with a 2D context. */
export function createRenderer({ encode, createCanvas }) {
  const pictures = new WeakMap(); // source of an image -> { key, canvas }, the last black and white version of it
  const codes = new Map(); // options -> encoded; encoding is the slow part and a drag draws many times

  function code(options) {
    const key = JSON.stringify(options);
    try {
      if (!codes.has(key)) codes.set(key, encode(options)[0]);
      if (codes.size > MAX_CODES) codes.delete(codes.keys().next().value);
      return codes.get(key);
    } catch (err) {
      throw new Problem(`cannot be encoded: ${String(err.message ?? err).replace(/^bwipp\.\S+: /, "")}`);
    }
  }

  function textLines(ctx, item, width, height, dpi) {
    const font = (px) => `${px}px "${FONT[item.bold]}"`;
    const fit = (px) => {
      ctx.font = font(px);
      const lines = wrap(ctx, item.text, width);
      return lines && lines.length * px * LINE_HEIGHT <= height + 1 ? lines : null;
    };
    if (item.font_size_pt) {
      const px = ptToPx(item.font_size_pt, dpi);
      const lines = fit(px);
      if (!lines) throw new Problem(`the text does not fit its box at ${item.font_size_pt} pt; make the box larger or the font smaller, or leave font_size_pt out to fit it`);
      return { px, lines };
    }
    let low = Math.ceil(ptToPx(MIN_TEXT_PT, dpi));
    let high = Math.max(low, Math.floor((height + 1) / LINE_HEIGHT));
    if (!fit(low)) throw new Problem(`the text does not fit its box even at ${MIN_TEXT_PT} pt; make the box larger or the text shorter`);
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fit(middle)) low = middle;
      else high = middle - 1;
    }
    return { px: low, lines: fit(low) };
  }

  function drawText(ctx, item, width, height, { dpi }) {
    if (!item.text.trim()) throw new Problem("the text is empty");
    const { px, lines } = textLines(ctx, item, width, height, dpi);
    const lineHeight = px * LINE_HEIGHT;
    const x = { left: 0, center: width / 2, right: width }[item.align];
    let y = (height - lines.length * lineHeight) / 2 + (lineHeight - px * (ASCENT + DESCENT)) / 2 + px * ASCENT;
    ctx.textAlign = item.align;
    ctx.textBaseline = "alphabetic";
    for (const line of lines) {
      ctx.fillText(line, x, y);
      y += lineHeight;
    }
  }

  function drawQr(ctx, item, width, height, { dpi }) {
    const { pixs, pixx: size } = code({ bcid: "qrcode", text: item.text, eclevel: item.error_correction, binarytext: false });
    const total = size + 2 * QUIET_MODULES.qr;
    const module = Math.floor(Math.min(width, height) / total);
    const smallest = minModule("qr", dpi);
    if (module < smallest) throw new Problem(`the QR code is too small to be read; it needs a box of at least ${mm(total * smallest, dpi)} × ${mm(total * smallest, dpi)} mm, or less text`);
    const left = Math.floor((width - size * module) / 2);
    const top = Math.floor((height - size * module) / 2);
    pixs.forEach((black, i) => black && ctx.fillRect(left + (i % size) * module, top + Math.floor(i / size) * module, module, module));
  }

  function drawBarcode(ctx, item, width, height, { dpi }) {
    const text = withCheckDigit(item.format, item.text);
    const { sbs } = code({ bcid: BARCODES[item.format], text });
    const modules = sbs.reduce((sum, n) => sum + n, 0);
    const total = modules + 2 * QUIET_MODULES.barcode;
    const module = Math.floor(width / total);
    const smallest = minModule("barcode", dpi);
    if (module < smallest) throw new Problem(`the barcode is too narrow to be read; it needs a box at least ${mm(total * smallest, dpi)} mm wide, or less text`);
    const textPx = item.show_text ? Math.floor(Math.min(toPx(3, dpi), height / 4)) : 0;
    let x = Math.floor((width - modules * module) / 2);
    sbs.forEach((n, i) => {
      if (i % 2 === 0) ctx.fillRect(x, 0, n * module, height - Math.ceil(textPx * LINE_HEIGHT));
      x += n * module;
    });
    if (!textPx) return;
    ctx.font = `${textPx}px "${FONT.false}"`;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(text, width / 2, height - textPx * DESCENT, width);
  }

  // The image in black dots on a transparent background, `width` × `height`, its proportions kept.
  function picture({ source, width: w, height: h }, width, height, dither) {
    const key = `${width}x${height}:${dither}`;
    const known = pictures.get(source);
    if (known?.key === key) return known.canvas;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const scale = Math.min(width / w, height / h);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, (width - w * scale) / 2, (height - h * scale) / 2, w * scale, h * scale);
    const image = ctx.getImageData(0, 0, width, height);
    const { data } = image;
    const gray = new Float32Array(width * height);
    for (let i = 0; i < gray.length; i++) gray[i] = luminance(data, i * 4);
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        const black = gray[i] < 128;
        data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = 0;
        data[i * 4 + 3] = black ? 255 : 0;
        if (!dither) continue;
        // Floyd–Steinberg
        const error = gray[i] - (black ? 0 : 255);
        if (x + 1 < width) gray[i + 1] += (error * 7) / 16;
        if (y + 1 === height) continue;
        if (x > 0) gray[i + width - 1] += (error * 3) / 16;
        gray[i + width] += (error * 5) / 16;
        if (x + 1 < width) gray[i + width + 1] += error / 16;
      }
    }
    ctx.putImageData(image, 0, 0);
    pictures.set(source, { key, canvas });
    return canvas;
  }

  function drawImage(ctx, item, width, height, { images }) {
    const image = images.get(item.path);
    if (!image) throw new Problem(`the image ${item.path} is not loaded yet`);
    if (image.error) throw new Problem(image.error);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(picture(image, width, height, item.dither), 0, 0);
  }

  function drawFrame(ctx, item, width, height, { dpi }) {
    const line = Math.max(1, toPx(item.line_mm, dpi));
    ctx.fillRect(0, 0, width, line);
    ctx.fillRect(0, height - line, width, line);
    ctx.fillRect(0, 0, line, height);
    ctx.fillRect(width - line, 0, line, height);
  }

  const DRAW = { text: drawText, qr: drawQr, barcode: drawBarcode, image: drawImage, frame: drawFrame };

  /**
   * Draws `label` on `canvas`, which gets its size in dots. `images` maps the path of an image to
   * { source, width, height } or { error }. Returns what cannot be printed as [{ id, message }]; those items are left out.
   */
  return function draw(canvas, label, { dpi, images }) {
    const size = labelSize(label, dpi);
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, size.width, size.height);
    const problems = [];
    for (const item of label.items) {
      const [x, y, width, height] = [item.x, item.y, item.width, item.height].map((value) => toPx(value, dpi));
      ctx.save();
      ctx.fillStyle = "#000";
      // Quarter turns with whole offsets, so that dots stay dots.
      if (item.rotation === 0) ctx.setTransform(1, 0, 0, 1, x, y);
      else if (item.rotation === 90) ctx.setTransform(0, 1, -1, 0, x + width, y);
      else if (item.rotation === 180) ctx.setTransform(-1, 0, 0, -1, x + width, y + height);
      else ctx.setTransform(0, -1, 1, 0, x, y + height);
      const turned = item.rotation % 180 !== 0;
      try {
        if (width < 1 || height < 1) throw new Problem("the box is smaller than a dot of the printer");
        // Only a picture may run over the edge on purpose. One dot is left for rounding.
        if (item.type !== "image" && (x < 0 || y < 0 || x + width > size.width + 1 || y + height > size.height + 1)) throw new Problem("it lies partly outside the label");
        DRAW[item.type](ctx, item, turned ? height : width, turned ? width : height, { dpi, images });
      } catch (err) {
        if (!(err instanceof Problem)) throw err;
        problems.push({ id: item.id, message: err.message });
      }
      ctx.restore();
    }
    const image = ctx.getImageData(0, 0, size.width, size.height);
    const { data } = image;
    for (let i = 0; i < data.length; i += 4) data[i] = data[i + 1] = data[i + 2] = luminance(data, i) < 128 ? 0 : 255;
    ctx.putImageData(image, 0, 0);
    return problems;
  };
}

const mm = (px, dpi) => Math.ceil(((px * MM_PER_INCH) / dpi) * 10) / 10;
const luminance = (data, i) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
