// The window: labels on the left, what is selected, the printer and the print on the right.

import bwip from "./vendor/bwip-js-gen.mjs";

import { createDocument } from "./document.js";
import { createEditor } from "./editor.js";
import { createLink } from "./link.js";
import { createPrinter, obstacle } from "./printer.js";
import { createRenderer } from "./render.mjs";

const SUFFIX = /\.niimlabel\.json$/;
const UPLOAD_PART = 256 * 1024;
const PRINTER_REPEAT_MS = 10_000; // the plugin hears of an unchanged printer this often, so that it knows how old the data is

const $ = (id) => document.getElementById(id);
const page = crypto.randomUUID();

let settings = null; // the welcome of the plugin: models, readOnly, stallMs…
let lists = { labels: [], templates: [] };
let opened = null; // the label asked for last
const images = new Map(); // path -> { version, source, width, height } or { version, error }
let offered = null; // { job, png } a print the plugin offered and has not granted yet
let lastReport = null; // about the last print of this page, repeated after a lost connection
let toldPrinter = { text: "null", at: 0 };

const nameOf = (path) => path.split("/").at(-1).replace(SUFFIX, "");

// ---------------------------------------------------------------------------------------------
// Notices

function notice(text, action) {
  $("notice").hidden = !text;
  $("notice-text").textContent = text ?? "";
  $("notice-action").hidden = !action;
  $("notice-action").textContent = action?.label ?? "";
  $("notice-action").onclick = () => {
    notice(null);
    action.run();
  };
}
$("notice-close").onclick = () => notice(null);

/** Runs `work` from a click and shows why it failed. */
const attempt = (work) => async (event) => {
  try {
    await work(event);
  } catch (err) {
    notice(err.message);
  }
};

// ---------------------------------------------------------------------------------------------
// The label

const doc = createDocument({
  save: (change) => link.ask({ type: "change", ...change }),
  onChange: render,
  onState: (state) => ($("saved").textContent = { saving: "Saving…", saved: doc?.label ? "Saved" : "", offline: "Not saved" }[state]),
  onError: (err) => notice(err.reply?.conflict ? "The bot or somebody else changed the same item at the same time. You see their version; make your change again if it is still needed." : err.message),
});

const drawLabel = createRenderer({
  encode: bwip.raw,
  createCanvas: (width, height) => Object.assign(document.createElement("canvas"), { width, height }),
});

const editor = createEditor({
  stage: $("stage"),
  canvas: $("canvas"),
  desk: $("desk"),
  draw: (canvas, label) => drawLabel(canvas, label, { dpi: settings.models[label.model].dpi, images }),
  onEdit: (id, fields) => editItem(id, fields),
  onSelect: render,
  onRemove: (id) => doc.edit({ items: { [id]: null } }),
});

const editItem = (id, fields) => doc.edit({ items: { [id]: { ...doc.item(id), ...fields } } });

function render() {
  const { label } = doc;
  document.body.classList.toggle("has-label", Boolean(label));
  if (label) {
    const problems = editor.show(label, { readOnly: settings.readOnly });
    const model = settings.models[label.model];
    const head = model.head_px && model.direction === "top" ? `, prints up to ${Math.floor((model.head_px * 254) / model.dpi) / 10} mm wide` : "";
    $("size").textContent = `${label.width_mm} × ${label.height_mm} mm, ${label.model}, ${model.dpi} dpi${head}`;
    $("problems").replaceChildren(...problems.map(({ id, message }) => Object.assign(document.createElement("li"), { textContent: `${id}: ${message}` })));
    labelPanel.show(label);
  }
  itemPanel.show(doc.item(editor.selected()));
  $("undo").disabled = !doc.canUndo();
  $("redo").disabled = !doc.canRedo();
  renderList();
  renderPrinter();
}

function renderList() {
  const option = (path) => new Option(nameOf(path), path);
  const known = [...lists.labels, ...lists.templates].map(({ path }) => path);
  const groups = Object.entries({ Labels: lists.labels, Templates: lists.templates }).filter(([, entries]) => entries.length);
  const text = JSON.stringify([known, doc.path]);
  if ($("labels").dataset.shown === text) return;
  $("labels").dataset.shown = text;
  $("labels").replaceChildren(
    ...(known.length ? [] : [new Option("No labels", "")]),
    ...groups.map(([label, entries]) => {
      const group = Object.assign(document.createElement("optgroup"), { label });
      group.append(...entries.map(({ path }) => option(path)));
      return group;
    }),
  );
  $("labels").value = doc.path ?? "";
}

async function open(path) {
  opened = path;
  if (doc.path && doc.path !== path) await doc.flush().catch(() => {});
  link.tell({ type: "open", path });
}

async function loadImages(versions) {
  for (const path of images.keys()) if (!(path in versions)) images.delete(path);
  await Promise.all(
    Object.entries(versions).map(async ([path, version]) => {
      if (images.has(path) && images.get(path).version === version) return;
      const answer = await fetch(`image?${new URLSearchParams({ path, v: version })}`);
      if (!answer.ok) return images.set(path, { version, error: await answer.text() });
      const source = await createImageBitmap(await answer.blob());
      images.set(path, { version, source, width: source.width, height: source.height });
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Fields of the selected item and of the label

const number = (label, min, max, step = 0.1) => ({ label, type: "number", min, max, step });
const choice = (label, options) => ({ label, options });
const check = (label) => ({ label, type: "checkbox" });
const BOX = { x: number("Left, mm", -500, 500), y: number("Top, mm", -500, 500), width: number("Width, mm", 0.1, 500), height: number("Height, mm", 0.1, 500), rotation: choice("Turn", { 0: "0°", 90: "90°", 180: "180°", 270: "270°" }) };
const TEXT = { label: "Content", rows: 3 };
const itemFields = () => ({
  text: { text: TEXT, font_size_pt: { ...number("Font size, pt", 4, 400), empty: "fits the box" }, align: choice("Align", { left: "Left", center: "Center", right: "Right" }), bold: check("Bold") },
  qr: { text: TEXT, error_correction: choice("Error correction", { L: "L, 7 %", M: "M, 15 %", Q: "Q, 25 %", H: "H, 30 %" }) },
  barcode: { text: { ...TEXT, rows: 1 }, format: choice("Type", Object.fromEntries(settings.barcodeFormats.map((format) => [format, format.toUpperCase()]))), show_text: check("Show the value") },
  image: { dither: check("Shades as dots") },
  frame: { line_mm: number("Line, mm", 0.1, 10) },
});

/** Inputs for the fields of an object; they are rebuilt only for another object, so that typing is not disturbed. */
function createPanel(box, onEdit) {
  const inputs = new Map();
  let shown = null;

  function build(fields) {
    inputs.clear();
    box.replaceChildren();
    for (const [key, field] of Object.entries(fields)) {
      const input = document.createElement(field.options ? "select" : field.rows ? "textarea" : "input");
      input.name = key;
      input.disabled = settings.readOnly;
      if (field.options) input.append(...Object.entries(field.options).map(([value, text]) => new Option(text, value)));
      else if (field.rows) Object.assign(input, { rows: field.rows, maxLength: 2000 });
      else Object.assign(input, { type: field.type, min: field.min ?? "", max: field.max ?? "", step: field.type === "number" ? "any" : "", placeholder: field.empty ?? "" });
      const label = document.createElement("label");
      if (field.type === "checkbox") {
        label.className = "check";
        label.append(input, field.label);
      } else label.append(field.label, input);
      if (field.rows) label.classList.add("wide");
      box.append(label);
      input.addEventListener("input", () => {
        const value = read(input, field);
        if (value !== undefined) onEdit(key, value);
      });
      // What was not taken (an empty or a wrong value) goes back to what is saved.
      input.addEventListener("blur", render);
      inputs.set(key, { input, field });
    }
  }

  // undefined = not a value yet
  function read(input, field) {
    if (field.type === "checkbox") return input.checked;
    if (field.type === "number") return input.value === "" ? (field.empty && !input.validity.badInput ? null : undefined) : input.validity.valid ? Number(input.value) : undefined;
    if (field.options) return typeof shown.value[input.name] === "number" ? Number(input.value) : input.value;
    return input.value || undefined;
  }

  return {
    show(key, value, fields) {
      if (shown?.key !== key) build(fields());
      shown = { key, value };
      for (const [name, { input, field }] of inputs) {
        if (field.type === "checkbox") input.checked = value[name];
        else if (input !== document.activeElement) input.value = value[name] ?? "";
      }
    },
  };
}

const itemPanel = {
  panel: createPanel($("item-fields"), (key, value) => editItem(editor.selected(), { [key]: value })),
  show(item) {
    $("item").hidden = !item;
    if (!item) return;
    $("item-title").textContent = { text: "Text", qr: "QR code", barcode: "Barcode", image: `Image ${nameOf(item.path ?? "")}`, frame: "Frame" }[item.type];
    this.panel.show(`${doc.path} ${item.id}`, item, () => ({ ...itemFields()[item.type], ...BOX }));
  },
};

const labelPanel = {
  panel: createPanel($("label-fields"), (key, value) => doc.edit({ properties: { [key]: value } })),
  show(label) {
    const { density, label_types: types } = settings.models[label.model];
    this.panel.show(`${doc.path} ${label.model}`, label, () => ({
      width_mm: number("Width, mm", 5, 120),
      height_mm: number("Height, mm", 5, 300),
      model: choice("Printer model", Object.fromEntries(Object.keys(settings.models).map((model) => [model, model.replaceAll("_", " ")]))),
      label_type: choice("Paper", Object.fromEntries(types.map((type) => [type, type.replaceAll("_", " ")]))),
      density: number(`Darkness, ${density.min} to ${density.max}`, density.min, density.max, 1),
    }));
  },
};

// ---------------------------------------------------------------------------------------------
// Adding items and labels

const NEW = {
  text: () => ({ width: 30, height: 8, text: "Text", font_size_pt: null, bold: false, align: "center" }),
  qr: () => ({ width: 16, height: 16, text: "https://example.com", error_correction: "M" }),
  barcode: () => ({ width: 40, height: 12, text: "12345678", format: "code128", show_text: true }),
  image: (path) => ({ width: 15, height: 15, path, dither: true }),
  frame: () => ({ width: doc.label.width_mm - 1, height: doc.label.height_mm - 1, line_mm: 0.4 }),
};

function add(type, ...rest) {
  const { width_mm: width, height_mm: height } = doc.label;
  const item = { id: `${type}-${crypto.randomUUID().slice(0, 4)}`, type, rotation: 0, ...NEW[type](...rest) };
  item.width = Math.min(item.width, width);
  item.height = Math.min(item.height, height);
  item.x = Math.round((width - item.width) * 5) / 10;
  item.y = Math.round((height - item.height) * 5) / 10;
  doc.edit({ items: { [item.id]: item } });
  editor.select(item.id);
}

for (const button of document.querySelectorAll("[data-add]")) {
  button.onclick = () => (button.dataset.add === "image" ? $("file").click() : add(button.dataset.add));
}

const base64 = (blob) =>
  new Promise((resolve, reject) => {
    const reader = Object.assign(new FileReader(), { onload: () => resolve(reader.result.split(",")[1] ?? ""), onerror: () => reject(reader.error) });
    reader.readAsDataURL(blob);
  });

$("file").onchange = attempt(async () => {
  const [file] = $("file").files;
  $("file").value = "";
  if (!file) return;
  const upload = crypto.randomUUID();
  let answer = null;
  // In parts: a proxy on the way may limit the size of a message.
  for (let at = 0; at === 0 || at < file.size; at += UPLOAD_PART) {
    answer = await link.ask({ type: "upload", upload, name: file.name, data: await base64(file.slice(at, at + UPLOAD_PART)), last: at + UPLOAD_PART >= file.size });
  }
  add("image", answer.path);
});

$("remove").onclick = () => doc.edit({ items: { [editor.selected()]: null } });
$("undo").onclick = () => doc.undo();
$("redo").onclick = () => doc.redo();
$("labels").onchange = () => open($("labels").value);

document.addEventListener("keydown", (event) => {
  // Fields undo their own typing.
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "z" || settings?.readOnly || event.target.matches("input, textarea")) return;
  event.preventDefault();
  if (event.shiftKey) doc.redo();
  else doc.undo();
});

/** Shows a dialog; resolves with its form when it was confirmed, else with null. */
function askDialog(dialog) {
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => (dialog.onclose = () => resolve(dialog.returnValue === "ok" ? dialog.querySelector("form").elements : null)));
}

$("new").onclick = attempt(async () => {
  const { template, name } = $("new-dialog").querySelector("form").elements;
  template.replaceChildren(new Option("Empty label", ""), ...lists.templates.map(({ path }) => new Option(nameOf(path), path)));
  template.onchange = () => ($("new-size").hidden = Boolean(template.value));
  template.onchange();
  name.value = "";
  const form = await askDialog($("new-dialog"));
  if (!form) return;
  await doc.flush();
  const from = form.template.value;
  await link.ask({ type: "create", name: form.name.value, ...(from ? { template: from } : { properties: { width_mm: Number(form.width.value), height_mm: Number(form.height.value) } }) });
});

$("template").onclick = attempt(async () => {
  const form = await askDialog($("template-dialog"));
  if (!form) return;
  await doc.flush();
  await link.ask({ type: "template", path: doc.path, name: form.name.value, overwrite: form.overwrite.checked });
  notice(`Saved as the template ${form.name.value}. Files here are deleted with the conversation; ask the bot to hand it over if you need it later.`);
});

// ---------------------------------------------------------------------------------------------
// Preview

/** The PNG the plugin would print. */
async function png() {
  if (!settings.readOnly) await doc.flush();
  const answer = await fetch(`preview.png?${new URLSearchParams({ path: doc.path })}`);
  if (!answer.ok) throw new Error(`There is no preview: ${await answer.text()}`);
  return URL.createObjectURL(await answer.blob());
}

$("preview").onclick = attempt(async () => {
  const url = await png();
  const { label } = doc;
  $("preview-image").src = url;
  await $("preview-image").decode();
  $("preview-text").textContent = `${$("preview-image").naturalWidth} × ${$("preview-image").naturalHeight} dots, ${label.width_mm} × ${label.height_mm} mm on ${label.model}`;
  $("preview-dialog").showModal();
  $("preview-dialog").onclose = () => URL.revokeObjectURL(url);
});

$("download").onclick = attempt(async () => {
  const url = await png();
  Object.assign(document.createElement("a"), { href: url, download: `${nameOf(doc.path)}.png` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
});

// ---------------------------------------------------------------------------------------------
// The printer

const printer = createPrinter({
  onChange() {
    tellPrinter();
    renderPrinter();
  },
});

function tellPrinter({ again = false } = {}) {
  const info = printer.info();
  const text = JSON.stringify(info);
  if (!again && text === toldPrinter.text && Date.now() - toldPrinter.at < PRINTER_REPEAT_MS) return;
  if (link.tell({ type: "printer", printer: info })) toldPrinter = { text, at: Date.now() };
}

function renderPrinter() {
  const info = printer.info();
  const parts = info && [
    `${info.model ?? `Unknown model (id ${info.model_id})`} over ${info.transport === "usb" ? "USB" : "Bluetooth"}`,
    info.printhead_px && `print head ${info.printhead_px} dots`,
    info.battery_percent !== null && `battery ${info.battery_percent} %`,
    info.lid_closed === false && "the lid is open",
    info.paper_inserted === false && "no paper",
    info.paper_mm && `paper ${info.paper_mm.width} × ${info.paper_mm.height} mm`,
  ];
  $("printer").textContent = parts ? parts.filter(Boolean).join(", ") : "No printer is connected.";
  $("bluetooth").hidden = $("usb").hidden = Boolean(info);
  $("disconnect").hidden = !info;
  $("go").disabled = !doc.label || printer.isPrinting();
}

// What this browser cannot do is said before anybody tries.
function explainObstacles() {
  const reasons = ["bluetooth", "usb"].map((kind) => [kind, obstacle(kind)]);
  for (const [kind, reason] of reasons) $(kind).disabled = Boolean(reason);
  const texts = reasons.filter(([, reason]) => reason).map(([, reason]) => reason.text);
  $("why").replaceChildren(...texts.map((text) => Object.assign(document.createElement("p"), { textContent: text })));
}

const connect = (kind) => async () => {
  notice(null);
  $("printer").textContent = "Connecting…";
  $("bluetooth").disabled = $("usb").disabled = true;
  const failure = await printer.connect(kind);
  explainObstacles();
  renderPrinter();
  if (failure) return notice(failure.text);
  const { model, task } = printer.info();
  if (!model || !task) return notice("niimbluelib does not know how to print on this printer. The models people have tested are listed at https://github.com/MultiMote/niimbluelib/issues/1.");
  offerModel(model);
};

// A label is drawn for the resolution of one model.
function offerModel(model) {
  if (!doc.label || doc.label.model === model) return;
  notice(`This label is made for ${doc.label.model}, the connected printer is ${model}.`, { label: `Use ${model}`, run: () => doc.edit({ properties: { model } }) });
}

$("bluetooth").onclick = connect("bluetooth");
$("usb").onclick = connect("usb");
$("disconnect").onclick = () => printer.disconnect();

// ---------------------------------------------------------------------------------------------
// Printing

async function print(reprint) {
  if (!$("copies").reportValidity()) return;
  await doc.flush();
  try {
    await link.ask({ type: "print", path: doc.path, copies: Number($("copies").value), reprint });
  } catch (err) {
    if (err.reply?.noPrinter) notice("No printer is connected. Press Connect Bluetooth or Connect USB and pick it, then print.");
    else if (err.reply?.needsReprint) notice("The last print of this label broke off and it may have come out. Look at the printer and print it again only when it is missing.", { label: "Print again", run: attempt(() => print(true)) });
    else notice(err.message);
  }
}
$("go").onclick = attempt(() => print(false));

function report(job, state) {
  lastReport = { type: "report", job, ...state };
  link.tell(lastReport);
}

function offer({ job, png: image }) {
  if (printer.isPrinting()) return report(job.id, { state: "failed", started: false, reason: "The page is still busy with the print before" });
  offered = { job, png: image };
  link.tell({ type: "claim", job: job.id });
}

async function granted(id) {
  if (offered?.job.id !== id) return;
  const { job, png: image } = offered;
  offered = null;
  const done = printer.print(job, image, { stallMs: settings.stallMs, report: (state) => report(job.id, state) });
  renderPrinter();
  await done;
  renderPrinter();
}

function showJob(job) {
  const progress = job.state === "printing" && job.copies > 1 ? ` ${job.page ?? 0} of ${job.copies}.` : "";
  const hint = ["granted", "sending", "printing"].includes(job.state) ? " Keep this window open and in front until it is done." : "";
  const message = job.state === "unknown" ? `It is not certain whether the label was printed: ${job.reason} Look at the printer; nothing is printed again on its own.` : job.message;
  $("job").textContent = `${nameOf(job.path)}: ${message}${progress}${hint}`;
}

// ---------------------------------------------------------------------------------------------
// The plugin

const RECEIVE = {
  welcome(message) {
    settings = message;
    document.body.classList.toggle("readonly", message.readOnly);
    if (message.job) showJob(message.job);
    if (message.shown) open(message.shown);
    if (message.readOnly) return;
    tellPrinter({ again: true });
    if (lastReport) link.tell(lastReport);
  },
  list({ labels, templates }) {
    lists = { labels, templates };
    if (!opened && labels.length) open(labels[0].path);
    renderList();
  },
  async label({ path, label, images: versions }) {
    const loading = loadImages(versions);
    doc.receive(path, label);
    await loading;
    render();
  },
  gone({ path, error }) {
    if (opened === path) opened = null;
    if (doc.path === path) doc.close();
    notice(error);
  },
  show: ({ path }) => open(path),
  job: ({ job }) => showJob(job),
  run: offer,
  grant: ({ job }) => granted(job),
  deny({ job }) {
    if (offered?.job.id === job) offered = null;
  },
};

// Text is measured while a label is drawn, so the fonts have to be there first.
await Promise.all(['16px "Label Sans"', '16px "Label Sans Bold"'].map((font) => document.fonts.load(font)));
explainObstacles();

const link = createLink({
  onOpen() {
    notice(null);
    link.tell({ type: "hello", page, path: doc.path });
  },
  onMessage: (message) => RECEIVE[message.type]?.(message),
  onClose() {
    // A grant can no longer come, so this one is not printed.
    if (offered) report(offered.job.id, { state: "failed", started: false, reason: "The page lost its connection to WorkMux before the print began" });
    offered = null;
    notice("The connection to WorkMux was lost, trying again. When the window was closed there, open it again.");
  },
});
