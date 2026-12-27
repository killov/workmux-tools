// GENERATED from craft-common/gui/web/window.js by craft-common/sync.mjs — do not edit, run the sync instead.
// The page of a plugin's window: its state, the switch between its versions and the version that is shown. cloud.js has
// the picture of the application on the machine, browser.js the application that runs in this browser.

import { $, wsUrl, RETRY_MS } from "./common.js";
import * as cloud from "./cloud.js";

const UPLOADED_MS = 20_000;

const LABELS = { opening: "Starting…", open: "", closing: "Closing…", closed: "The window is closed.", failed: "The window could not start.", crashed: "The window ended." };
const NOTES = {
  browser: "Your device draws the picture and plays the sound; the project, its files and the export stay on the machine.",
  cloud: "The application runs on the machine and you see its picture; slower, but it needs nothing from your device.",
};

let status = { state: "opening", message: "", readOnly: true, name: "", version: null, versions: [] };
let socket = null;
let view = null; // the version that is shown: { shown(), problem(), text(), reopened(), statusChanged(), stop() }
let viewVersion = null;
let views = Promise.resolve();

function showStatus() {
  const { state, message, readOnly, name, version, versions } = status;
  document.title = name || "Window";
  const problem = state === "open" ? (view?.problem() ?? "") : "";
  const connecting = state === "open" && !problem && !view?.shown();
  const text = [connecting ? "Connecting…" : LABELS[state], message].filter(Boolean).join(" ");
  const failed = state === "crashed" || state === "failed";
  $("state").textContent = [name, readOnly && "view only", text, view?.text()].filter(Boolean).join(" · ");
  // The line is cut off at the end of the bar.
  $("state").title = message;
  $("notice").hidden = Boolean(view?.shown()) && !failed && !problem;
  $("notice-text").textContent = problem || text;
  $("start").hidden = !problem && (readOnly || !failed);
  $("use-cloud").hidden = !problem || readOnly || version === "cloud";
  $("versions").hidden = $("version-note").hidden = versions.length < 2;
  for (const button of $("versions").children) {
    button.setAttribute("aria-checked", String(button.dataset.version === version));
    button.disabled = readOnly;
  }
  $("version-note").textContent = NOTES[version] ?? "";
  document.body.dataset.version = version ?? "";
}

// Shows the version the window runs in; the other one ends completely. One change at a time. `reopened` = the window was
// not open before this status.
function follow(reopened = false) {
  views = views.then(async () => {
    const wanted = status.version;
    if (status.state !== "open" && wanted === viewVersion) return;
    if (status.state === "open" && wanted === viewVersion && view) return reopened ? view.reopened() : view.statusChanged();
    view?.stop();
    view = null;
    viewVersion = null;
    if (status.state !== "open") return showStatus();
    viewVersion = wanted;
    if (wanted === "cloud") view = cloud.start({ status: () => status, changed: showStatus });
    else if (wanted === "browser") view = (await import("./browser.js")).start({ status: () => status, changed: showStatus });
    showStatus();
  });
}

function connectStatus() {
  socket = new WebSocket(wsUrl("status"));
  socket.onmessage = (event) => {
    const reopened = status.state !== "open";
    status = JSON.parse(event.data);
    showStatus();
    follow(reopened);
  };
  socket.onclose = () => {
    // The version in the browser goes on without a connection and sends its changes later.
    if (viewVersion !== "browser") {
      status = { ...status, state: "closed", message: "" };
      showStatus();
    }
    setTimeout(connectStatus, RETRY_MS);
  };
}

const tell = (text) => socket.readyState === WebSocket.OPEN && socket.send(text);

$("start").onclick = () => {
  if (!view?.problem()) return tell("start");
  view.stop();
  view = null;
  follow();
};
$("use-cloud").onclick = () => tell("cloud");
$("versions").onclick = (event) => event.target.dataset.version && tell(event.target.dataset.version);

// ---------------------------------------------------------------------------------------------
// WorkMux around the page tells about a file somebody uploaded into /work

let uploadedTimer = null;

window.addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.source !== parent) return;
  const { type, path } = event.data ?? {};
  if (type !== "workmux:file-uploaded" || typeof path !== "string") return;
  $("uploaded").textContent = viewVersion === "browser" ? `Uploaded into /work: ${path}. Ask the bot to import it, or use Add files.` : `Uploaded into /work: ${path}. Open it with the application's own dialog.`;
  clearTimeout(uploadedTimer);
  uploadedTimer = setTimeout(() => ($("uploaded").textContent = ""), UPLOADED_MS);
});

showStatus();
connectStatus();
