// GENERATED from craft-common/gui/web/window.js by craft-common/sync.mjs — do not edit, run the sync instead.
// The page of a plugin's window: noVNC for the picture, mouse and keyboard, plus sound, clipboard and state.

import RFB from "./novnc/core/rfb.js";

const $ = (id) => document.getElementById(id);
const wsUrl = (name) => new URL(name, location.href.replace(/^http/, "ws").replace(/[?#].*$/, "")).href;

const XK_CONTROL_L = 0xffe3;
const XK_V = 0x76;
const IS_MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const CLIPBOARD_WAIT_MS = 500;
const RETRY_MS = 1_000;
const UPLOADED_MS = 20_000;

const LABELS = { opening: "Starting…", open: "", closing: "Closing…", closed: "The window is closed.", failed: "The window could not start.", crashed: "The window ended." };

let status = { state: "opening", message: "", readOnly: true, name: "" };
let rfb = null;

// ---------------------------------------------------------------------------------------------
// State

function showStatus() {
  const { state, message, readOnly, name } = status;
  document.title = name || "Window";
  const text = [LABELS[state], message].filter(Boolean).join(" ");
  $("state").textContent = [name, readOnly && "view only", text].filter(Boolean).join(" · ");
  $("notice").hidden = Boolean(rfb) && state !== "crashed" && state !== "failed";
  $("notice-text").textContent = text || "Connecting…";
  $("start").hidden = readOnly || !(state === "crashed" || state === "failed");
  $("clipboard").hidden = readOnly;
}

function connectStatus() {
  const ws = new WebSocket(wsUrl("status"));
  ws.onmessage = (event) => {
    status = JSON.parse(event.data);
    showStatus();
    if (status.state === "open") connectScreen();
  };
  ws.onclose = () => {
    status = { ...status, state: "closed", message: "" };
    showStatus();
    setTimeout(connectStatus, RETRY_MS);
  };
  $("start").onclick = () => ws.send("start");
}

// ---------------------------------------------------------------------------------------------
// Screen

function connectScreen() {
  if (rfb) return;
  const mine = new RFB($("screen"), wsUrl("vnc"), { shared: true });
  rfb = mine;
  // Not viewOnly for somebody who only watches: noVNC 1.7.0 then leaves clipboard data unread in the stream and loses
  // the connection. The server drops their input (rfb.mjs).
  // The desktop takes the size of the browser window of whoever works in it; a viewer sees it scaled.
  mine.resizeSession = !status.readOnly;
  mine.scaleViewport = true;
  mine.addEventListener("connect", () => {
    showStatus();
    mine.focus();
  });
  mine.addEventListener("clipboard", (event) => status.readOnly || fromWindow(event.detail.text));
  mine.addEventListener("disconnect", () => {
    rfb = null;
    showStatus();
    setTimeout(() => status.state === "open" && connectScreen(), RETRY_MS);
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
  if (!rfb || status.readOnly || !$("screen").contains(event.target)) return;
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
    $("state").textContent = `Sound does not work in this browser: ${err.message}`;
    return;
  }
  $("sound").setAttribute("aria-pressed", String(on));
  $("sound").textContent = on ? "Turn sound off" : "Turn sound on";
  rfb?.focus();
};

// ---------------------------------------------------------------------------------------------
// WorkMux around the page tells about a file somebody uploaded into /work

let uploadedTimer = null;

window.addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.source !== parent) return;
  const { type, path } = event.data ?? {};
  if (type !== "workmux:file-uploaded" || typeof path !== "string") return;
  $("uploaded").textContent = `Uploaded into /work: ${path}. Open it with the application's own dialog.`;
  clearTimeout(uploadedTimer);
  uploadedTimer = setTimeout(() => ($("uploaded").textContent = ""), UPLOADED_MS);
});

showStatus();
connectStatus();
