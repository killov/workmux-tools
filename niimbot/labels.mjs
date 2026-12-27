// Label files (/work/<name>.niimlabel.json, templates in /work/templates/) and their only writer: the tools of the bot
// and the window change a label through change(), item by item, so that neither overwrites what the other just did.

import fs from "node:fs";
import path from "node:path";

import { z } from "zod";

import { ToolError, replaceFile } from "./files.mjs";
import { DEFAULT_MODEL, LABEL_TYPES, MODELS } from "./models.mjs";
import { BARCODE_FORMATS } from "./render.mjs";

const SUFFIX = ".niimlabel.json";
const TEMPLATES = "templates";
const FORMAT = "workmux-niimbot-label";
const MAX_LABEL_BYTES = 1024 * 1024;
const MAX_ITEMS = 100;

// ---------------------------------------------------------------------------------------------
// Format

const id = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "use letters, digits, _ and -");
const position = z.number().min(-500).max(500);
const size = z.number().min(0.1).max(500);
const text = z.string().min(1).max(2_000);
const rotation = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);

const box = {
  x: position.describe("Left edge of the item's box in mm from the left edge of the label"),
  y: position.describe("Top edge of the item's box in mm from the top edge of the label"),
  width: size.describe("Width of the box in mm, as it lies on the label (after the rotation)"),
  height: size.describe("Height of the box in mm, as it lies on the label (after the rotation)"),
};
const turn = rotation.describe("Clockwise turn of the content inside the box, in degrees");
const properties = {
  font_size_pt: z.number().min(4).max(400).nullable().describe("text: font size in points; null = the largest one that fits the box"),
  bold: z.boolean().describe("text: bold"),
  align: z.enum(["left", "center", "right"]).describe("text: alignment, default center"),
  error_correction: z.enum(["L", "M", "Q", "H"]).describe("qr: error correction, default M"),
  format: z.enum(BARCODE_FORMATS).describe("barcode: type, default code128; ean13, ean8 and upca take the digits with or without the check digit"),
  show_text: z.boolean().describe("barcode: print the value under the bars, default true"),
  dither: z.boolean().describe("image: true = shades as dots (photos, the default), false = plain black and white (logos, line art)"),
  line_mm: z.number().min(0.1).max(10).describe("frame: thickness of the line in mm, default 0.4"),
};
const imagePath = z.string().min(1).max(500).describe("image: PNG, JPEG, WebP or GIF file in /work");

const KINDS = {
  text: { text, font_size_pt: properties.font_size_pt.default(null), bold: properties.bold.default(false), align: properties.align.default("center") },
  qr: { text, error_correction: properties.error_correction.default("M") },
  barcode: { text, format: properties.format.default("code128"), show_text: properties.show_text.default(true) },
  image: { path: imagePath, dither: properties.dither.default(true) },
  frame: { line_mm: properties.line_mm.default(0.4) },
};
const itemSchema = z.discriminatedUnion("type", Object.entries(KINDS).map(([type, own]) => z.object({ id, type: z.literal(type), ...box, rotation: turn.default(0), ...own }).strict()));

// What the tools take: one flat list of fields, itemSchema then says which of them belong to the type.
const fields = z.object({ id, ...box, rotation: turn, text: text.describe("Content of a text, qr or barcode"), ...properties, path: imagePath }).partial().strict();
/** An item to add: the id may be left out. */
export const newItemSchema = fields.required({ x: true, y: true, width: true, height: true }).extend({ type: z.enum(Object.keys(KINDS)) });
/** A change of an item: its id and what is different. */
export const itemChangeSchema = fields.required({ id: true });

const labelProperties = {
  model: z
    .string()
    .refine((model) => Object.hasOwn(MODELS, model), { abort: true, error: `unknown printer model; use one of ${Object.keys(MODELS).join(", ")}` })
    .describe(`Printer model as niimbluelib names it, e.g. B21_PRO (default), B1, D11_H, D110; it decides the resolution`),
  width_mm: z.number().min(5).max(120).describe("Width of the label in mm (default 50). On B21 Pro and other printers with the label across the print head at most about 50 mm can be printed"),
  height_mm: z.number().min(5).max(300).describe("Height of the label in mm (default 30)"),
  label_type: z.enum(Object.keys(LABEL_TYPES)).describe("Kind of the paper roll (default with_gaps)"),
  density: z.number().int().min(1).max(20).describe("Darkness of the print; 1 to 5 on B21 Pro (default 3), other models have their own range"),
};
export const labelChangeSchema = z.object(labelProperties).partial().strict();

const labelSchema = z
  .object({ format: z.literal(FORMAT), version: z.literal(1), revision: z.number().int().min(1), ...labelProperties, items: z.array(itemSchema).max(MAX_ITEMS) })
  .strict()
  .superRefine((label, ctx) => {
    const seen = new Set();
    for (const item of label.items) {
      if (seen.has(item.id)) ctx.addIssue({ code: "custom", path: ["items"], message: `two items have the id "${item.id}"` });
      seen.add(item.id);
    }
    const { density, label_types } = MODELS[label.model];
    if (label.density < density.min || label.density > density.max) ctx.addIssue({ code: "custom", path: ["density"], message: `${label.model} takes ${density.min} to ${density.max}` });
    if (!label_types.includes(label.label_type)) ctx.addIssue({ code: "custom", path: ["label_type"], message: `${label.model} takes ${label_types.join(", ")}` });
  });

function check(schema, value, what) {
  const { success, data, error } = schema.safeParse(value);
  if (success) return data;
  throw new ToolError(`${what}: ${error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "content"}: ${issue.message}`).join("; ")}`);
}

// Another model may not know the density or the paper that were not asked for.
function withModelDefaults(label, given) {
  const { density, label_types } = MODELS[label.model];
  if (given.density === undefined && (label.density < density.min || label.density > density.max)) label.density = density.default;
  if (given.label_type === undefined && !label_types.includes(label.label_type)) label.label_type = label_types[0];
  return label;
}

const blank = () => ({ format: FORMAT, version: 1, revision: 1, model: DEFAULT_MODEL, width_mm: 50, height_mm: 30, label_type: "with_gaps", density: MODELS[DEFAULT_MODEL].density.default, items: [] });

/** Gives new items without an id one that `label` does not have: text1, qr1… */
export function withIds(label, items) {
  const taken = new Set([...label.items, ...items].map((item) => item.id));
  return items.map((item) => {
    if (item.id) return item;
    let n = 1;
    while (taken.has(`${item.type}${n}`)) n++;
    taken.add(`${item.type}${n}`);
    return { ...item, id: `${item.type}${n}` };
  });
}

// ---------------------------------------------------------------------------------------------
// Files

/** The label changed after the caller read it; `label` is what it is now, `ids` the items (null = the size and properties). */
export class Conflict extends ToolError {
  constructor(file, label, ids) {
    const what = ids.map((name) => (name === null ? "its size or properties" : `item "${name}"`)).join(", ");
    super(`${file} changed since you read it: ${what}. Nothing was saved. Look at its current state and repeat the change if it still makes sense.`);
    Object.assign(this, { label, ids });
  }
}

/** `onChange(file, label, by)` hears of every saved change, `by` is who made it. */
export function createLabels({ files, onChange }) {
  // file -> { stamp, revision, floor, touched }: what this process last saw, and in which revision who changed which item.
  const known = new Map();

  /** "shelf", "shelf.niimlabel.json" and "/work/shelf.niimlabel.json" are the same label. */
  function resolve(value) {
    const name = typeof value === "string" && value.trim() && !value.endsWith("/") ? value : "";
    return files.resolveInWork(name && !name.endsWith(SUFFIX) ? `${name}${SUFFIX}` : name, "The label");
  }

  const isTemplate = (file) => file.startsWith(path.join(files.workDir, TEMPLATES) + path.sep);

  const stampOf = (file) => {
    const { mtimeMs, ctimeMs, size: bytes, ino } = fs.statSync(file);
    return [mtimeMs, ctimeMs, bytes, ino].join(":");
  };

  function load(value) {
    const file = resolve(value);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new ToolError(`There is no label ${file}. label_list shows those that exist, label_create makes a new one.`);
    if (stat.size > MAX_LABEL_BYTES) throw new ToolError(`${file} is too large for a label`);
    let content;
    try {
      content = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      throw new ToolError(`${file} is not a label: ${err.message}`);
    }
    const label = check(labelSchema, content, `${file} is not a valid label`);
    const stamp = stampOf(file);
    const before = known.get(file);
    if (before?.stamp !== stamp) {
      // Replaced from outside (an upload): everything counts as changed.
      const revision = before ? Math.max(before.revision, label.revision) + 1 : label.revision;
      known.set(file, { stamp, revision, floor: revision, touched: new Map() });
    }
    label.revision = known.get(file).revision;
    return { file, label };
  }

  function save(file, content, what) {
    const label = check(labelSchema, content, what);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    replaceFile(file, `${JSON.stringify(label, null, 2)}\n`);
    return label;
  }

  /**
   * Changes a label. `base` is the revision the caller knows, `by` who it is. `properties` replace those of the label,
   * `items` maps an id to the whole new item or null. What somebody else changed after `base` is a Conflict.
   */
  function change(value, { base, by, properties: props = {}, items = {} }) {
    const { file, label } = load(value);
    const entry = known.get(file);
    const touches = [...Object.keys(items), ...(Object.keys(props).length ? [null] : [])];
    if (!touches.length) return { file, label };
    const stale = touches.filter((key) => {
      const last = entry.touched.get(key) ?? { revision: entry.floor, by: null };
      return base < last.revision && last.by !== by;
    });
    if (stale.length) throw new Conflict(file, label, stale);
    const left = new Map(label.items.map((item) => [item.id, item]));
    for (const [key, item] of Object.entries(items)) {
      if (item) left.set(key, { ...item, id: key });
      else left.delete(key);
    }
    const next = withModelDefaults({ ...label, ...check(labelChangeSchema, props, "The label was not changed") }, props);
    const saved = save(file, { ...next, items: [...left.values()], revision: label.revision + 1 }, "The label was not changed");
    for (const key of touches) entry.touched.set(key, { revision: saved.revision, by });
    Object.assign(entry, { stamp: stampOf(file), revision: saved.revision });
    onChange(file, saved, by);
    return { file, label: saved };
  }

  function create(value, { by, template, properties: props = {}, items = [] }) {
    const file = resolve(value);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new ToolError(`${file} already exists; change it with label_update or choose another name`);
    const start = template ? load(template).label : blank();
    const next = withModelDefaults({ ...start, ...check(labelChangeSchema, props, "The label was not created") }, props);
    const saved = save(file, { ...next, revision: 1, items: [...start.items, ...withIds(start, items)] }, "The label was not created");
    known.set(file, { stamp: stampOf(file), revision: 1, floor: 1, touched: new Map() });
    onChange(file, saved, by);
    return { file, label: saved };
  }

  function saveTemplate(value, name, { by, overwrite = false }) {
    const { label } = load(value);
    if (/[\\/]/.test(name)) throw new ToolError(`A template needs a plain name without folders, not ${JSON.stringify(name)}`);
    const file = resolve(path.join(TEMPLATES, name));
    if (!overwrite && fs.lstatSync(file, { throwIfNoEntry: false })) throw new ToolError(`The template ${file} already exists; pass overwrite: true to replace it, or choose another name`);
    const saved = save(file, { ...label, revision: 1 }, "The template was not saved");
    onChange(file, saved, by);
    return { file, label: saved };
  }

  /** Paths of the labels and the templates, the newest first. */
  function list() {
    const found = { labels: [], templates: [] };
    for (const { path: name, modifiedAt } of files.walk()) {
      const file = path.join(files.workDir, name);
      if (name.endsWith(SUFFIX)) found[isTemplate(file) ? "templates" : "labels"].push({ path: file, modified_at: modifiedAt });
    }
    return { labels: found.labels.slice(0, 200), templates: found.templates.slice(0, 200) };
  }

  return { resolve, isTemplate, load, change, create, saveTemplate, list };
}
