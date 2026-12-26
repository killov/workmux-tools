// GENERATED from craft-common/gui/web/cloud.js by craft-common/sync.mjs — do not edit, run the sync instead.
// The cloud version of the window: noVNC for the picture, mouse and keyboard of the application on the machine, plus sound
// and clipboard.

import RFB from "./novnc/core/rfb.js";
import { $, wsUrl, RETRY_MS } from "./common.js";

const XK_CONTROL_L = 0xffe3;
const XK_V = 0x76;
const IS_MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const CLIPBOARD_WAIT_MS = 500;

let rfb = null;
let page = null; // { status(), changed() } of window.js while this version is shown

export function start(owner) {
  page = owner;
  $("clipboard").hidden = page.status().readOnly;
  connectScreen();
  return {
    reopened: connectScreen,
    shown: () => Boolean(rfb),
    problem: () => "",
    text: () => soundProblem,
    stop() {
      page = null;
      rfb?.disconnect();
      if (sound) $("sound").click();
      $("clip").hidden = true;
      $("clipboard").setAttribute("aria-expanded", "false");
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Screen

function connectScreen() {
  if (rfb || !page) return;
  const mine = new RFB($("screen"), wsUrl("vnc"), { shared: true });
  rfb = mine;
  // Not viewOnly for somebody who only watches: noVNC 1.7.0 then leaves clipboard data unread in the stream and loses
  // the connection. The server drops their input (rfb.mjs).
  // The desktop takes the size of the browser window of whoever works in it; a viewer sees it scaled.
  mine.resizeSession = !page.status().readOnly;
  mine.scaleViewport = true;
  mine.addEventListener("connect", () => {
    page?.changed();
    mine.focus();
  });
  mine.addEventListener("clipboard", (event) => page?.status().readOnly || fromWindow(event.detail.text));
  mine.addEventListener("disconnect", () => {
    rfb = null;
    page?.changed();
    setTimeout(() => page?.status().state === "open" && connectScreen(), RETRY_MS);
  });
}

// ---------------------------------------------------------------------------------------------
// Clipboard: directly where the browser allows it, the panel always

function fromWindow(text) {
  $("clip-text").value = text;
  navigator.clipboard?.writeText(text).catch(() => {});
}

$("clip-text").addEventListener("input", () => rfb?.clipboardPasteFrom($("clip-text").value));

$("clipboard").onclick = () => {
  $("clip").hidden = !$("clip").hidden;
  $("clipboard").setAttribute("aria-expanded", String(!$("clip").hidden));
  if ($("clip").hidden) rfb?.focus();
  else $("clip-text").focus();
};

// Null when the browser refuses or keeps asking the person.
const readClipboard = () =>
  Promise.race([navigator.clipboard?.readText().catch(() => null) ?? null, new Promise((resolve) => setTimeout(resolve, CLIPBOARD_WAIT_MS, null))]);

async function paste(event) {
  const { shiftKey } = event;
  const text = await readClipboard();
  if (!rfb) return;
  if (text && text !== $("clip-text").value) {
    $("clip-text").value = text;
    rfb.clipboardPasteFrom(text);
  }
  // Control may be up again by now; Shift stays as noVNC sent it.
  rfb.sendKey(XK_CONTROL_L, "ControlLeft", true);
  rfb.sendKey(shiftKey ? XK_V - 0x20 : XK_V, "KeyV");
  if (!controlDown) rfb.sendKey(XK_CONTROL_L, "ControlLeft", false);
}

let controlDown = false;

// Runs before noVNC's own handler: paste waits for the browser's clipboard, and Command on a Mac is Control.
function onKey(event) {
  if (!rfb || !page || page.status().readOnly || !$("screen").contains(event.target)) return;
  const take = () => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const down = event.type === "keydown";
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
window.addEventListener("blur", () => (controlDown = false));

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
  rfb?.focus();
};
