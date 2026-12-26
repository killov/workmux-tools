// GENERATED from craft-common/gui/web/cloud.js by craft-common/sync.mjs — do not edit, run the sync instead.
// The cloud version of the window: noVNC for the picture, mouse and keyboard of the application on the machine, plus sound
// and clipboard.

import RFB from "./novnc/core/rfb.js";
import { $, wsUrl, RETRY_MS } from "./common.js";
import { CHECK_MS, PICTURE_MS, retryDelay, watchPicture } from "./first-frame.js";

const XK_CONTROL_L = 0xffe3;
const XK_V = 0x76;
const IS_MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const CLIPBOARD_WAIT_MS = 500;
const CLAIM_MS = 1_000;

let rfb = null; // the connection, from the first attempt until it ends
let ready = false; // it shows the application; until then nothing of the person is sent
let failures = 0; // connections in a row that ended without a picture
let problem = "";
let looking = null;
let retry = null;
let page = null; // { status(), changed() } of window.js while this version is shown

export function start(owner) {
  page = owner;
  $("clipboard").hidden = page.status().readOnly;
  $("screen").inert = true;
  connectAnew();
  return {
    reopened: connectAnew,
    statusChanged: fitDesktop,
    shown: () => ready,
    problem: () => problem,
    text: () => soundProblem,
    stop() {
      page = null;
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
  claimDesktop();
  const sample = sampler($("screen").lastElementChild.querySelector("canvas"));
  const isShown = watchPicture();
  const end = Date.now() + PICTURE_MS;
  looking = setInterval(() => {
    if (isShown(sample(), Date.now())) showScreen();
    else if (Date.now() > end) mine.disconnect();
  }, CHECK_MS);
  mine.addEventListener("connect", claimDesktop);
  mine.addEventListener("clipboard", (event) => rfb !== mine || page.status().readOnly || fromWindow(event.detail.text));
  mine.addEventListener("disconnect", () => rfb === mine && lostScreen());
}

function forget() {
  clearInterval(looking);
  clearTimeout(retry);
  rfb = null;
  ready = false;
  machineText = null;
  pressed.clear();
  $("screen").inert = true;
}

function showScreen() {
  clearInterval(looking);
  ready = true;
  failures = 0;
  $("screen").inert = false;
  page.changed();
  if ($("clip").hidden) rfb.focus();
}

function lostScreen() {
  forget();
  const delay = retryDelay(++failures);
  if (delay === null) problem = "The picture of the application does not arrive. The application goes on running, try it again in a moment.";
  else retry = setTimeout(() => page.status().state === "open" && connectScreen(), delay);
  page.changed();
}

const pageSize = () => {
  const { width, height } = $("screen").getBoundingClientRect();
  return `${Math.floor(width)}x${Math.floor(height)}`;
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
    return { columns, rows, size, pixels: context.getImageData(0, 0, columns, rows).data, wants: page.status().readOnly ? size : pageSize() };
  };
}

// The desktop takes the size of the browser window of whoever works in it; a viewer sees it scaled. With several people
// who work in it only the one whose window opened or changed last asks, and only for a moment: noVNC repeats its request
// when somebody else's came first, and two pages would resize the desktop in turns for ever.
let claim = null;

function claimDesktop() {
  clearTimeout(claim);
  claim = setTimeout(() => {
    claim = null;
    fitDesktop();
  }, CLAIM_MS);
  fitDesktop();
}

function fitDesktop() {
  if (rfb) rfb.resizeSession = !page.status().readOnly && (claim !== null || page.status().controllers < 2);
}

new ResizeObserver(claimDesktop).observe($("screen"));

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
