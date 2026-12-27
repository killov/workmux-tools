// The page of the window: the label editor, the connection to the server and the print jobs it brings. The picture always
// comes from the server, so what is seen here is what the bot sees and what is printed.

import { PRINT_TASKS, Printer, support } from "./printer.js";

const $ = (id) => document.getElementById(id);
const MM_PER_INCH = 25.4;
const HEAD_PX = { 300: 576, 203: 384 }; // see render.mjs
const SNAP_MM = 0.5;
const MIN_MM = 1;
const MAX_UNDO = 100;
const PICTURE_MS = 80;
const RECONNECT_MS = 2_000;
const START_MS = 10_000; // an accepted job comes at once or not at all
const page = crypto.randomUUID(); // the server knows this page by it, also after a lost connection

const NEW_LABEL = { width: 40, height: 30, dpi: 300, print: { density: null, paper: "gaps" }, elements: [] };
const FIELDS = {
  text: [["text", "Text", "area"], ["size", "Size (points, empty = fit)", "optional"], ["font", "Font", ["sans", "condensed", "serif", "mono"]], ["align", "Align", ["left", "center", "right"]], ["valign", "Vertical", ["top", "middle", "bottom"]], ["bold", "Bold", "check"]],
  qr: [["data", "Data", "area"], ["ecc", "Error correction", ["L", "M", "Q", "H"]]],
  barcode: [["data", "Data", "text"], ["format", "Format", ["code128", "code39", "ean13", "ean8", "upc", "itf14"]], ["show_text", "Show the data below", "check"]],
  image: [["mode", "Convert", ["threshold", "dither"]], ["threshold", "Threshold (1–254)", "number"], ["stretch", "Fill the box", "check"]],
  line: [],
  rect: [["stroke", "Line (mm)", "number"], ["fill", "Filled", "check"]],
};
const PLACE = [["x", "Left (mm)", "number"], ["y", "Top (mm)", "number"], ["w", "Width (mm)", "number"], ["h", "Height (mm)", "number"], ["rotation", "Rotation", [0, 90, 180, 270]]];
const NAMES = { text: "Text", qr: "QR code", barcode: "Barcode", image: "Image", line: "Line", rect: "Frame" };
const START = {
  text: { text: "Text", w: 30, h: 8, bold: false, font: "sans", size: null, align: "left", valign: "middle" },
  qr: { data: "https://", w: 16, h: 16, ecc: "M" },
  barcode: { data: "12345678", w: 34, h: 12, format: "code128", show_text: true },
  image: { w: 16, h: 16, mode: "threshold", threshold: 128, stretch: false },
  line: { w: 30, h: 0.5 },
  rect: { w: 30, h: 20, stroke: 0.3, fill: false },
};

let label = structuredClone(NEW_LABEL);
let file = null; // { path, revision } of the open label
let saved = JSON.stringify(label); // to know what is not saved
let selected = null; // id
let undo = [];
let picture = null; // the last answer about the picture
let labels = [];
let readOnly = true; // until the server says otherwise
let socket = null;
let welcomed = false;
let saving = false; // the server tells about our own save before it answers it
let simulator = null;
let job = null; // what the server says about the last one

const isDirty = () => JSON.stringify(label) !== saved;
const nameOf = (path) => labels.find((entry) => entry.path === path)?.name ?? path.split("/").pop().replace(/\.niimbot\.json$/, "");
const round = (mm) => Math.round(mm * 100) / 100;

// ---------------------------------------------------------------------------------------------
// Server

class RequestError extends Error {
  constructor(status, body) {
    super(body?.error ?? `The server answered ${status}`);
    Object.assign(this, { status, reprint: body?.reprint });
  }
}

// Relative addresses: WorkMux serves the page under a prefix.
async function request(path, options) {
  let res;
  try {
    res = await fetch(`api/${path}`, options);
  } catch {
    throw new RequestError(0, { error: "The plugin cannot be reached. Is the window still open in WorkMux?" });
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new RequestError(res.status, body);
  return body;
}
const post = (path, body) => request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function connect() {
  const address = new URL("ws", location.href);
  address.protocol = address.protocol.replace("http", "ws");
  const ws = new WebSocket(address);
  ws.onmessage = ({ data }) => receive(JSON.parse(data));
  ws.onclose = () => {
    if (socket === ws) socket = null;
    showState();
    setTimeout(connect, RECONNECT_MS);
  };
  ws.onopen = () => {
    socket = ws;
    showState();
  };
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function receive(message) {
  if (message.type === "welcome") {
    readOnly = message.readOnly;
    document.body.classList.toggle("read-only", readOnly);
    $("connect-simulator").hidden = !message.simulator || readOnly;
    tellState();
    for (const result of results.values()) send(result);
    showLabels(message.labels);
    showJob(message.job);
    showPrinter();
    if (!welcomed) {
      welcomed = true;
      const first = labels.find((entry) => !entry.template);
      if (first && !isDirty()) openLabel(first.path);
      else show();
    }
  } else if (message.type === "labels") showLabels(message.labels);
  else if (message.type === "job") showJob(message.job);
  else jobMessages[message.type]?.(message);
}

let toldUnsaved = false;
function tellState() {
  if (readOnly) return;
  toldUnsaved = isDirty();
  send({ type: "state", page, printer: printer.info(), unsaved: toldUnsaved ? (file?.path ?? "a new label") : null });
}

// ---------------------------------------------------------------------------------------------
// Print jobs from the server. Every job is started at most once here too, whatever comes over the connection.

const accepted = new Map(); // id -> timer, jobs that wait for their label
const started = new Set(); // ids
const results = new Map(); // id -> message the server has not confirmed yet

const jobMessages = {
  offer({ job: id }) {
    const reason = !printer.info() ? "the printer is not connected in the window any more." : printer.printing || accepted.size ? "the window is still busy with an earlier print." : null;
    if (reason) return send({ type: "refuse", job: id, reason });
    accepted.set(id, setTimeout(() => accepted.delete(id), START_MS));
    send({ type: "accept", job: id });
  },
  async start({ job: id, ...order }) {
    if (!accepted.has(id) || started.has(id)) return;
    clearTimeout(accepted.get(id));
    accepted.delete(id);
    started.add(id);
    const result = { type: "result", job: id, ...(await printer.print(order, (copies) => send({ type: "progress", job: id, copies }))) };
    results.set(id, result);
    send(result);
    showPrinter();
  },
  ack: ({ job: id }) => results.delete(id),
};

function showJob(next) {
  job = next;
  $("job").textContent = job ? `${job.by === "bot" ? "Bot" : "Person"}: ${nameOf(job.path)}, ${job.copies}×. ${job.message}.`.replace(/\.\.$/, ".") : "";
  $("job").className = ["failed", "unknown", "cancelled"].includes(job?.state) ? "bad" : "";
  showPrinter();
}

async function print(reprint = false) {
  if (isDirty() || !file) await save();
  if (isDirty() || !file) return;
  try {
    const density = $("density").value;
    await post("print", { page, path: file.path, copies: Number($("copies").value), density: density ? Number(density) : undefined, paper: $("paper-kind").value, reprint });
  } catch (err) {
    if (!err.reprint) return notice(err.message);
    const again = await ask("The last print of this label broke off and it is not certain what came out. Look at the printer first. Print the label again?", { ok: "Print again" });
    if (again) await print(true);
  }
}

// ---------------------------------------------------------------------------------------------
// Printer

const printer = new Printer(() => {
  tellState();
  showPrinter();
});

async function connectPrinter(connecting) {
  notice();
  for (const button of $("connect").children) button.disabled = true;
  $("printer-state").textContent = "Connecting…";
  try {
    await connecting();
    if (printer.asksForTask) notice("niimbluelib does not know how this model prints. Choose its print protocol under Printer; when labels come out wrong, try another one.");
  } catch (err) {
    notice(connectProblem(err));
  }
  for (const button of $("connect").children) button.disabled = false;
  showPrinter();
}

function connectProblem(err) {
  if (err.name === "NotFoundError") return "No printer was chosen. Is it on, near and not connected to the NIIMBOT mobile app? When no list of devices appeared at all, as in the WorkMux desktop app, open WorkMux in Chrome or Edge.";
  if (err.name === "SecurityError") return `The browser forbids it: ${err.message}`;
  return `Cannot connect to the printer: ${err.message}. Turn it off and on, quit the NIIMBOT mobile app and other programs that use it, and try again.`;
}

async function connectSimulator() {
  if (!simulator) {
    const { Simulator } = await import("./simulator.js");
    simulator = new Simulator();
    simulator.addEventListener("printed", () => ($("simulator-pages").textContent = simulator.pages.length));
    window.niimbotSimulator = simulator; // for tests
  }
  $("simulator-fault").value = simulator.fault ?? "";
  await printer.use(new niimbluelib.NiimbotBluetoothClient(), { authorizedDevice: simulator.bluetoothDevice() }, "simulator");
}

function showPrinter() {
  const can = support();
  const info = printer.info();
  $("connect").hidden = readOnly || Boolean(info);
  $("connect-bluetooth").hidden = $("connect-other").hidden = !can.bluetooth;
  $("connect-usb").hidden = !can.usb;
  $("disconnect").hidden = !info;
  $("disconnect").disabled = printer.printing;
  $("simulator").hidden = info?.connection !== "simulator" && !simulator;
  $("task-row").hidden = !info || !printer.asksForTask;
  $("task").value = printer.task ?? "";

  if (readOnly) $("printer-state").textContent = "You may only watch in this window.";
  else if (!info) $("printer-state").textContent = "Not connected";
  else {
    const parts = [`${info.model} (${info.connection})`, `${info.dpi} dpi`, `prints ${round((info.head_px / info.dpi) * MM_PER_INCH)} mm wide`];
    if (info.battery_percent !== undefined) parts.push(`battery ${info.battery_percent} %`);
    if (info.cover_closed === false) parts.push("cover open");
    if (info.paper_loaded === false) parts.push("no paper");
    $("printer-state").textContent = parts.join(", ");
  }
  const only = can.bluetooth ? "This browser offers Bluetooth only; for USB use Chrome or Edge on a computer." : "This browser offers USB only.";
  $("printer-help").textContent = readOnly || info ? (info && info.dpi !== label.dpi ? `The label is set to ${label.dpi} dpi; it is printed at ${info.dpi} dpi. Set the resolution below to see it as printed.` : "") : (can.reason ?? (can.bluetooth && can.usb ? "Turn the printer on, quit the NIIMBOT mobile app and connect. Then keep this window open: prints of the bot go through it too." : only));

  const roll = info?.roll;
  $("use-roll").hidden = !roll || (roll.width === label.width && roll.height === label.height);
  if (roll) $("use-roll").textContent = `Use the size of the roll, ${roll.width} × ${roll.height} mm`;

  const density = info?.density ?? { min: 1, max: 5, default: 3 };
  // Only when it differs: a list the person has open would close with every message of the printer.
  if ($("density").dataset.range !== JSON.stringify(density)) {
    $("density").dataset.range = JSON.stringify(density);
    $("density").replaceChildren(new Option(`Default (${density.default})`, ""));
    for (let n = density.min; n <= density.max; n++) $("density").append(new Option(n, n));
  }
  $("density").value = label.print.density ?? "";
  $("paper-kind").value = label.print.paper;

  $("print-card").hidden = readOnly;
  const running = ["offered", "printing"].includes(job?.state);
  $("print").disabled = !info || !printer.task || running;
  $("print").textContent = running ? "Printing…" : !info ? "Connect a printer to print" : printer.task ? "Print" : "Choose the print protocol to print";
}

// ---------------------------------------------------------------------------------------------
// Labels

function showLabels(next) {
  labels = next;
  const group = (text, entries) => {
    const element = document.createElement("optgroup");
    element.label = text;
    element.append(...entries.map(({ path, name }) => new Option(name, path)));
    return element;
  };
  const select = $("labels");
  select.replaceChildren();
  if (!file) select.append(new Option("New label", ""));
  const [templates, own] = [labels.filter((entry) => entry.template), labels.filter((entry) => !entry.template)];
  if (own.length) select.append(group("Labels", own));
  if (templates.length) select.append(group("New from template", templates));
  select.value = file?.path ?? "";
  followFile();
}

// The open label changed on the server: the bot edited it, or it was uploaded.
async function followFile() {
  if (!file || saving) return;
  const entry = labels.find(({ path }) => path === file.path);
  if (entry?.revision === file.revision) return;
  if (!entry) return conflict(`${nameOf(file.path)} was deleted.`, false);
  if (isDirty()) return conflict("The bot or somebody else changed this label while you were editing it.", true);
  await openLabel(file.path);
}

function conflict(text, canLoad) {
  const actions = [["Save mine as a copy", () => saveAs()]];
  if (canLoad) actions.unshift(["Load the new one", () => openLabel(file.path, true)]);
  notice(text, actions);
}

async function openLabel(path, discard = false) {
  const shown = label;
  try {
    const answer = await request(`label?path=${encodeURIComponent(path)}`);
    // While it was on the way the person may have opened another label, or begun to edit this one.
    if (label !== shown) return;
    if (isDirty() && !discard) return file?.path === path ? conflict("The bot or somebody else changed this label while you were editing it.", true) : undefined;
    setLabel(answer.label, { path: answer.path, revision: answer.revision });
  } catch (err) {
    notice(err.message);
  }
}

function setLabel(next, nextFile) {
  const { format, version, ...content } = next;
  const same = file?.path === nextFile?.path;
  label = content;
  file = nextFile;
  saved = JSON.stringify(label);
  undo = [];
  if (!same || !label.elements.some(({ id }) => id === selected)) selected = null;
  notice();
  $("labels").value = file?.path ?? "";
  show();
  tellState();
}

async function leaveLabel() {
  return !isDirty() || ask("Your changes are not saved. Leave them?", { ok: "Discard changes" });
}

async function chooseLabel(path) {
  if (!(await leaveLabel())) return ($("labels").value = file?.path ?? "");
  if (!labels.find((entry) => entry.path === path)?.template) return openLabel(path, true);
  const shown = label;
  try {
    const template = await request(`label?path=${encodeURIComponent(path)}`);
    if (label !== shown) return;
    setLabel(template.label, null);
    saved = ""; // a new label, not saved anywhere yet
    showLabels(labels);
    show();
    tellState();
  } catch (err) {
    notice(err.message);
  }
}

async function save() {
  if (!file) return saveAs();
  await write(file.path, file.revision);
}

async function write(path, revision) {
  const content = JSON.stringify(label);
  saving = true;
  try {
    const answer = await post("label", { path, label, revision }).finally(() => (saving = false));
    file = answer;
    saved = content; // what was edited meanwhile stays unsaved
    notice();
    showLabels(labels.some((entry) => entry.path === answer.path) ? labels.map((entry) => (entry.path === answer.path ? { ...entry, revision: answer.revision } : entry)) : [{ ...answer, name: nameOf(answer.path), template: false }, ...labels]);
    showState();
    tellState();
    return true;
  } catch (err) {
    if (err.status !== 409) notice(err.message);
    else if (revision === null) notice(`${err.message}. Choose another name.`);
    else conflict("The bot or somebody else changed this label while you were editing it.", true);
    return false;
  }
}

async function saveAs() {
  const name = await ask("Name of the label", { input: file ? `${nameOf(file.path)} copy` : "label", ok: "Save" });
  if (name) await write(name, null);
}

async function saveTemplate() {
  const name = await ask("Name of the template", { input: file ? nameOf(file.path).split("/").pop() : "template", ok: "Save template" });
  if (!name) return;
  try {
    await post("label", { path: `templates/${name.replaceAll("/", "-")}`, label, revision: null });
    showState("Template saved");
  } catch (err) {
    notice(err.message);
  }
}

function download() {
  const link = document.createElement("a");
  link.href = picture.png;
  link.download = `${file ? nameOf(file.path).split("/").pop() : "label"}.png`;
  link.click();
}

// ---------------------------------------------------------------------------------------------
// Editor

let lastStep = null;
/** Changes the label; several changes with the same `step` in a row are one step of undo. */
function edit(change, step = null) {
  if (step === null || step !== lastStep) {
    undo.push(JSON.stringify(label));
    if (undo.length > MAX_UNDO) undo.shift();
  }
  lastStep = step;
  change();
  show();
  if (isDirty() !== toldUnsaved) tellState();
}

function undoStep() {
  if (!undo.length) return;
  label = JSON.parse(undo.pop());
  lastStep = null;
  if (!label.elements.some(({ id }) => id === selected)) selected = null;
  show();
  if (isDirty() !== toldUnsaved) tellState();
}

const element = () => label.elements.find(({ id }) => id === selected);

function newId(type) {
  let n = 1;
  while (label.elements.some(({ id }) => id === `${type}${n}`)) n++;
  return `${type}${n}`;
}

function add(type, values = {}) {
  const start = { ...START[type], ...values };
  const w = Math.min(start.w, label.width - 2);
  const h = Math.min(start.h, label.height - 2);
  const id = newId(type);
  edit(() => {
    label.elements.push({ type, id, x: round((label.width - w) / 2), y: round((label.height - h) / 2), rotation: 0, ...start, w, h });
    selected = id;
  });
}

async function addImage(chosen) {
  try {
    const { path } = await request(`image?name=${encodeURIComponent(chosen.name)}`, { method: "POST", headers: { "content-type": chosen.type }, body: chosen });
    add("image", { path });
  } catch (err) {
    notice(err.message);
  }
}

function removeSelected() {
  if (!element()) return;
  edit(() => (label.elements = label.elements.filter(({ id }) => id !== selected)));
  selected = null;
  show();
}

function move(index) {
  const moved = element();
  edit(() => {
    label.elements = label.elements.filter((e) => e !== moved);
    label.elements.splice(index, 0, moved);
  });
}

// Dragging a box, or the handle in its corner. Mouse, pen and touch alike.
function drag(event, box, resize) {
  event.preventDefault();
  event.stopPropagation();
  if (selected !== box.dataset.id) {
    selected = box.dataset.id;
    show();
  }
  const target = element();
  const mm = label.width / $("paper").clientWidth;
  const from = { ...target, left: event.clientX, top: event.clientY };
  const step = Symbol("drag");
  const snap = (value) => (event.altKey ? round(value) : Math.round(value / SNAP_MM) * SNAP_MM);
  const onMove = (moved) => {
    const dx = (moved.clientX - from.left) * mm;
    const dy = (moved.clientY - from.top) * mm;
    if (moved.pointerId !== event.pointerId || Math.hypot(dx, dy) < SNAP_MM / 2) return;
    // The label may have been loaded again under the drag.
    const current = element();
    if (!current) return stop();
    edit(() => {
      // A line stays as thin as it is.
      if (resize) Object.assign(current, { w: from.w < MIN_MM ? from.w : Math.max(MIN_MM, snap(from.w + dx)), h: from.h < MIN_MM ? from.h : Math.max(MIN_MM, snap(from.h + dy)) });
      else Object.assign(current, { x: snap(from.x + dx), y: snap(from.y + dy) });
    }, step);
  };
  const stop = () => {
    removeEventListener("pointermove", onMove);
    removeEventListener("pointerup", stop);
    removeEventListener("pointercancel", stop);
  };
  addEventListener("pointermove", onMove);
  addEventListener("pointerup", stop);
  addEventListener("pointercancel", stop);
}

function onKey(event) {
  if (readOnly || $("dialog").open || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
  if ((event.ctrlKey || event.metaKey) && event.key === "z") undoStep();
  else if ((event.ctrlKey || event.metaKey) && event.key === "s") save();
  else if (!element()) return;
  else if (event.key === "Delete" || event.key === "Backspace") removeSelected();
  else {
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!direction) return;
    const by = event.shiftKey ? 2 : SNAP_MM;
    edit(() => Object.assign(element(), { x: round(element().x + direction[0] * by), y: round(element().y + direction[1] * by) }), `keys ${selected}`);
  }
  event.preventDefault();
}

// ---------------------------------------------------------------------------------------------
// What is on the screen

function show() {
  showPaper();
  showFields();
  showState();
  showPrinter();
  $("width").value = label.width;
  $("height").value = label.height;
  $("dpi").value = label.dpi;
  $("undo").disabled = !undo.length;
  schedulePicture();
}

function showPaper() {
  const paper = $("paper");
  const room = $("desk").clientWidth - 24;
  const scale = Math.min(room / label.width, 420 / label.height, 14);
  paper.style.width = `${label.width * scale}px`;
  paper.style.height = `${label.height * scale}px`;
  const wrong = new Set(picture?.errors.map(({ id }) => id));
  const place = (node, x, y, w, h) => Object.assign(node.style, { left: `${(x / label.width) * 100}%`, top: `${(y / label.height) * 100}%`, width: `${(w / label.width) * 100}%`, height: `${(h / label.height) * 100}%` });
  const boxes = label.elements.map((e) => {
    const box = document.createElement("div");
    box.className = `box${e.id === selected ? " selected" : ""}${wrong.has(e.id) ? " wrong" : ""}`;
    box.dataset.id = e.id;
    place(box, e.x, e.y, e.w, e.h);
    box.addEventListener("pointerdown", (event) => drag(event, box, false));
    if (e.id === selected && !readOnly) {
      const handle = document.createElement("div");
      handle.className = "handle";
      handle.addEventListener("pointerdown", (event) => drag(event, box, true));
      box.append(handle);
    }
    return box;
  });
  // What the head of the printer does not reach.
  const info = printer.info();
  const head = ((info?.head_px ?? HEAD_PX[label.dpi]) / (info?.dpi ?? label.dpi)) * MM_PER_INCH;
  const [across, turned] = info?.direction === "left" ? [label.height, true] : [label.width, false];
  if (across > head) {
    const margin = (across - head) / 2;
    for (const at of [0, across - margin]) {
      const strip = document.createElement("div");
      strip.className = "margin";
      if (turned) place(strip, 0, at, label.width, margin);
      else place(strip, at, 0, margin, label.height);
      boxes.push(strip);
    }
  }
  paper.replaceChildren($("picture"), ...boxes);
  $("size").textContent = `${label.width} × ${label.height} mm, ${label.dpi} dpi`;
}

let fieldsOf = null; // the element the fields are for: they stay while it is edited, or the cursor would jump
function showFields() {
  const e = element();
  $("element-card").hidden = !e;
  if (!e) return (fieldsOf = null);
  if (fieldsOf !== e.id) {
    fieldsOf = e.id;
    $("element-title").textContent = `${NAMES[e.type]} (${e.id})`;
    $("element-fields").replaceChildren(...[...FIELDS[e.type], ...PLACE].map(field));
  }
  for (const input of $("element-fields").querySelectorAll("[data-key]")) {
    if (input === document.activeElement) continue;
    if (input.type === "checkbox") input.checked = e[input.dataset.key];
    else input.value = e[input.dataset.key] ?? "";
  }
}

function field([key, text, kind]) {
  const row = document.createElement("label");
  row.className = `field${kind === "check" ? " check" : ["area", "text"].includes(kind) ? " whole" : ""}`;
  let input;
  if (Array.isArray(kind)) {
    input = document.createElement("select");
    input.append(...kind.map((value) => new Option(value, value)));
  } else input = document.createElement(kind === "area" ? "textarea" : "input");
  if (kind === "check") input.type = "checkbox";
  if (kind === "number" || kind === "optional") Object.assign(input, { type: "number", step: "any" });
  input.dataset.key = key;
  input.addEventListener("input", () => {
    let value = kind === "check" ? input.checked : input.value;
    if (kind === "optional" && value === "") value = null;
    else if (kind === "number" || kind === "optional" || typeof kind[0] === "number") {
      if (value === "" || !Number.isFinite(Number(value))) return;
      value = Number(value);
    }
    edit(() => (element()[key] = value), `${selected} ${key}`);
  });
  row.append(...(kind === "check" ? [input, text] : [text, input]));
  return row;
}

function showState(text) {
  $("state").textContent = text ?? (!socket ? "Connecting to the plugin…" : isDirty() ? "Not saved" : file ? "Saved" : "");
  $("save").disabled = Boolean(file) && !isDirty();
}

let pictureTimer = null;
let drawing = false;
function schedulePicture() {
  clearTimeout(pictureTimer);
  pictureTimer = setTimeout(draw, PICTURE_MS);
}

// One request at a time; a change during it asks for another one.
async function draw() {
  if (drawing) return schedulePicture();
  drawing = true;
  const content = JSON.stringify(label);
  try {
    picture = readOnly && file ? await request(`picture?path=${encodeURIComponent(file.path)}`) : readOnly ? null : await post("picture", { label });
    if (picture) $("picture").src = picture.png;
    else $("picture").removeAttribute("src");
    showProblems([...(picture?.errors ?? []).map(({ id, message }) => ["error", `${id}: ${message}`]), ...(picture?.warnings ?? []).map((text) => ["warning", text])]);
    if (content === JSON.stringify(label)) showPaper();
  } catch (err) {
    showProblems([["error", err.message]]);
  }
  $("download").disabled = !picture;
  drawing = false;
}

function showProblems(problems) {
  $("problems").replaceChildren(
    ...problems.map(([kind, text]) => {
      const item = document.createElement("li");
      item.className = kind;
      item.textContent = text;
      return item;
    }),
  );
}

function notice(text = "", actions = []) {
  $("notice").hidden = !text;
  $("notice-text").textContent = text;
  $("notice-actions").replaceChildren(
    ...actions.map(([name, action]) => {
      const button = document.createElement("button");
      button.textContent = name;
      button.addEventListener("click", action);
      return button;
    }),
  );
}

let asked = Promise.resolve(); // the question before: its close event comes late and must not answer the next one
/** Asks in the page, because the desktop application has no prompt(). Gives the text, true, or null when cancelled. */
function ask(text, options) {
  asked = asked.then(() => showQuestion(text, options));
  return asked;
}

function showQuestion(text, { input, ok }) {
  const dialog = $("dialog");
  $("dialog-text").textContent = text;
  $("dialog-ok").textContent = ok;
  $("dialog-input").hidden = input === undefined;
  $("dialog-input").required = input !== undefined;
  $("dialog-input").value = input ?? "";
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue !== "ok" ? null : input === undefined || $("dialog-input").value.trim()), { once: true });
  });
}

// ---------------------------------------------------------------------------------------------
// Start

$("labels").addEventListener("change", ({ target }) => target.value && chooseLabel(target.value));
$("new").addEventListener("click", async () => {
  if (!(await leaveLabel())) return;
  setLabel(structuredClone(NEW_LABEL), null);
  showLabels(labels);
});
$("save").addEventListener("click", save);
$("save-as").addEventListener("click", saveAs);
$("save-template").addEventListener("click", saveTemplate);
$("undo").addEventListener("click", undoStep);
$("download").addEventListener("click", download);
for (const button of $("add").querySelectorAll("[data-add]")) {
  button.addEventListener("click", () => (button.dataset.add === "image" ? $("image-file").click() : add(button.dataset.add)));
}
$("image-file").addEventListener("change", ({ target }) => {
  if (target.files[0]) addImage(target.files[0]);
  target.value = "";
});
$("desk").addEventListener("pointerdown", () => {
  selected = null;
  show();
});
for (const key of ["width", "height", "dpi"]) {
  $(key).addEventListener("change", ({ target }) => {
    const value = Number(target.value);
    if (key !== "dpi" && !(value >= Number(target.min) && value <= Number(target.max))) return show();
    edit(() => (label[key] = value));
  });
}
$("density").addEventListener("change", ({ target }) => edit(() => (label.print.density = target.value ? Number(target.value) : null)));
$("paper-kind").addEventListener("change", ({ target }) => edit(() => (label.print.paper = target.value)));
$("to-back").addEventListener("click", () => move(0));
$("to-front").addEventListener("click", () => move(label.elements.length - 1));
$("duplicate").addEventListener("click", () => {
  const { id, type, x, y, ...values } = element();
  add(type, { ...values, x: x + 2, y: y + 2 });
});
$("delete").addEventListener("click", removeSelected);
$("dialog-cancel").addEventListener("click", () => $("dialog").close());

$("task").append(Object.assign(new Option("Choose…", ""), { disabled: true }), ...PRINT_TASKS.map((name) => new Option(name, name)));
$("task").addEventListener("change", ({ target }) => printer.chooseTask(target.value));
$("connect-bluetooth").addEventListener("click", () => connectPrinter(() => printer.connectBluetooth(false)));
$("connect-other").addEventListener("click", () => connectPrinter(() => printer.connectBluetooth(true)));
$("connect-usb").addEventListener("click", () => connectPrinter(() => printer.connectUsb()));
$("connect-simulator").addEventListener("click", () => connectPrinter(connectSimulator));
$("simulator-fault").addEventListener("change", ({ target }) => (simulator.fault = target.value || null));
$("disconnect").addEventListener("click", () => printer.disconnect());
$("use-roll").addEventListener("click", () => edit(() => Object.assign(label, { width: printer.info().roll.width, height: printer.info().roll.height })));
$("print").addEventListener("click", () => print());

addEventListener("keydown", onKey);
addEventListener("resize", showPaper);
addEventListener("beforeunload", (event) => {
  if (printer.printing || (isDirty() && !readOnly)) event.preventDefault();
});

show();
connect();
