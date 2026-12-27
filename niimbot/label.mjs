// The label document and its files in /work: `<name>.niimbot.json`, templates in /work/templates.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { z } from "zod";

export class ToolError extends Error {}

export const SUFFIX = ".niimbot.json";
export const TEMPLATES = "templates";
export const FONTS = ["sans", "condensed", "serif", "mono"];
export const BARCODES = ["code128", "code39", "ean13", "ean8", "upc", "itf14"];
// Names of niimbluelib's LabelType.
export const PAPERS = { gaps: 1, black_mark: 2, continuous: 3, perforated: 4, transparent: 5 };
export const IMAGE_TYPES = ["png", "jpg", "webp"];

const FORMAT = "workmux-niimbot-label";
const MAX_FILE = 1024 * 1024;
const MAX_ELEMENTS = 100;
const MAX_WALK = 5_000;

const position = z.number().min(-300).max(300);
const length = z.number().min(0.1).max(300);
const box = {
  id: z.string().regex(/^[\w-]{1,40}$/, "may have only letters, digits, _ and -, at most 40"),
  x: position,
  y: position,
  w: length,
  h: length,
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)], { message: "must be 0, 90, 180 or 270" }).default(0),
};
const element = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("text"),
    ...box,
    text: z.string().max(2000),
    font: z.enum(FONTS).default("sans"),
    bold: z.boolean().default(false),
    size: z.number().min(3).max(400).nullable().default(null), // points; null = as large as the box allows
    align: z.enum(["left", "center", "right"]).default("left"),
    valign: z.enum(["top", "middle", "bottom"]).default("middle"),
  }),
  z.strictObject({ type: z.literal("qr"), ...box, data: z.string().max(2000), ecc: z.enum(["L", "M", "Q", "H"]).default("M") }),
  z.strictObject({ type: z.literal("barcode"), ...box, data: z.string().max(80), format: z.enum(BARCODES).default("code128"), show_text: z.boolean().default(true) }),
  z.strictObject({
    type: z.literal("image"),
    ...box,
    path: z.string().min(1).max(500),
    mode: z.enum(["threshold", "dither"]).default("threshold"),
    threshold: z.number().int().min(1).max(254).default(128),
    stretch: z.boolean().default(false),
  }),
  z.strictObject({ type: z.literal("line"), ...box }),
  z.strictObject({ type: z.literal("rect"), ...box, stroke: z.number().min(0.05).max(20).default(0.3), fill: z.boolean().default(false) }),
]);
const document = z.strictObject({
  format: z.literal(FORMAT).default(FORMAT),
  version: z.literal(1).default(1),
  width: z.number().min(5).max(100),
  height: z.number().min(5).max(300),
  dpi: z.union([z.literal(203), z.literal(300)], { message: "must be 203 or 300" }).default(300),
  print: z
    .strictObject({ density: z.number().int().min(1).max(20).nullable().default(null), paper: z.enum(Object.keys(PAPERS)).default("gaps") })
    .default({}),
  elements: z.array(element).max(MAX_ELEMENTS).default([]),
});

const where = (issue) => issue.path.reduce((text, key) => (typeof key === "number" ? `${text}[${key}]` : text ? `${text}.${key}` : key), "") || "label";

/** The document with its defaults filled in and an id on every element; throws ToolError with everything that is wrong. */
export function parseLabel(value) {
  const ids = new Set(Array.isArray(value?.elements) ? value.elements.map((e) => e?.id) : []);
  const withId = (e) => {
    if (!e || typeof e !== "object" || e.id !== undefined) return e;
    let n = 1;
    while (ids.has(`${e.type}${n}`)) n++;
    ids.add(`${e.type}${n}`);
    return { ...e, id: `${e.type}${n}` };
  };
  const parsed = document.safeParse(Array.isArray(value?.elements) ? { ...value, elements: value.elements.map(withId) } : value);
  if (!parsed.success) throw new ToolError(`The label is not valid: ${parsed.error.issues.map((i) => `${where(i)}: ${i.message}`).join("; ")}`);
  const { elements } = parsed.data;
  const twice = elements.find((e, i) => elements.findIndex((other) => other.id === e.id) !== i);
  if (twice) throw new ToolError(`The label is not valid: two elements have the id ${JSON.stringify(twice.id)}`);
  return parsed.data;
}

/** `label` after a bot's edit: new values of the label, removed, changed and added elements, in this order. */
export function editLabel(label, { width, height, dpi, density, paper, remove = [], change = [], add = [] }) {
  const elements = label.elements.filter((e) => !remove.includes(e.id));
  const missing = remove.filter((id) => !label.elements.some((e) => e.id === id));
  for (const { id, ...values } of change) {
    const index = elements.findIndex((e) => e.id === id);
    if (index < 0) missing.push(id);
    else elements[index] = { ...elements[index], ...values };
  }
  if (missing.length) throw new ToolError(`The label has no element ${missing.join(", ")}; it has: ${label.elements.map((e) => e.id).join(", ") || "none"}`);
  return parseLabel({
    ...label,
    width: width ?? label.width,
    height: height ?? label.height,
    dpi: dpi ?? label.dpi,
    print: { density: density ?? label.print.density, paper: paper ?? label.print.paper },
    elements: [...elements, ...add],
  });
}

export function isInside(dir, p) {
  const rel = path.relative(dir, p);
  return rel === "" || !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
}

/** The file changed since it was read. */
export class Conflict extends ToolError {}

export function createStore(workDir) {
  const revisions = new Map(); // file -> { stamp, revision }, so that a scan does not read what did not change

  function resolveInWork(value, what = "path") {
    if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) throw new ToolError(`${what} needs a path inside ${workDir}`);
    const abs = path.resolve(workDir, value);
    const outside = `${what} ${JSON.stringify(value)} is outside ${workDir}; files must be in ${workDir}`;
    if (!isInside(workDir, abs)) throw new ToolError(outside);
    let probe = abs;
    while (!fs.lstatSync(probe, { throwIfNoEntry: false }) && probe !== workDir) probe = path.dirname(probe);
    let real = null; // stays null for a symlink that leads nowhere
    try {
      real = fs.realpathSync(probe);
    } catch {}
    if (real === null || !isInside(fs.realpathSync(workDir), real)) throw new ToolError(`${outside} (it leads there through a symlink)`);
    return abs;
  }

  function existingFile(value, what, maxBytes) {
    const abs = resolveInWork(value, what);
    const stat = fs.statSync(abs, { throwIfNoEntry: false });
    if (!stat) throw new ToolError(`${what} ${abs} does not exist`);
    if (!stat.isFile()) throw new ToolError(`${what} ${abs} is not a file`);
    if (stat.size > maxBytes) throw new ToolError(`${what} ${abs} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
    return abs;
  }

  /** Writes `file` whole or not at all. */
  function writeFile(file, data) {
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, data, { flag: "wx" });
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw new ToolError(`Cannot write ${file}: ${err.message}`);
    }
  }

  const labelPath = (value, what) => resolveInWork(typeof value === "string" && !value.endsWith(SUFFIX) ? `${value.trim()}${SUFFIX}` : value, what);
  const revisionOf = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);

  function revision(file) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    const stamp = `${stat.ino} ${stat.ctimeMs} ${stat.size}`;
    if (revisions.get(file)?.stamp !== stamp) revisions.set(file, { stamp, revision: revisionOf(fs.readFileSync(file)) });
    return revisions.get(file).revision;
  }

  /** Regular files in /work, newest first; nothing hidden, no symlinks. */
  function files() {
    const found = [];
    const walk = (dir) => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {} // a folder that disappeared, or that nobody but root may read
      for (const entry of entries) {
        if (entry.name.startsWith(".") || found.length >= MAX_WALK) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.isFile()) {
          const stat = fs.statSync(file, { throwIfNoEntry: false });
          if (stat) found.push({ file, size: stat.size, modified: stat.mtime });
        }
      }
    };
    walk(workDir);
    return found.sort((a, b) => b.modified - a.modified);
  }

  return {
    resolveInWork,
    existingFile,
    writeFile,
    labelPath,
    files,
    templatePath: (name) => labelPath(path.join(TEMPLATES, path.basename(String(name)))),

    read(value) {
      const file = existingFile(labelPath(value, "label"), "label", MAX_FILE);
      const bytes = fs.readFileSync(file);
      let json;
      try {
        json = JSON.parse(bytes);
      } catch {
        throw new ToolError(`${file} is not a label: it holds no valid JSON`);
      }
      return { path: file, label: parseLabel(json), revision: revisionOf(bytes) };
    },

    /** Writes the label over the revision `base`; null = only as a new file, undefined = over whatever is there. */
    write(value, label, base) {
      const file = labelPath(value, "label");
      const current = revision(file);
      if (base === null && current) throw new Conflict(`${file} already exists`);
      if (base && base !== current) throw new Conflict(current ? `${file} was changed in the meantime` : `${file} was deleted in the meantime`);
      const bytes = Buffer.from(`${JSON.stringify(parseLabel(label), null, 2)}\n`);
      writeFile(file, bytes);
      return { path: file, revision: revisionOf(bytes) };
    },

    /** Labels and templates with their revisions, newest first. */
    list: () =>
      files()
        .filter(({ file, size }) => file.endsWith(SUFFIX) && size <= MAX_FILE)
        .map(({ file, modified }) => ({
          path: file,
          name: path.relative(workDir, file).slice(0, -SUFFIX.length),
          template: path.dirname(file) === path.join(workDir, TEMPLATES),
          revision: revision(file),
          modified_at: modified.toISOString(),
        }))
        .filter((entry) => entry.revision),
  };
}
