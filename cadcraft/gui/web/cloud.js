// GENERATED from craft-common/gui/web/cloud.js by craft-common/sync.mjs — do not edit, run the sync instead.
// The cloud version of the window: noVNC for the picture, mouse and keyboard of the application on the machine, plus sound
// and clipboard.

import RFB from "./novnc/core/rfb.js";
import { $, wsUrl, RETRY_MS } from "./common.js";
import { CHECK_MS, PICTURE_MS, retryDelay, watchPicture } from "./first-frame.js";
import { startZoom } from "./zoom.js";

const XK_CONTROL_L = 0xffe3;
const XK_V = 0x76;
const IS_MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const CLIPBOARD_WAIT_MS = 500;
const REST_MS = 200; // the page keeps its size for this long before it asks for the desktop in it

let rfb = null; // the connection, from the first attempt until it ends
let ready = false; // it shows the application; until then nothing of the person is sent
let failures = 0; // connections in a row that ended without a picture
let problem = "";
let looking = null;
let retry = null;
let zoomer = null; // of zoom.js while this version is shown
let page = null; // { status(), changed() } of window.js while this version is shown

export function start(owner) {
  page = owner;
  $("clipboard").hidden = page.status().readOnly;
  zoomer = startZoom($("view"), place);
  connectAnew();
  return {
    reopened: connectAnew,
    statusChanged: controllersChanged,
    shown: () => ready,
    problem: () => problem,
    text: () => soundProblem,
    stop() {
      page = null;
      zoomer.stop();
      const old = rfb;
      forget();
      old?.disconnect();
      if (sound) $("sound").click();
      $("clip").hidden = true;
      $("clipboard").setAttribute("aria-expanded", "false");
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Screen

function connectAnew() {
  failures = 0;
  problem = "";
  connectScreen();
}

// One connection at a time. An event of an earlier one never touches the current one.
function connectScreen() {
  clearTimeout(retry);
  if (rfb || !page) return;
  const mine = new RFB($("screen"), wsUrl("vnc"), { shared: true });
  rfb = mine;
  // Not viewOnly for somebody who only watches: noVNC 1.7.0 then leaves clipboard data unread in the stream and loses
  // the connection. The server drops their input (rfb.mjs).
  mine.scaleViewport = true;
  askWhenReady();
  const sample = sampler($("screen").lastElementChild.querySelector("canvas"));
  const isShown = watchPicture();
  const end = Date.now() + PICTURE_MS;
  looking = setInterval(() => {
    if (isShown(sample(), Date.now())) showScreen();
    else if (Date.now() > end) mine.disconnect();
  }, CHECK_MS);
  mine.addEventListener("clipboard", (event) => rfb !== mine || page.status().readOnly || fromWindow(event.detail.text));
  mine.addEventListener("disconnect", () => rfb === mine && lostScreen());
}

function forget() {
  clearInterval(looking);
  clearTimeout(retry);
  clearTimeout(asking);
  rfb = null;
  ready = false;
  asked = "";
  machineText = null;
  pressed.clear();
  fence();
}

function showScreen() {
  clearInterval(looking);
  ready = true;
  failures = 0;
  page.changed();
  fence();
}

// Nothing of the person goes to the application before its picture is there and while they move the picture.
function fence() {
  const closed = $("screen").inert;
  $("screen").inert = !ready || !$("pan").hidden;
  if (closed && !$("screen").inert && $("clip").hidden) rfb.focus();
}

// By the size of the element, not a transformation: noVNC counts the position of the mouse from the size it knows.
function place({ zoom, x, y }) {
  Object.assign($("screen").style, { width: `${100 * zoom}%`, height: `${100 * zoom}%`, left: `${x}px`, top: `${y}px` });
  fence();
}

function lostScreen() {
  forget();
  const delay = retryDelay(++failures);
  if (delay === null) problem = "The picture of the application does not arrive. The application goes on running, try it again in a moment.";
  else retry = setTimeout(() => page.status().state === "open" && connectScreen(), delay);
  page.changed();
}

const pageSize = () => {
  const { width, height } = $("view").getBoundingClientRect();
  return [Math.floor(width), Math.floor(height)];
};

// Reads the picture through a small copy: reading the canvas itself would make the browser draw it slower.
function sampler(canvas) {
  const [columns, rows] = [64, 36];
  const context = Object.assign(document.createElement("canvas"), { width: columns, height: rows }).getContext("2d", { willReadFrequently: true });
  context.imageSmoothingEnabled = false;
  return () => {
    context.clearRect(0, 0, columns, rows);
    if (canvas.width && canvas.height) context.drawImage(canvas, 0, 0, columns, rows);
    const size = `${canvas.width}x${canvas.height}`;
    return { columns, rows, size, pixels: context.getImageData(0, 0, columns, rows).data, wants: page.status().readOnly ? size : pageSize().join("x") };
  };
}

// The desktop takes the size of the page of whoever works in it; a viewer sees it scaled. With several people who work in
// it the server decides whose request counts (web.mjs), so each page asks once: when it connects, when its size changes
// and when everybody else has left.
let asking = null;
let asked = ""; // the size this connection asked for last
let controllers = 0;

function askWhenReady() {
  clearTimeout(asking);
  if (!rfb || page.status().readOnly) return;
  // The display tells with its first picture that it can change its size.
  if (!rfb._supportsSetDesktopSize) asking = setTimeout(askWhenReady, CHECK_MS);
  else askForSize(...pageSize());
}

// noVNC's own request (resizeSession) repeats itself while the desktop differs from the page, and one that is larger than
// the page always does. The fields with _ are private in noVNC, whose version is pinned.
function askForSize(width, height) {
  if (!width || !height || asked === `${width}x${height}`) return;
  asked = `${width}x${height}`;
  RFB.messages.setDesktopSize(rfb._sock, width, height, rfb._screenID, rfb._screenFlags);
}

function controllersChanged() {
  const before = controllers;
  controllers = page.status().controllers;
  if (controllers > 1 || before < 2) return;
  asked = "";
  askWhenReady();
}

new ResizeObserver(() => {
  clearTimeout(asking);
  asking = setTimeout(askWhenReady, REST_MS);
}).observe($("view"));

// ---------------------------------------------------------------------------------------------
// Clipboard: directly where the browser allows it, the panel always

let machineText = null; // the clipboard on the machine, as far as this connection knows

function fromWindow(text) {
  machineText = text;
  $("clip-text").value = text;
  navigator.clipboard?.writeText(text).catch(() => {});
}

function toWindow(text) {
  if (!ready || text === machineText) return;
  machineText = text;
  rfb.clipboardPasteFrom(text);
}

$("clip-text").addEventListener("input", () => toWindow($("clip-text").value));

$("clipboard").onclick = () => {
  $("clip").hidden = !$("clip").hidden;
  $("clipboard").setAttribute("aria-expanded", String(!$("clip").hidden));
  if ($("clip").hidden) focusScreen();
  else $("clip-text").focus();
};

const focusScreen = () => ready && rfb.focus();

// Null when the browser refuses or keeps asking the person.
const readClipboard = () =>
  Promise.race([navigator.clipboard?.readText().catch(() => null) ?? null, new Promise((resolve) => setTimeout(resolve, CLIPBOARD_WAIT_MS, null))]);

async function paste(event) {
  const { shiftKey } = event;
  const mine = rfb;
  const text = await readClipboard();
  if (!ready || rfb !== mine) return;
  if (text) $("clip-text").value = text;
  if ($("clip-text").value) toWindow($("clip-text").value);
  // Control may be up again by now; Shift stays as noVNC sent it.
  rfb.sendKey(XK_CONTROL_L, "ControlLeft", true);
  rfb.sendKey(shiftKey ? XK_V - 0x20 : XK_V, "KeyV");
  if (!controlDown) rfb.sendKey(XK_CONTROL_L, "ControlLeft", false);
}

let controlDown = false;
const pressed = new Set(); // keys that went down since the picture is there

// Runs before noVNC's own handler: paste waits for the browser's clipboard, and Command on a Mac is Control.
function onKey(event) {
  if (!ready || page.status().readOnly || !$("screen").contains(event.target)) return;
  const take = () => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const down = event.type === "keydown";
  if (!down) pressed.delete(event.code);
  else if (!event.repeat) pressed.add(event.code);
  // Held since before the picture was there: it was not meant for what is there now.
  else if (!pressed.has(event.code)) return take();
  if (event.key === "Control") controlDown = down;
  if (IS_MAC && event.key === "Meta") {
    take();
    controlDown = down;
    rfb.sendKey(XK_CONTROL_L, "ControlLeft", down);
  } else if (down && event.code === "KeyV" && (event.ctrlKey || (IS_MAC && event.metaKey)) && !event.altKey) {
    take();
    if (!event.repeat) paste(event);
  }
}
window.addEventListener("keydown", onKey, true);
window.addEventListener("keyup", onKey, true);
window.addEventListener("blur", () => {
  controlDown = false;
  pressed.clear();
});

// ---------------------------------------------------------------------------------------------
// Sound: browsers allow it only after a click

let sound = null;
let soundProblem = "";

async function startSound() {
  const context = new AudioContext({ sampleRate: 48_000 });
  sound = { context, ws: null };
  await context.audioWorklet.addModule("audio-worklet.js");
  const player = new AudioWorkletNode(context, "pcm-player", { numberOfInputs: 0, outputChannelCount: [2] });
  player.connect(context.destination);
  const connect = () => {
    if (sound?.context !== context) return;
    const ws = new WebSocket(wsUrl("audio"));
    sound.ws = ws;
    ws.binaryType = "arraybuffer";
    ws.onmessage = (event) => player.port.postMessage(event.data, [event.data]);
    ws.onclose = () => setTimeout(connect, RETRY_MS);
  };
  connect();
}

$("sound").onclick = async () => {
  const on = !sound;
  try {
    if (on) await startSound();
    else {
      const { context, ws } = sound;
      sound = null;
      ws?.close();
      await context.close();
    }
  } catch (err) {
    sound = null;
    soundProblem = `Sound does not work in this browser: ${err.message}`;
    page?.changed();
    return;
  }
  $("sound").setAttribute("aria-pressed", String(on));
  $("sound").textContent = on ? "Turn sound off" : "Turn sound on";
  focusScreen();
};
