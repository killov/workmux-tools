// GENERATED from craft-common/gui/documents.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The document of the window: asks the engine (headless or in the window) about it, takes a copy of its state and opens
// that copy on the other side under the document's own path. The person's or the agent's file is never written.
//
// Everything here follows the `gui` key of craft.json: which tool calls inspect, copy and open a document, and how the
// application starts with one. With `gui.autosave` the application starts empty and gets the document through the tool
// calls the headless engine gets it with: copies are autosaves of the application, opened by its own recovery.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { freeFile, replaceFile } from "./files.mjs";

export const QUERY_TIMEOUT_MS = 20_000;
const MAX_NAME = 100;
const MAX_PATH = 500;
const COPY_DIR = ".workmux-window-"; // in /work, the engines write nowhere else
const SESSION = "copy"; // name of the only autosave in such a folder

/** Value under a dotted key; undefined when a step is missing. */
export const at = (object, keys) => keys.split(".").reduce((o, k) => o?.[k], object);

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
 * revision. Edited right after that it looks like another project, and is told as one.
 */
export function replaced(before, after) {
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

export function createDocuments({ gui, stateDir, workDir, host }) {
  const { log } = host;
  const journal = path.join(stateDir, "swap.json");
  const blanks = new WeakMap(); // backend -> revision of the empty document it was given
  const located = new WeakMap(); // backend -> { folder, name, path } of its document, see locate()
  const tabsDir = gui.autosave && path.join(stateDir, "home", gui.autosave.tabs);

  // One of `gui.calls` as JSON; an error answer of the engine throws.
  const ask = (backend, call, values = {}) => callTool(backend, call, fill(gui.calls[call], values));

  // The tool call `params` ({name, arguments}) as JSON, called `call` in errors.
  async function callTool(backend, call, params) {
    const result = await backend.client.request({ method: "tools/call", params }, CallToolResultSchema, { timeout: QUERY_TIMEOUT_MS });
    if (result.isError) throw new Error(`${call}: ${(result.content ?? []).map((c) => c.text ?? "").join(" ")}`);
    const json = resultJson(result);
    const dialog = json && gui.dialogResult && at(json, gui.dialogResult);
    if (typeof dialog === "string") throw new Error(`${call}: the application asks in the dialog ${dialog}`);
    return json;
  }

  async function inspect(backend) {
    const json = await ask(backend, "inspect");
    const pick = (keys) => Object.fromEntries(Object.entries(keys).map(([key, dotted]) => [key, at(json, dotted)]));
    const state = pick(gui.state);
    if (gui.autosave) state.path = await locate(backend, state);
    if (gui.context) Object.assign(state, { context: pick(gui.context.keys), inside: at(json, gui.context.inside) });
    return state;
  }

  // Has nobody changed the empty document `backend` started with, or was given for the window?
  const isBlank = (backend, { revision }) => (blanks.has(backend) ? revision === blanks.get(backend) : revision <= gui.untouchedRevision);

  // Lets the application autosave its document and gives `take` the copy and what the application wrote about it.
  async function autosave(backend, take) {
    const dir = fs.mkdtempSync(path.join(workDir, COPY_DIR));
    try {
      await ask(backend, "saveCopy", { dir, session: SESSION });
      const session = JSON.parse(fs.readFileSync(path.join(dir, `${SESSION}.json`), "utf8"));
      const docPath = session[gui.autosave.path];
      return take({ document: path.join(dir, `${SESSION}.${gui.extension}`), session, path: docPath ? path.resolve(workDir, docPath) : null });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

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

  async function capture(backend, inWindow) {
    const file = path.join(stateDir, `copy-${randomUUID()}.${gui.extension}`);
    let state;
    if (gui.autosave) state = await copyWithState(backend, file);
    else {
      state = await inspect(backend);
      await ask(backend, "saveCopy", { path: file });
    }
    // In the window the application knows whether there is unsaved work. Headless the content decides: the file may have
    // been replaced under an engine that has nothing to save.
    const saved = Boolean(state.path) && fs.existsSync(state.path) && (inWindow ? !state.dirty : sameBytes(state.path, file));
    return { ...state, file, saved, untouched: !state.path && isBlank(backend, state) };
  }

  const discard = (doc) => doc?.file && fs.rmSync(doc.file, { force: true });

  // Arguments that make the application start with `doc`; with `gui.autosave` it gets it from show().
  function startWith(doc) {
    const { recovery } = gui;
    if (gui.autosave) {
      fs.rmSync(tabsDir, { recursive: true, force: true });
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
  async function recover(backend, doc, docPath) {
    const dir = fs.mkdtempSync(path.join(workDir, COPY_DIR));
    try {
      fs.copyFileSync(doc.file, path.join(dir, `${SESSION}.${gui.extension}`));
      // The application drops the path of a copy older than the file; a time is in whole seconds.
      const session = { ...doc.session, session: SESSION, [gui.autosave.path]: docPath, [gui.autosave.time]: Math.ceil(Date.now() / 1000) };
      fs.writeFileSync(path.join(dir, `${SESSION}.json`), JSON.stringify(session));
      await ask(backend, "recover", { dir, session: SESSION });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Where the agent and the person were in the document; what is not there any more is left out.
  async function restoreContext(backend, doc) {
    if (!gui.context) return [];
    for (const step of gui.context.restore) {
      await callTool(backend, "context", fill(step, doc.context)).catch((err) => log(`cannot restore a part of the context: ${err.message}`));
    }
    return doc.inside?.length ? [`What was open for editing inside the project (${JSON.stringify(doc.inside).slice(0, MAX_PATH)}) was closed when the project moved; open it again before you go on there.`] : [];
  }

  // Puts `doc` into the application of the window, which has just started; returns what the agent has to know about it.
  async function show(backend, doc) {
    await ask(backend, "new");
    blanks.set(backend, (await inspect(backend)).revision);
    return openIn(backend, doc);
  }

  // Opens `doc` in `backend`, a headless engine or the window's (see show); returns what the agent has to know about it.
  async function openIn(backend, doc) {
    const notes = [];
    if (doc.untouched) return notes;
    let keepsPath = Boolean(doc.path) && inWork(doc.path);
    if (doc.path && !keepsPath) notes.push(`The project was saved to ${doc.path} in the window, outside ${workDir}; it is open without a path now, save it into ${workDir}.`);
    if (gui.autosave) {
      if (doc.saved && keepsPath) await ask(backend, "open", { path: doc.path });
      else await recover(backend, doc, keepsPath ? doc.path : null);
      return [...notes, ...(await restoreContext(backend, doc))];
    }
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
    if (!keepsPath) await ask(backend, "openAsNew", { path: doc.file, name: doc.name });
    // Whichever way the engine read it, it takes the document for saved.
    if (!doc.saved || !keepsPath) await ask(backend, "markDirty");
    return notes;
  }

  // A headless engine with `doc` open, and what the agent has to know about the move.
  async function headlessWith(doc) {
    const notes = [];
    const backend = await host.startBackend();
    try {
      notes.push(...(await openIn(backend, doc)));
    } catch (err) {
      const file = keepInWork(doc);
      log(`cannot reopen the project headless: ${err.message}; kept as ${file}`);
      notes.push(`The project from the window could not be reopened; its state is in ${file}, open that file.`);
    }
    return { backend, notes };
  }

  /** The name of `doc` as a file name, without an extension. */
  const baseName = (doc) => (doc.name || "project").replace(/[^\p{L}\p{N} ._-]/gu, "_").slice(0, 80);

  // Work with no session to take it becomes a file the person and the bot can see.
  function keepInWork(doc) {
    const file = freeFile(path.join(workDir, `${baseName(doc)}-window-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}.${gui.extension}`));
    fs.copyFileSync(doc.file, file);
    return file;
  }

  /** Would ending the engine with `doc` lose nothing? A clean document without a path is an empty or a sample one. */
  const isKept = (doc) => doc.untouched || doc.saved || Boolean(gui.autosave && !doc.path && !doc.dirty);

  // What the ended application left unsaved besides `doc`, the document it showed: its other tabs, and after a crash the
  // same document when its own autosave is newer than the copy. Returns the files in /work it became.
  function keepTabs(doc) {
    if (!gui.autosave || !fs.existsSync(tabsDir)) return [];
    const kept = [];
    for (const entry of fs.readdirSync(tabsDir)) {
      const { name: session, ext } = path.parse(entry);
      const file = path.join(tabsDir, entry);
      if (ext !== `.${gui.extension}` || (doc.file && sameBytes(file, doc.file))) continue;
      let name = "";
      try {
        name = path.parse(JSON.parse(fs.readFileSync(path.join(tabsDir, `${session}.json`), "utf8"))[gui.autosave.name]).name;
      } catch {
        // The application ended before it wrote about the copy.
      }
      kept.push(keepInWork({ name, file }));
    }
    fs.rmSync(tabsDir, { recursive: true, force: true });
    return kept;
  }

  // Copies that a killed container left behind.
  if (gui.autosave && fs.existsSync(workDir)) {
    for (const entry of fs.readdirSync(workDir)) if (entry.startsWith(COPY_DIR)) fs.rmSync(path.join(workDir, entry), { recursive: true, force: true });
  }

  return { ask, callTool, inspect, capture, discard, isBlank, isKept, startWith, undoSwap, show, openIn, headlessWith, baseName, keepInWork, keepTabs };
}
