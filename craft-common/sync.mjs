#!/usr/bin/env node
// Copies the shared Craft plugin base into every plugin folder with a craft.json.
//
//   node craft-common/sync.mjs [--check] [<dir>...]
//
// WorkMux builds each plugin from its own folder only, so a Craft plugin carries its own copy of server.mjs,
// meminfo.c, package.json and package-lock.json, and a Dockerfile rendered from Dockerfile.in with the values of its
// craft.json. A craft.json with `gui` also gets the window: the marked blocks of server.mjs and Dockerfile.in
// (blocks.mjs) and a copy of gui/, with `gui.web` also what runs the application in the browser, with `gui.agent` what works through its own AI agent. A plugin with a server.mjs of its own has a gui.json instead (the value of `gui`) and
// gets only the copy of gui/. Without <dir> every root folder with a craft.json or gui.json is synced. --check writes
// nothing and exits 1 when a generated file differs from what this script would write.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { renderBlocks } from "./blocks.mjs";

const COMMON = path.dirname(fileURLToPath(import.meta.url));
// The tests sync a folder of their own.
const ROOT = process.env.CRAFT_SYNC_ROOT || path.dirname(COMMON);
const codeHeader = (file) => `// GENERATED from craft-common/${file} by craft-common/sync.mjs — do not edit, run the sync instead.\n`;
const DOCKERFILE_HEADER = "# GENERATED from craft-common/Dockerfile.in by craft-common/sync.mjs — do not edit, change craft.json and run the sync.\n";
const SHA256_RE = /^[0-9a-f]{64}$/;

const read = (file) => fs.readFileSync(path.join(COMMON, file), "utf8");

const readJson = (dir, file) => JSON.parse(fs.readFileSync(path.join(ROOT, dir, file), "utf8"));

const isText = (v) => typeof v === "string" && v !== "";
const isTextList = (v) => Array.isArray(v) && v.every(isText);
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
// Tool calls and keys of the document; an application with `gui.autosave` moves it through its own recovery.
const GUI_CALLS = ["inspect", "saveCopy", "open", "markDirty"];
const GUI_STATE = ["path", "revision", "dirty"];
const AUTOSAVE_CALLS = ["inspect", "saveCopy", "new", "open", "recover"];
const AUTOSAVE_STATE = ["folder", "name", "revision", "dirty"];
const DIALOG_CALLS = ["ui", "dismiss"];
const isCall = (v) => isText(v?.name) && isObject(v.arguments);
const isCallList = (v) => Array.isArray(v) && v.length > 0 && v.every(isCall);
const isRequest = (v) => isText(v?.method) && isObject(v.params);
// Two of the calls can be a list; the copy can also come as bytes.
const hasCall = (calls, name) => {
  if (name === "inspect" && isCallList(calls.inspect)) return true;
  if (name === "dismiss" && Array.isArray(calls.dismiss)) return calls.dismiss.every((v) => isCall(v) || isRequest(v));
  return isCall(name === "saveCopy" && calls.read ? calls.read : calls[name]);
};
const hasCalls = (calls, names) => names.every((c) => hasCall(calls, c));
// Calls that come all or not at all.
const together = (calls, names) => !names.some((c) => calls[c]) || hasCalls(calls, names);
const isPattern = (v) => {
  try {
    return isText(v) && Boolean(new RegExp(v));
  } catch {
    return false;
  }
};
const isRelative = (v) => isText(v) && !v.startsWith("/") && !v.split("/").includes("..");
// Files of gui/ that only a window with `gui.web` needs.
const WEB_FILES = ["gui/browser.mjs", "gui/control.mjs", "gui/web/browser.js", "gui/web/frame.js"];
// … and those for a window with `gui.agent`.
const AGENT_FILES = ["gui/agent.mjs", "gui/investigation.mjs"];
const WEB_COMMANDS = ["inspect", "saveCopy", "saveAs", "markDirty"];
const INLINE_COMMANDS = ["inspect", "read", "new", "close", "open", "saveAs", "openAsNew", "markDirty"];
const isSteps = (v) => Array.isArray(v) && v.length > 0 && v.every((step) => isText(step?.id ?? step?.method) && (step.params === undefined || isObject(step.params)));
const isWebFile = (v) => isObject(v) && Object.keys(v).every((key) => ["backup", "convert"].includes(key)) && (v.backup === undefined || isText(v.backup)) && (v.convert === undefined || (isTextList(v.convert) && ["{from}", "{to}"].every((key) => v.convert.includes(key))));
// Every key of `gui.web` and its check, which also gets the whole `gui.web` and `gui`; those that take undefined are optional
// (README, "In the browser").
const WEB_KEYS = {
  sha256: [(v) => SHA256_RE.test(v), "must be the 64 hex digits of <app>-web-<version>.zip from SHA256SUMS.txt"],
  api: [(v) => /^[a-z][A-Za-z0-9]*$/.test(v), "must be the name of the application's object in the page"],
  commands: [(v, web, gui) => isObject(v) && (v.read ? INLINE_COMMANDS : WEB_COMMANDS).every((c) => isSteps(v[c])) && (!v.fit || isSteps(v.fit)) && (v.openAsNew ? isSteps(v.openAsNew) : Boolean(web.standalone)) && (!v.read || (Boolean(gui.calls?.close) && !web.standalone)), `must have a list of {id, params} or {method, params} for ${WEB_COMMANDS.join(", ")} and, without standalone, openAsNew, or, with calls.close, for ${INLINE_COMMANDS.join(", ")}; fit is optional`],
  standalone: [(v) => v === undefined || v === true, "must be true or left out"],
  settings: [(v) => v === undefined || (isObject(v) && Object.entries(v).every(([name, value]) => isRelative(name) && name.endsWith(".json") && isObject(value))), "must map .json files to objects"],
  page: [(v) => v === undefined || isTextList(v), "must be a list of tools and command ids"],
  context: [(v, web, gui) => v === undefined || (isObject(v) && isSteps(v.restore) && (gui.context ? !v.inspect && !v.keys : isSteps(v.inspect) && isObject(v.keys) && Object.values(v.keys).every(isText))), "must have inspect, keys and restore, only restore with gui.context"],
  files: [(v, web) => v === undefined || (Boolean(web.commands?.read) && isObject(v) && Object.values(v).every(isWebFile)), "must map extensions to {backup, convert}, both optional, convert with {from} and {to}, only with commands.read"],
  run: [(v) => isObject(v) && isText(v.name) && isObject(v.arguments), "must be the tool call {name, arguments} that runs the command {id} with {params}"],
  openAccept: [(v, web) => v === undefined || (isText(v) && Boolean(web.commands?.read)), "must be the accept attribute of the application's own dialog that opens a project, only with commands.read"],
  export: [(v, web, gui) => isObject(v) && isSteps(v.steps) && v.steps.length === 1 && /^[a-z0-9]+$/.test(v.extension) && [v.progress, v.error].every((key) => (gui.jobStarted ? isText(key) : key === undefined)), "must have steps with one command and extension, with jobStarted also progress and error"],
  direct: [isTextList, "must be a list of tools and command ids"],
  outputs: [isTextList, "must be a list of tools and command ids"],
  machine: [isTextList, "must be a list of tools and command ids"],
  undo: [(v) => v === undefined || isTextList(v), "must be a list of command ids"],
  discardCommands: [isTextList, "must be a list of command ids"],
};
// The check of a key that only an application without `gui.autosave` has.
const plain = (valid) => (v, gui) => (gui.autosave ? v === undefined : valid(v));
const withRecovery = (valid) => (v, gui) => (gui.recovery ? valid(v) : v === undefined);
// The check of a key that goes with the call `name`.
const withCall = (name, valid) => (v, gui) => (gui.calls?.[name] ? valid(v) : v === undefined);
const withJobs = (v, gui) => (gui.calls?.jobs ? isText(v) || (v === undefined && Boolean(gui.jobList)) : v === undefined);
// Every key of `gui` and its check, which also gets the whole `gui` (README, "The `gui` key").
const GUI_KEYS = {
  port: [(v) => Number.isInteger(v) && v > 1023 && v < 65536 && v !== 8080, "must be a port above 1023 other than 8080"],
  command: [(v) => /^[a-z0-9][a-z0-9_-]*$/.test(v), "must be the name of the desktop program"],
  args: [(v) => isTextList(v) && v.some((a) => a.includes("{port}")), "must be a list of arguments with {port}"],
  emptyArgs: [withRecovery(isTextList), "must be a list of arguments, only with recovery"],
  openArgs: [withRecovery((v) => isTextList(v) && v.includes("{path}")), 'must be a list of arguments with "{path}", only with recovery'],
  recovery: [(v, gui) => (gui.autosave || !(v || gui.emptyArgs || gui.openArgs) ? v === undefined : isObject(v) && isTextList(v.args) && isText(v.dir) && v.dir.includes("/") && isText(v.snapshot) && isText(v.session) && isObject(v.content)), "must have args, dir (below a folder of its own), snapshot, session and content when there are emptyArgs and openArgs, none with autosave"],
  autosave: [(v, gui) => v === undefined || (isObject(v) && ["path", "name", "time"].every((k) => isText(v[k])) && isRelative(v.tabs) && !gui.web), "must have path, name and time (keys of the session file) and tabs (a folder in HOME), without web"],
  crashCopies: [plain((v) => v === undefined || (isObject(v) && isRelative(v.dir) && isPattern(v.name) && (v.title === undefined || isText(v.title)))), "must have dir (a folder in HOME) and name (a regular expression with the name as its group), title is optional, not with autosave"],
  bridge: [(v) => isObject(v) && isTextList(v.args) && v.args.some((a) => a.includes("{port}")) && ["tokenEnv", "tokenFile", "token"].filter((key) => key in v).length === 1 && (/^[A-Z][A-Z0-9_]*$/.test(v.tokenEnv) || (isText(v.tokenFile) && /^[\w.{}-]+$/.test(v.tokenFile) && v.tokenFile.includes("{port}")) || v.token === false), "must have args with {port} and one of tokenEnv, tokenFile (a file name with {port}) and token, which is false"],
  extension: [(v) => /^[a-z0-9]+$/.test(v), "must be a file extension without the dot"],
  maxBytes: [(v) => v === undefined || (Number.isInteger(v) && v > 0), "must be a number of bytes"],
  calls: [
    (v, gui) => isObject(v) && hasCalls(v, gui.autosave ? AUTOSAVE_CALLS : GUI_CALLS) && (!v.jobs || isCall(v.jobs)) && ["prepare", "fit"].every((c) => !v[c] || isCall(v[c])) && (!v.inspectWindow || isCallList(v.inspectWindow)) && together(v, DIALOG_CALLS) && (!v.openAsNew || isCall(v.openAsNew)) && (Boolean(gui.recovery) || isCall(v.new)) && (!v.close || isCall(v.close)) && (!v.switch || (isCall(v.switch) && isCall(v.close))),
    `must have {name, arguments} for ${GUI_CALLS.join(", ")} (with autosave ${AUTOSAVE_CALLS.join(", ")}), openAsNew, jobs, prepare, fit and inspectWindow (a list) are optional, ${DIALOG_CALLS.join(" and ")} come together, an application without recovery needs new, one with tabs also close; switch is optional and only with close`,
  ],
  state: [(v, gui) => isObject(v) && (gui.autosave ? AUTOSAVE_STATE : GUI_STATE).every((k) => (k === "revision" && gui.contentRevision ? v[k] === undefined : isText(v[k]))) && (v.name === undefined || isText(v.name)), `must name the keys of ${GUI_STATE.join(", ")} (with autosave ${AUTOSAVE_STATE.join(", ")}) in the answer of inspect, no revision with contentRevision; name is optional`],
  emptyState: [(v, gui) => v === undefined || (isObject(v) && Object.keys(v).length > 0 && Object.keys(v).every((key) => isText(gui.state?.[key]))), "must map keys of state to their value in an empty document"],
  viewKeys: [(v, gui) => v === undefined || (Boolean(gui.contentRevision) && !gui.web?.commands?.read && isTextList(v) && v.length > 0), "must be a list of keys of the document, only with contentRevision and without web.commands.read"],
  windowState: [(v, gui) => (gui.calls?.inspectWindow ? isObject(v) && Object.values(v).every(isText) : v === undefined), "must name the keys that differ from state in the answer of inspectWindow, only with that call"],
  context: [(v, gui) => v === undefined || (!gui.recovery && isObject(v) && isObject(v.keys) && Object.values(v.keys).every(isText) && (v.inside === undefined || isText(v.inside)) && isCallList(v.restore)), "must have keys and restore (a list of {name, arguments}), inside is optional, not with recovery"],
  results: [(v, gui) => v === undefined || (isObject(v) && isText(v.list) && isTextList(v.keys) && v.keys.length > 0 && (gui.exports ? isCall(v.settle) : v.settle === undefined)), "must have list (a key of the document) and keys (of its items), with exports also settle ({name, arguments})"],
  busy: [(v) => v === undefined || isText(v), "must name a key in the answer of inspect"],
  contentRevision: [plain((v) => v === undefined || v === true), "must be true or left out, not with autosave"],
  copyInWork: [plain((v) => v === undefined || v === true), "must be true or left out, not with autosave"],
  noDocument: [withCall("close", isText), "must be a part of the error of inspect when no document is open, only with calls.close"],
  trustDirty: [(v) => v === undefined || v === true, "must be true or left out"],
  sameDocument: [(v) => isTextList(v) && v.length > 0, "must be a list of keys of state"],
  untouchedRevision: [Number.isInteger, "must be an integer"],
  untouchedName: [(v) => v === undefined || isText(v), "must be the name of the empty document"],
  jobList: [(v, gui) => v === undefined || (Boolean(gui.calls?.jobs) && isText(v)), "must name a key in the answer of jobs, only with calls.jobs"],
  jobFinished: [withJobs, "must name a key of a job, only with calls.jobs, optional with jobList"],
  jobStarted: [withJobs, "must name the key of the job in the answer of a call that started one, only with calls.jobs, optional with jobList"],
  dialogs: [withCall("ui", (v) => isTextList(v) && v.length > 0), "must be a list of keys in the answer of ui, only with calls.ui"],
  dialogResult: [(v, gui) => v === undefined || (!gui.typed && Boolean(gui.calls?.ui) && isText(v)), "must name a key, only with calls.ui and without typed"],
  blockingDialogs: [(v) => v === undefined || v === true, "must be true or left out"],
  typed: [(v) => v === undefined || (isObject(v) && isObject(v.tools) && Object.values(v.tools).every(isText) && isCall(v.list) && isPattern(v.code)), "must have tools (name to the argument with the text), list (a tool call) and code (a regular expression)"],
  scripts: [(v) => v === undefined || (isObject(v) && Object.values(v).every(isText)), "must map tools and command ids to the argument with the script"],
  openCommands: [(v) => v === undefined || isTextList(v), "must be a list of tools and command ids"],
  exports: [(v) => v === undefined || (isTextList(v) && v.length > 0), "must be a list of command ids"],
  discardCommands: [isTextList, "must be a list of command ids"],
  settings: [(v) => v === undefined || (isObject(v) && Object.values(v).every(isObject)), "must map files in HOME to JSON objects"],
  blockedHosts: [(v) => v === undefined || isTextList(v), "must be a list of host names"],
  minSize: [(v) => v === undefined || (isObject(v) && [v.width, v.height].every((n) => Number.isInteger(n) && n > 0)), "must have width and height in pixels"],
  web: [(v) => v === undefined || isObject(v), "must be an object"],
};
// The keys of `gui` for an application whose own AI agent takes the calls (README, "Through the application's agent").
const AGENT_KEYS = {
  port: GUI_KEYS.port,
  command: GUI_KEYS.command,
  args: [isTextList, "must be a list of arguments"],
  blockedHosts: GUI_KEYS.blockedHosts,
  minSize: GUI_KEYS.minSize,
  agent: [(v) => isObject(v), "must be an object"],
};
const AGENT_VALUES = {
  files: [(v) => isObject(v) && Object.entries(v).every(([name, text]) => isRelative(name) && isText(text)) && Object.values(v).some((text) => text.includes("{url}")), "must map files in HOME to their text, one of them with {url}"],
  chat: [(v) => isObject(v) && [v.x, v.fromBottom].every((n) => Number.isInteger(n) && n > 0), "must have x and fromBottom, the pixels from the left and from the bottom to the box for messages"],
  front: [(v) => Array.isArray(v) && v.every((step) => isTextList(step) && ["key", "type"].includes(step[0])), 'must be a list of ["key", <name>] and ["type", <text>], which show that box from anywhere in the application'],
  log: [isRelative, "must be the application's log, a file in HOME"],
  turnOver: [isPattern, "must be a regular expression for the line in the log that ends a turn of the agent"],
  outputs: [isTextList, "must be a list of the tools that write files"],
};

function keyProblems(name, value, keys, gui) {
  const problems = Object.entries(keys).filter(([key, [valid]]) => !valid(value[key], value, gui)).map(([key, [, message]]) => `${name}.${key} ${message}`);
  return [...problems, ...Object.keys(value).filter((key) => !(key in keys)).map((key) => `${name}.${key} is unknown`)];
}

function guiProblems(gui) {
  if (!isObject(gui)) return ["gui must be an object"];
  if ("agent" in gui) return [...keyProblems("gui", gui, AGENT_KEYS), ...(isObject(gui.agent) ? keyProblems("gui.agent", gui.agent, AGENT_VALUES) : [])];
  return [...keyProblems("gui", gui, GUI_KEYS), ...(isObject(gui.web) ? keyProblems("gui.web", gui.web, WEB_KEYS, gui) : [])];
}

function loadCraft(dir) {
  const craft = readJson(dir, "craft.json");
  const problems = [];
  if (craft.app !== dir) problems.push(`app "${craft.app}" must equal the folder name "${dir}"`);
  if (typeof craft.name !== "string" || !craft.name) problems.push("name is missing");
  if (!/^[\w.-]+\/[\w.-]+$/.test(craft.repo || "")) problems.push("repo must be <owner>/<repo> on GitHub");
  // Release candidates are not pinned: only a plain x.y.z release.
  if (!/^\d+\.\d+\.\d+$/.test(craft.version || "")) problems.push("version must be a release x.y.z");
  for (const arch of ["x86_64", "aarch64"]) {
    if (!SHA256_RE.test(craft.sha256?.[arch] || "")) problems.push(`sha256.${arch} must be the 64 hex digits from SHA256SUMS.txt`);
  }
  if (!Array.isArray(craft.aptPackages) || !craft.aptPackages.every((p) => /^[a-z0-9][a-z0-9.+-]+$/.test(p))) problems.push("aptPackages must be a list of Debian package names");
  if (!Array.isArray(craft.hideTools)) problems.push("hideTools must be a list of regular expressions");
  if (!Number.isInteger(craft.callTimeoutMs) || craft.callTimeoutMs <= 0) problems.push("callTimeoutMs must be a positive integer");
  if ("engineRoots" in craft && typeof craft.engineRoots !== "boolean") problems.push("engineRoots must be true or false");
  // Switches only, no values, and never the automation roots: craft.json cannot widen what the engine may touch.
  if ("mcpArgs" in craft && !(Array.isArray(craft.mcpArgs) && craft.mcpArgs.every((a) => typeof a === "string" && /^--[a-z][a-z0-9-]*$/.test(a) && !a.startsWith("--automation-")))) problems.push("mcpArgs must be a list of --switches without values, not --automation-*");
  if ("relativePaths" in craft && typeof craft.relativePaths !== "boolean") problems.push("relativePaths must be true or false");
  // encode_mp3 runs lame in the bridge's own working directory and needs absolute paths.
  if (craft.relativePaths && craft.encodeMp3) problems.push("relativePaths and encodeMp3 cannot be combined");
  if ("fileKeys" in craft && !(Array.isArray(craft.fileKeys) && craft.fileKeys.every((k) => /^[A-Za-z_]\w*$/.test(k)))) problems.push("fileKeys must be a list of argument key names");
  if ("nonFileArgs" in craft && !(craft.nonFileArgs && typeof craft.nonFileArgs === "object" && !Array.isArray(craft.nonFileArgs) && Object.values(craft.nonFileArgs).every((keys) => Array.isArray(keys) && keys.every((k) => /^[A-Za-z_]\w*$/.test(k))))) problems.push("nonFileArgs must map tool names to lists of argument key names");
  if ("base64Keys" in craft && !(Array.isArray(craft.base64Keys) && craft.base64Keys.every((k) => /^[A-Za-z_]\w*$/.test(k)))) problems.push("base64Keys must be a list of JSON key names");
  if ("encodeMp3" in craft && typeof craft.encodeMp3 !== "boolean") problems.push("encodeMp3 must be true or false");
  if ("base64Formats" in craft && !(craft.base64Formats && typeof craft.base64Formats === "object" && !Array.isArray(craft.base64Formats) && Object.entries(craft.base64Formats).every(([k, f]) => /^[A-Za-z_]\w*$/.test(k) && typeof f === "string"))) problems.push("base64Formats must map JSON key names to export formats");
  for (const key of ["argBase64Keys", "jsonTextKeys"]) {
    if (key in craft && !(Array.isArray(craft[key]) && craft[key].every((k) => /^[A-Za-z_]\w*$/.test(k)))) problems.push(`${key} must be a list of argument key names`);
  }
  if (craft.jsonTextKeys?.length && !craft.argBase64Keys?.length) problems.push("jsonTextKeys needs argBase64Keys: they name the keys refused in the JSON text");
  if ("previewTools" in craft && !(Array.isArray(craft.previewTools) && craft.previewTools.every((t) => /^[A-Za-z0-9_-]+$/.test(t)))) problems.push("previewTools must be a list of tool names");
  if ("gui" in craft) problems.push(...guiProblems(craft.gui));
  if (problems.length) throw new Error(`${dir}/craft.json: ${problems.join("; ")}`);
  return craft;
}

function loadGui(dir) {
  const gui = readJson(dir, "gui.json");
  const problems = guiProblems(gui);
  if (problems.length) throw new Error(`${dir}/gui.json: ${problems.join("; ")}`);
  return gui;
}

// gui/ without its node_modules, relative to the plugin folder. JavaScript gets the GENERATED header.
function guiFiles(gui) {
  const names = fs
    .readdirSync(path.join(COMMON, "gui"), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(COMMON, path.join(e.parentPath, e.name)))
    .filter((name) => !name.split(path.sep).includes("node_modules") && (gui.web || !WEB_FILES.includes(name)) && (gui.agent || !AGENT_FILES.includes(name)));
  return Object.fromEntries(names.map((name) => [name, (/\.m?js$/.test(name) ? codeHeader(name) : "") + read(name)]));
}

// Files in the plugin's gui/ that this script did not write: left over from an older gui/, or put there by hand.
function strayGuiFiles(dir, files) {
  const gui = path.join(ROOT, dir, "gui");
  if (!fs.existsSync(gui)) return [];
  return fs
    .readdirSync(gui, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => path.relative(path.join(ROOT, dir), path.join(e.parentPath, e.name)))
    .filter((name) => !name.split(path.sep).includes("node_modules") && !(name in files));
}

function render(craft) {
  const { gui } = craft;
  const blocks = [gui && "gui", gui?.web && "web"].filter(Boolean);
  const values = {
    APP: craft.app,
    NAME: craft.name,
    REPO: craft.repo,
    VERSION: craft.version,
    SHA256_X86_64: craft.sha256.x86_64,
    SHA256_AARCH64: craft.sha256.aarch64,
    APT_PACKAGES: ["tini", ...(gui?.agent ? ["xdotool"] : []), ...craft.aptPackages].join(" "),
    ...(gui && { GUI_PORT: gui.port }),
    ...(gui?.web && { WEB_SHA256: gui.web.sha256 }),
  };
  const dockerfile = renderBlocks(read("Dockerfile.in"), blocks).replace(/\{\{(\w+)\}\}/g, (m, key) => {
    if (!(key in values)) throw new Error(`Dockerfile.in: unknown placeholder ${m}`);
    return values[key];
  });
  return {
    "server.mjs": codeHeader("server.mjs") + renderBlocks(read("server.mjs"), blocks),
    "meminfo.c": codeHeader("meminfo.c") + read("meminfo.c"),
    "package.json": read("package.json"),
    "package-lock.json": read("package-lock.json"),
    Dockerfile: DOCKERFILE_HEADER + dockerfile,
    ...(gui && guiFiles(gui)),
  };
}

const args = process.argv.slice(2);
const check = args.includes("--check");
let dirs = args.filter((a) => a !== "--check").map((d) => path.basename(path.resolve(ROOT, d)));
if (!dirs.length) {
  dirs = fs
    .readdirSync(ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && ["craft.json", "gui.json"].some((file) => fs.existsSync(path.join(ROOT, e.name, file))))
    .map((e) => e.name)
    .sort();
}

let stale = 0;
for (const dir of dirs) {
  let files;
  try {
    if (fs.existsSync(path.join(ROOT, dir, "gui.json"))) {
      if (fs.existsSync(path.join(ROOT, dir, "craft.json"))) throw new Error(`${dir}: put gui into craft.json, gui.json is for a plugin without one`);
      files = guiFiles(loadGui(dir));
    } else files = render(loadCraft(dir));
  } catch (err) {
    console.error(`error: ${err.message}`);
    stale++;
    continue;
  }
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(ROOT, dir, name);
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (current === content) continue;
    if (check) {
      console.error(`out of sync: ${dir}/${name} (run node craft-common/sync.mjs)`);
      stale++;
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      console.log(`wrote ${dir}/${name}`);
    }
  }
  for (const name of strayGuiFiles(dir, files)) {
    if (check) {
      console.error(`not from craft-common: ${dir}/${name} (run node craft-common/sync.mjs)`);
      stale++;
    } else {
      fs.rmSync(path.join(ROOT, dir, name));
      console.log(`removed ${dir}/${name}`);
    }
  }
}
process.exit(stale ? 1 : 0);
