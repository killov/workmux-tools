// GENERATED from craft-common/gui/documents.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The document of the window: asks the engine (headless or in the window) about it, takes a copy of its state and opens
// that copy on the other side under the document's own path. The person's or the agent's file is never written.
//
// Everything here follows the `gui` key of craft.json: which tool calls inspect, copy and open a document, and how the
// application starts with one. With `gui.autosave` the application starts empty and gets the document through the tool
// calls the headless engine gets it with: copies are autosaves of the application, opened by its own recovery. Without
// `gui.recovery` it starts empty as well, and gets the document through the calls that open it headless. With `gui.agent`
// all of that is up to agent.mjs.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { freeFile, replaceFile } from "./files.mjs";

export const QUERY_TIMEOUT_MS = 20_000;
const BUSY_MS = 15_000; // an inspect waits this long for work of the application itself, see `gui.busy`
const BUSY_STEP_MS = 200;
const MAX_NAME = 100;
const MAX_PATH = 500;
const COPY_DIR = ".workmux-window-"; // in /work, the engines write nowhere else
const SESSION = "copy"; // name of the only copy in such a folder
const MAX_BYTES = 11 * 1024 * 1024; // of a document that goes to an engine as base64: the messages of most end at 16 MiB

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Value under a dotted key; undefined when a step is missing. The step `*` is the item of a list that is `active`. */
export const at = (object, keys) => keys.split(".").reduce((o, k) => (k === "*" ? o?.find?.((item) => item.active) : o?.[k]), object);

/** The text of a JSON document without the top-level `keys`. */
export function without(text, keys) {
  const document = JSON.parse(text);
  for (const key of keys) delete document[key];
  return JSON.stringify(document);
}

/** The items of `gui.results.list` in a document, by their id. */
export const itemsById = (file, { list }) => new Map((JSON.parse(fs.readFileSync(file, "utf8"))[list] ?? []).map((item) => [item.id, item]));

/**
 * What an output made of the items `before` it, by their id: the `gui.results.keys` of those in `after` where it changed one.
 * Only for the items in `now` that are still set up as they were: ids start from one in every project, and again after a removal.
 */
export function newResults(before, after, now, { keys }) {
  const results = (item) => Object.fromEntries(keys.map((key) => [key, item[key]]));
  const setUp = (item) => ({ ...item, ...Object.fromEntries(keys.map((key) => [key, null])) });
  const isDone = ([id, item]) => before.has(id) && !isDeepStrictEqual(results(item), results(before.get(id)));
  const isSame = ([id]) => now.has(id) && isDeepStrictEqual(setUp(now.get(id)), setUp(before.get(id)));
  return new Map([...after].filter((entry) => isDone(entry) && isSame(entry)).map(([id, item]) => [id, results(item)]));
}

/** Puts `values` for the strings "{key}" in `template`. */
export function fill(template, values) {
  if (typeof template === "string") {
    const whole = template.match(/^\{(\w+)\}$/);
    return whole && whole[1] in values ? values[whole[1]] : template;
  }
  if (Array.isArray(template)) return template.map((t) => fill(t, values));
  if (template && typeof template === "object") return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, fill(v, values)]));
  return template;
}

// Did every "{key}" of a filled template have a value?
const isWhole = (value) => value !== undefined && (!value || typeof value !== "object" || Object.values(value).every(isWhole));

/** The answer of a tool as JSON; null when it is something else. */
export function resultJson(result) {
  const text = (result.content ?? []).map((c) => c.text ?? "").join("");
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Names and paths come from people; the agent gets them as quoted strings of a sane length.
const quote = (text, max) => JSON.stringify(text.length > max ? `${text.slice(0, max)}…` : text);
const describe = ({ name, path: file, draft }) => `${quote(name || "Untitled", MAX_NAME)} (${file ? quote(file, MAX_PATH) : draft ? `not saved, kept in ${quote(draft, MAX_PATH)}` : "not saved to a file"})`;

/**
 * Is another project open in `after` than in `before`, two states of the same engine? Saving under another name keeps the
 * revision. Edited right after that it looks like another project, and is told as one. Revisions of two tabs can be equal,
 * their `tab` is not.
 */
export function replaced(before, after) {
  if (before.tab !== undefined && after.tab !== undefined && after.tab !== before.tab) return true;
  if (after.revision === before.revision || (after.path && after.path === before.path)) return false;
  if (after.name !== before.name || after.path !== before.path) return true;
  // A new project in place of an unsaved one.
  return !after.path && before.dirty && !after.dirty;
}

/** Remembers for the agent of `link` that a person changed the project from state `before` to `after`. */
export function personChanged(link, before, after, isAnother) {
  link.humanChanged = true;
  // Of several exchanges the agent needs the project it knew and the one that is open now.
  if (isAnother || link.exchange) link.exchange = { from: link.exchange?.from ?? before, to: after };
}

/** What the agent is told about it, once; null = no change. */
export function takeChange(link, name) {
  if (!link.humanChanged) return null;
  const { exchange } = link;
  link.humanChanged = false;
  link.exchange = null;
  if (!exchange || (exchange.from.path && exchange.from.path === exchange.to.path)) return `A person changed the project in the ${name} window since your last call; inspect it again before you rely on earlier ids or values.`;
  return `The project open in the ${name} window was ${describe(exchange.from)}, now it is ${describe(exchange.to)}. A person opened another project there, or saved it under a new name and went on. Your calls work in the one that is open now; inspect it before you go on, earlier ids are not valid in another project, and ask the person when it is not the one you need.`;
}

export const sameBytes = (a, b) => fs.existsSync(a) && fs.readFileSync(a).equals(fs.readFileSync(b));

export function createDocuments({ gui, stateDir, workDir, host, agent }) {
  const { log } = host;
  const journal = path.join(stateDir, "swap.json");
  const blanks = new WeakMap(); // backend -> revision of the empty document it was given
  const located = new WeakMap(); // backend -> { folder, name, path } of its document, see locate()
  const tabsDir = gui.autosave && path.join(stateDir, "home", gui.autosave.tabs);
  const unsavedDir = path.join(stateDir, "unsaved"); // what the application left in `tabsDir`, until it is in /work
  const crashDir = gui.crashCopies && path.join(stateDir, "home", gui.crashCopies.dir);
  const hasTabs = Boolean(gui.calls.close);
  // What of a document in `file` counts as its content; which part of it was in view does not (`gui.viewKeys`).
  const contentOf = (file) => (gui.viewKeys ? without(fs.readFileSync(file, "utf8"), gui.viewKeys) : fs.readFileSync(file));
  // Does a document without a path go to the engine as bytes, because it cannot read one from outside /work?
  const opensBytes = JSON.stringify(gui.calls.openAsNew ?? null).includes('"{data}"');
  const endings = new RegExp(`\\.(${[gui.extension, ...Object.keys(gui.web?.files ?? {})].join("|")})$`, "i");

  // One of `gui.calls` as JSON; an error answer of the engine throws. A list of calls answers {results}.
  async function ask(backend, call, values = {}) {
    const params = fill(gui.calls[call], values);
    if (!Array.isArray(params)) return callTool(backend, call, params);
    const results = [];
    for (const step of params) results.push(await callTool(backend, call, step));
    return { results };
  }

  // The tool call `params` ({name, arguments}) as JSON, called `call` in errors. {method, params} is a request of the
  // application's control protocol for which its CLI has no tool.
  async function callTool(backend, call, params, timeout = QUERY_TIMEOUT_MS) {
    if (params.method) return backend.control(params.method, params.params);
    const result = await backend.client.request({ method: "tools/call", params }, CallToolResultSchema, { timeout });
    if (result.isError) throw new Error(`${call}: ${(result.content ?? []).map((c) => c.text ?? "").join(" ")}`);
    const json = resultJson(result);
    const dialog = json && gui.dialogResult && at(json, gui.dialogResult);
    if (typeof dialog === "string") throw new Error(`${call}: the application asks in the dialog ${dialog}`);
    return json;
  }

  /** The jobs of `backend` that still run. */
  async function openJobs(backend) {
    if (!gui.calls.jobs) return [];
    const answer = await ask(backend, "jobs");
    return (gui.jobList ? at(answer, gui.jobList) : answer).filter((job) => !(gui.jobFinished && at(job, gui.jobFinished)));
  }

  // With `gui.busy` the application changes the document by itself for a while, e.g. it notes the digests of linked files.
  // The state after that counts, or it would pass for work of a person.
  async function askSettled(backend, call) {
    for (const end = Date.now() + BUSY_MS; ; await delay(BUSY_STEP_MS)) {
      const json = await ask(backend, call);
      if (!gui.busy || !at(json, gui.busy) || Date.now() > end) return json;
    }
  }

  // `none`: the last tab was closed, no document is open. With `gui.contentRevision` a copy is made, into `file` if given.
  async function inspect(backend, file) {
    if (gui.agent) return (await agent).inspect(backend);
    const inWindow = backend.inWindow && gui.windowState;
    let json;
    try {
      json = await askSettled(backend, inWindow ? "inspectWindow" : "inspect");
    } catch (err) {
      if (!gui.noDocument || !err.message.includes(gui.noDocument)) throw err;
      return { path: null, name: "", revision: 0, dirty: false, none: true };
    }
    const pick = (keys) => Object.fromEntries(Object.entries(keys).map(([key, dotted]) => [key, at(json, dotted)]));
    const state = pick(inWindow ? { ...gui.state, ...gui.windowState } : gui.state);
    if (gui.contentRevision) state.revision = await contentRevision(backend, file);
    else if (typeof state.revision === "string") state.revision = Number(state.revision.match(/\d+/)?.[0]);
    // "LINE", in quotes when a script answered it.
    if (state.running) state.running = state.running.replaceAll('"', "").toLowerCase() || null;
    if (gui.autosave) state.path = await locate(backend, state);
    // A project without a name of its own has that of its file.
    if (!gui.state.name) state.name = state.path ? path.parse(state.path).name : "Untitled";
    if (gui.context) {
      state.context = pick(gui.context.keys);
      if (gui.context.inside) state.inside = at(json, gui.context.inside);
    }
    return state;
  }

  // The digest of the document, for an engine that does not count its changes.
  async function contentRevision(backend, file) {
    const copy = file ?? path.join(stateDir, `copy-${randomUUID()}.${gui.extension}`);
    try {
      await copyTo(backend, copy);
      return createHash("sha256").update(contentOf(copy)).digest("hex").slice(0, 32);
    } finally {
      if (!file) fs.rmSync(copy, { force: true });
    }
  }

  /** Is this an empty document, as `gui.emptyState` describes one? */
  const isEmpty = (state) => Boolean(gui.emptyState) && !state.path && !state.dirty && Object.entries(gui.emptyState).every(([key, value]) => JSON.stringify(state[key]) === JSON.stringify(value));

  // Has nobody changed the empty document `backend` started with, or was given?
  function isBlank(backend, state) {
    if (gui.emptyState) return isEmpty(state);
    const { revision, name, path: docPath, dirty } = state;
    const blank = blanks.get(backend);
    if (blank) return revision === blank.revision && name === blank.name;
    // The digest of the document an engine starts with is not known, its name is: an engine gives it to no other one.
    if (gui.contentRevision) return name === gui.untouchedName && !docPath && !dirty;
    return revision <= gui.untouchedRevision && (!gui.untouchedName || name === gui.untouchedName);
  }

  /** Gives `backend` an empty document and returns its state. */
  async function openBlank(backend, file) {
    await ask(backend, "new");
    const state = await inspect(backend, file);
    blanks.set(backend, state);
    return state;
  }

  // Does the file of `state` hold this state? Headless the content decides: the file may have been replaced under an engine
  // that has nothing to save. An engine that writes other files than its copies (`trustDirty`) has to be believed.
  const isSaved = (state, copy, inWindow) => Boolean(state.path) && fs.existsSync(state.path) && (inWindow || gui.trustDirty ? !state.dirty : sameBytes(state.path, copy));

  // Gives `use` a hidden folder in /work, the only place both the engines and this process write to.
  async function inCopyDir(use) {
    const dir = fs.mkdtempSync(path.join(workDir, COPY_DIR));
    try {
      return await use(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Lets the application autosave its document and gives `take` the copy and what the application wrote about it.
  const autosave = (backend, take) =>
    inCopyDir(async (dir) => {
      await ask(backend, "saveCopy", { dir, session: SESSION });
      const session = JSON.parse(fs.readFileSync(path.join(dir, `${SESSION}.json`), "utf8"));
      const docPath = session[gui.autosave.path];
      return take({ document: path.join(dir, `${SESSION}.${gui.extension}`), session, path: docPath ? path.resolve(workDir, docPath) : null });
    });

  // The path of the document. `inspect` tells its folder and its name without the extension; the whole path is only in an
  // autosave, which is made again when one of the two changed.
  async function locate(backend, { folder, name }) {
    if (!name) return null;
    const known = located.get(backend);
    if (known?.folder === folder && known.name === name) return known.path;
    return autosave(backend, (copy) => remember(backend, { folder, name }, copy.path));
  }

  function remember(backend, { folder, name }, docPath) {
    // Another document can have come in front meanwhile.
    if (docPath && path.parse(docPath).name === name) located.set(backend, { folder, name, path: docPath });
    return docPath;
  }

  // Copies the document to `file`. The state and the copy are two calls: a person may do something in between.
  async function copyWithState(backend, file) {
    for (let tries = 3, before = await inspect(backend); tries; tries--) {
      const copy = await autosave(backend, ({ document, session, path: docPath }) => {
        fs.copyFileSync(document, file);
        return { session, path: docPath };
      });
      remember(backend, before, copy.path);
      const state = await inspect(backend);
      if (["revision", "folder", "name"].every((key) => state[key] === before[key])) return { ...state, ...copy };
      before = state;
    }
    throw new Error("the project keeps changing while it is copied");
  }

  // An application that would tell the person about every copy gives its bytes instead.
  async function copyTo(backend, file) {
    if (gui.calls.read) return fs.writeFileSync(file, (await ask(backend, "read")).data, "base64");
    if (!gui.copyInWork) return ask(backend, "saveCopy", { path: file });
    return inCopyDir(async (dir) => {
      const copy = path.join(dir, `${SESSION}.${gui.extension}`);
      await ask(backend, "saveCopy", { path: copy });
      fs.copyFileSync(copy, file);
    });
  }

  async function capture(backend, inWindow) {
    if (gui.agent) return withoutFile(backend, await inspect(backend));
    const file = path.join(stateDir, `copy-${randomUUID()}.${gui.extension}`);
    let state;
    if (gui.autosave) state = await copyWithState(backend, file);
    else {
      state = await inspect(backend, file);
      if (state.none) state = await openBlank(backend, file);
      if (!gui.contentRevision) await copyTo(backend, file);
    }
    return { ...state, file, saved: isSaved(state, file, inWindow), untouched: !state.path && isBlank(backend, state), viewed: inWindow || backend.viewed === viewKey(state) };
  }

  // With `gui.agent` no copy is made: the headless engine next to the window has the document as well.
  const withoutFile = (backend, state) => ({ ...state, file: null, saved: false, untouched: isBlank(backend, state), viewed: true });

  // Which document of an engine a person has seen, so that its view is theirs (`backend.viewed`).
  const viewKey = ({ path: docPath, name }) => docPath ?? name;

  const discard = (doc) => doc?.file && fs.rmSync(doc.file, { force: true });

  // Arguments that make the application start with `doc`; without `gui.recovery` it gets it from show().
  function startWith(doc) {
    const { recovery } = gui;
    if (!recovery) {
      // The application would offer them, and the next close would take them for tabs of this window.
      if (tabsDir && fs.existsSync(tabsDir)) throw new Error(`unsaved projects of the window before are still in ${tabsDir}`);
      if (crashDir) fs.rmSync(crashDir, { recursive: true, force: true });
      return [];
    }
    const dir = path.join(stateDir, "home", recovery.dir);
    // Nothing of an earlier window may be offered for recovery.
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    if (doc.untouched) return gui.emptyArgs;
    if (doc.saved) return fill(gui.openArgs, { path: doc.path });
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(doc.file, path.join(dir, recovery.snapshot));
    const values = { path: doc.path ?? null, name: doc.name, time: Math.floor(Date.now() / 1000), bytes: fs.statSync(doc.file).size };
    fs.writeFileSync(path.join(dir, recovery.session), JSON.stringify(fill(recovery.content, values), null, 2));
    return recovery.args;
  }

  // Puts back a file that openAt() replaced when the process died in the middle.
  function undoSwap() {
    if (!fs.existsSync(journal)) return;
    let swap;
    try {
      swap = JSON.parse(fs.readFileSync(journal, "utf8"));
      if (![swap?.target, swap?.backup].every((file) => typeof file === "string")) throw new Error("no paths in it");
    } catch (err) {
      fs.renameSync(journal, `${journal}.broken`);
      return log(`ignoring ${journal}, kept as swap.json.broken (${err.message}); if a file *.workmux-* is in ${workDir}, it is the original of the file it is named after`);
    }
    const { target, backup, existed } = swap;
    try {
      if (!existed) fs.rmSync(target, { force: true });
      else if (fs.existsSync(backup)) fs.renameSync(backup, target);
    } catch (err) {
      log(`cannot put ${target} back, its original content is in ${backup}: ${err.message}`);
    }
    fs.rmSync(journal);
  }

  // Opens the state in `file` in the headless engine as the document `docPath`: the engine reads the state from that
  // path, then the original file returns there by rename, with its own bytes and time.
  async function openAt(backend, docPath, file) {
    const existed = fs.existsSync(docPath);
    const target = existed ? fs.realpathSync(docPath) : docPath;
    const backup = `${target}.workmux-${randomUUID().slice(0, 8)}`;
    const incoming = `${backup}.new`;
    fs.copyFileSync(file, incoming);
    replaceFile(journal, JSON.stringify({ target, backup, existed }));
    try {
      if (existed) fs.renameSync(target, backup);
      fs.renameSync(incoming, target);
      await ask(backend, "open", { path: docPath });
    } finally {
      fs.rmSync(incoming, { force: true });
      undoSwap();
    }
  }

  const inWork = (p) => {
    try {
      return Boolean(host.resolveInWork(p, "document"));
    } catch {
      return false;
    }
  };

  // Opens `doc` as unsaved under `docPath` (null: without a path) through the application's own recovery.
  const recover = (backend, doc, docPath) =>
    inCopyDir(async (dir) => {
      fs.copyFileSync(doc.file, path.join(dir, `${SESSION}.${gui.extension}`));
      // The application drops the path of a copy older than the file; a time is in whole seconds.
      const session = { ...doc.session, session: SESSION, [gui.autosave.path]: docPath, [gui.autosave.time]: Math.ceil(Date.now() / 1000) };
      fs.writeFileSync(path.join(dir, `${SESSION}.json`), JSON.stringify(session));
      await ask(backend, "recover", { dir, session: SESSION });
    });

  // Where the agent and the person were in the document; what is not there any more is left out.
  async function restoreContext(backend, doc) {
    if (!gui.context || !doc.context) return [];
    for (const step of gui.context.restore.map((template) => fill(template, doc.context)).filter(isWhole)) {
      await callTool(backend, "context", step).catch((err) => log(`cannot restore a part of the context: ${err.message}`));
    }
    return interrupted(doc);
  }

  /** What the move of a document in the state `state` broke off, for the agent. */
  function interrupted({ inside, running }) {
    const notes = [];
    if (inside?.length) notes.push(`What was open for editing inside the project (${JSON.stringify(inside).slice(0, MAX_PATH)}) was closed when the project moved; open it again before you go on there.`);
    if (running) notes.push(`The command ${running}, which waited for more input, ended when the project moved; start it again.`);
    return notes;
  }

  // Puts `doc` into the application of the window, which has just started; returns what the agent has to know about it.
  async function show(backend, doc) {
    if (gui.autosave) await openBlank(backend);
    if (gui.calls.prepare) await ask(backend, "prepare");
    const notes = await openIn(backend, doc);
    // The view of a document nobody has seen yet can be anywhere.
    if (gui.calls.fit && !doc.viewed) await ask(backend, "fit");
    return notes;
  }

  // Opens `doc` in `backend`, a headless engine or the window's (see show); returns what the agent has to know about it.
  // One that had to be saved for it gets the path of its new file.
  async function openIn(backend, doc) {
    const notes = [];
    if (doc.untouched) return notes;
    if (isEmpty(doc)) {
      await openBlank(backend);
      return notes;
    }
    if (doc.viewed) backend.viewed = viewKey(doc);
    let keepsPath = Boolean(doc.path) && inWork(doc.path);
    if (doc.path && !keepsPath) notes.push(`The project was saved to ${doc.path} in the window, outside ${workDir}; it is open without a path now, save it into ${workDir}.`);
    if (gui.autosave) {
      if (doc.saved && keepsPath) await ask(backend, "open", { path: doc.path });
      else await recover(backend, doc, keepsPath ? doc.path : null);
      return [...notes, ...(await restoreContext(backend, doc))];
    }
    // `doc` takes the place of the tab in front.
    if (hasTabs) await ask(backend, "close").catch((err) => log(`cannot close the tab in front: ${err.message}`));
    if (keepsPath) {
      try {
        if (doc.saved) await ask(backend, "open", { path: doc.path });
        else await openAt(backend, doc.path, doc.file);
      } catch (err) {
        log(`cannot reopen ${doc.path}: ${err.message}`);
        notes.push(`The project could not be reopened as ${doc.path}; it is open without a path now, save it again.`);
        keepsPath = false;
      }
    }
    const isTooLarge = opensBytes && fs.statSync(doc.file).size > (gui.maxBytes ?? MAX_BYTES);
    if (!keepsPath && (isTooLarge || !gui.calls.openAsNew)) {
      const file = keepInWork(doc);
      await ask(backend, "open", { path: file });
      Object.assign(doc, { path: file, name: (await inspect(backend)).name, saved: true, dirty: false });
      notes.push(isTooLarge ? `The project is too large to move without a file and was saved as ${file}.` : `The project had no file and cannot move without one; it was saved as ${file}.`);
      keepsPath = true;
    }
    if (!keepsPath) await ask(backend, "openAsNew", { path: doc.file, name: doc.name, ...(opensBytes && { file: `${doc.name}.${gui.extension}`, data: fs.readFileSync(doc.file, "base64") }) });
    // Whichever way the engine read it, it takes the document for saved.
    if (!doc.saved || !keepsPath) await ask(backend, "markDirty");
    return [...notes, ...(await restoreContext(backend, doc))];
  }

  // A headless engine with `doc` open, and what the agent has to know about the move.
  async function headlessWith(doc) {
    const notes = [];
    const backend = await host.startBackend();
    try {
      notes.push(...(await openIn(backend, doc)));
    } catch (err) {
      const file = await keepShown(doc);
      log(`cannot reopen the project headless: ${err.message}${file ? `; kept as ${file}` : ""}`);
      notes.push(`The project from the window could not be reopened${file ? `; its state is in ${file}, open that file` : ""}.`);
    }
    return { backend, notes };
  }

  /** The name of `doc` as a file name, without an extension. */
  const baseName = (doc) => (doc.name?.replace(endings, "") || "project").replace(/[^\p{L}\p{N} ._-]/gu, "_").slice(0, 80);

  const keptFile = (doc, time = new Date(), isSame) => freeFile(path.join(workDir, `${baseName(doc)}-window-${time.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}.${gui.extension}`), isSame);

  // Work with no session to take it becomes a file the person and the bot can see.
  function keepInWork(doc) {
    const file = keptFile(doc);
    fs.copyFileSync(doc.file, file);
    return file;
  }

  // Like keepInWork(), but whole or not at all, and the same content under the same name again when it is repeated: the time
  // in the name is that of `file`.
  async function keepOnce({ name, file }) {
    const target = keptFile({ name }, fs.statSync(file).mtime, (other) => sameBytes(other, file));
    if (fs.existsSync(target)) return target;
    return inCopyDir((dir) => {
      const copy = path.join(dir, path.basename(file));
      fs.copyFileSync(file, copy);
      if (!sameBytes(copy, file)) throw new Error("the copy is not whole");
      fs.renameSync(copy, target);
      return target;
    });
  }

  /**
   * Makes `doc`, the document the window showed, a file in /work and returns it. With `gui.autosave` null when that fails:
   * the document then waits with the other tabs for keepTabs().
   */
  async function keepShown(doc) {
    if (!gui.autosave) return keepInWork(doc);
    try {
      return await keepOnce(doc);
    } catch (err) {
      log(`cannot keep the project of the window in ${workDir}: ${err.message}`);
    }
    const dir = path.join(unsavedDir, randomUUID());
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.linkSync(doc.file, path.join(dir, `${SESSION}.${gui.extension}`));
    try {
      fs.writeFileSync(path.join(dir, `${SESSION}.json`), JSON.stringify(doc.session));
    } catch (err) {
      log(`the project is kept without its name: ${err.message}`);
    }
    return null;
  }

  /** Would ending the engine with `doc` lose nothing? A clean document without a path is an empty or a sample one. */
  const isKept = (doc) => doc.untouched || doc.saved || Boolean(!gui.recovery && !gui.emptyState && !doc.path && !doc.dirty);

  // Unsaved documents in the tabs of `backend`, which is about to end, become files in /work; `doc` was in front and has its
  // place. Returns the files. The copies tell the tabs apart, names and revisions can be the same.
  async function keepOtherTabs(backend, doc) {
    const kept = [];
    if (!hasTabs) return kept;
    // Without `switch` the tab in front is closed to get to the next one.
    const next = async (index) => {
      if (gui.calls.switch) return ask(backend, "switch", { index }).then(() => true, () => false);
      if (index) await ask(backend, "close");
      return !(await inspect(backend)).none;
    };
    for (let index = 0; await next(index); index++) {
      const { name, dirty } = await inspect(backend);
      if (!dirty) continue;
      const file = path.join(stateDir, `copy-${randomUUID()}.${gui.extension}`);
      try {
        await copyTo(backend, file);
        if (!doc?.file || !sameBytes(doc.file, file)) kept.push(keepInWork({ name, file }));
      } finally {
        fs.rmSync(file, { force: true });
      }
    }
    return kept;
  }

  // The name of the document that `file`, an autosave of the application, holds; undefined for another file.
  function crashName(file) {
    const name = path.basename(file).match(gui.crashCopies.name)?.[1];
    if (!name || !gui.crashCopies.title) return name;
    try {
      return JSON.parse(fs.readFileSync(path.join(path.dirname(file), `${name}.json`), "utf8"))[gui.crashCopies.title];
    } catch {
      return name; // The application ended before it wrote about the copy.
    }
  }

  // What the application saved by itself before it crashed: other tabs, and `doc` when it is newer than its last copy.
  function keepCrashCopies(doc) {
    const kept = [];
    if (!crashDir || !fs.existsSync(crashDir)) return kept;
    // An application can keep them in a folder of each run.
    for (const entry of fs.readdirSync(crashDir, { recursive: true })) {
      const file = path.join(crashDir, entry);
      const name = crashName(file);
      if (!name || (name === doc.name && fs.statSync(file).mtimeMs <= doc.time)) continue;
      kept.push(keepInWork({ name, file }));
    }
    fs.rmSync(crashDir, { recursive: true, force: true });
    return kept;
  }

  // The documents among the application's autosaves in `dir`; what it wrote about one is in the JSON file next to it.
  const autosaves = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((entry) => path.extname(entry) === `.${gui.extension}`).map((entry) => path.join(dir, entry)) : []);
  const aboutAutosave = (file) => path.join(path.dirname(file), `${path.parse(file).name}.json`);

  function autosaveName(file) {
    try {
      return path.parse(JSON.parse(fs.readFileSync(aboutAutosave(file), "utf8"))[gui.autosave.name]).name;
    } catch {
      return ""; // The application ended before it wrote about the copy.
    }
  }

  function dropAutosave(file) {
    fs.rmSync(file, { force: true });
    fs.rmSync(aboutAutosave(file), { force: true });
  }

  // Moves what the ended application left in `tabsDir` out of its sight, without `doc`. One rename: it needs no space, and
  // nothing is lost when the plugin is killed.
  function putAside(doc) {
    for (const file of autosaves(tabsDir)) if (doc?.file && sameBytes(file, doc.file)) dropAutosave(file);
    if (!autosaves(tabsDir).length) return dropTabs();
    fs.mkdirSync(unsavedDir, { recursive: true, mode: 0o700 });
    fs.renameSync(tabsDir, path.join(unsavedDir, randomUUID()));
  }

  /**
   * What the ended application left unsaved besides `doc`, the document it showed if that has its place, becomes files in
   * /work: its other tabs, after a crash the same document when its own autosave is newer than the copy, and what an earlier
   * call could not save. An original goes only once its copy is there. Returns the files in `kept`, and in `failed` how many
   * still wait in `dir` because of `error`.
   */
  async function keepTabs(doc) {
    const kept = new Set();
    if (!gui.autosave) return { kept: [], failed: 0 };
    try {
      putAside(doc);
    } catch (err) {
      return { kept: [], failed: autosaves(tabsDir).length, dir: tabsDir, error: err.message };
    }
    let failed = 0;
    let error = "";
    for (const entry of fs.existsSync(unsavedDir) ? fs.readdirSync(unsavedDir) : []) {
      const dir = path.join(unsavedDir, entry);
      for (const file of autosaves(dir)) {
        try {
          kept.add(await keepOnce({ name: autosaveName(file), file }));
          dropAutosave(file);
        } catch (err) {
          failed++;
          error = err.message;
        }
      }
      if (!autosaves(dir).length) fs.rmSync(dir, { recursive: true, force: true });
    }
    return { kept: [...kept], failed, dir: unsavedDir, error };
  }

  /** Forgets the application's autosaves of documents that have their place. */
  const dropTabs = () => tabsDir && fs.rmSync(tabsDir, { recursive: true, force: true });

  // Copies that a killed container left behind.
  if ((gui.autosave || gui.copyInWork) && fs.existsSync(workDir)) {
    for (const entry of fs.readdirSync(workDir)) if (entry.startsWith(COPY_DIR)) fs.rmSync(path.join(workDir, entry), { recursive: true, force: true });
  }

  return { hasTabs, inWork, ask, callTool, openJobs, inspect, capture, discard, isBlank, openBlank, viewKey, isSaved, isKept, startWith, undoSwap, show, openIn, interrupted, headlessWith, baseName, keptFile, keepInWork, keepShown, keepTabs, dropTabs, keepOtherTabs, keepCrashCopies };
}
