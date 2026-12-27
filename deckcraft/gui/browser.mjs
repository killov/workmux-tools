// GENERATED from craft-common/gui/browser.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The window whose application runs in the person's browser. The project, the files, exports and the agent's work stay on
// this machine; the page only draws and edits.
//
// Two engines take turns: the headless one of the session (`machine`), which keeps running, and the application in the
// page of the person who controls the window (`driver`). Between them stands `committed`, the last state of the project
// this server has. Everything follows from three rules:
//
//   - A call of the agent counts as done when the state after it is committed. A page that goes away, falls asleep or
//     does not answer before that loses its lease: nothing it did in the call is ever taken over, the machine opens the
//     committed state and runs the call. So every call happens once in the project and the agent gets a normal result.
//   - One queue: agent's calls, changes of the person and changes of pages never overlap. Who needs the machine's engine
//     waits for it before entering the queue, so an export that takes minutes never holds the person's changes back.
//   - Messages of a page name the lease they belong to; those of a lost lease are dropped. Only what the person did
//     in a page that comes back is taken over, or kept as a file when the project went on meanwhile.
//
// Work of a person is written into the project's file as it comes. Work of the agent is not, it saves by command.
// The messages between page and server are described in craft-common/README.md.

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { CallToolResultSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import { startControl } from "./control.mjs";
import { at, fill, itemsById, newResults, personChanged, replaced, sameBytes, without } from "./documents.mjs";
import { freeFile } from "./files.mjs";

const ALIVE_MS = 6_000; // the page reports every 2 s from a frame it draws; silent for longer = asleep or cut off
const REQUEST_MS = 25_000; // the application's own limit is 30 s, the CLI repeats a request after 90 s
const LOAD_WAIT_MS = 5_000; // a call waits this long for a page that is just loading the project
const JOB_POLL_MS = 1_000;
const EXPORT_MS = 15 * 60_000; // of an export for the person that is one call
const CONVERT_MS = 60_000;
const MAX_LEASES = 100;
const MAX_NAME = 200;
const LOST = Symbol("the page was lost");
// A JSON string that is an absolute path.
const PATH_TOKEN_RE = /"\/(?:[^"\\]|\\.)*"/g;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const textResult = (text) => ({ content: [{ type: "text", text }], isError: true });

function createQueue() {
  let last = Promise.resolve();
  return (run) => {
    const done = last.then(run);
    last = done.catch(() => {});
    return done;
  };
}

// Has `values` something for every "{key}" of the command?
const hasValues = (step, values) => Object.values(fill(step.params ?? {}, values)).every((v) => v != null && !/^\{\w+\}$/.test(v));

// Is `name` in `list`? An entry ending with `*` stands for all that begin like it.
const listed = (list, name) => list.some((entry) => (entry.endsWith("*") ? name?.startsWith(entry.slice(0, -1)) : entry === name));

/**
 * `machine` is a headless engine with the project open. `session()` gives the link of the session that has the window,
 * `ui` what manager.mjs shares: startBridge(), openDialog(), discards() and the texts of its refusals. `written` outlives this
 * window, see backUp().
 */
export async function startBrowser({ gui, name, cli, cliEnv, workDir, stateDir, host, documents, commands, files, written, ui, machine: engine, draft: earlierDraft, personUnsaved, session, onInput }) {
  const { log } = host;
  const { web } = gui;
  const { hasTabs, inWork, ask, callTool, openJobs, inspect, capture, discard, openBlank, viewKey, isSaved, openIn, interrupted, baseName, keepInWork } = documents;
  const inline = Boolean(web.commands.read); // the page takes and gives the project as bytes and knows no files
  const queue = createQueue(); // whoever reads or changes the project
  const onMachine = createQueue(); // whoever uses the machine's engine; always taken before `queue`, never inside it
  const exclusive = (run) => onMachine(() => queue(run));
  const pages = new Set();
  const leases = new Map(); // id -> { id, version, state (what the page's engine said last), loaded, tainted, driver }
  const media = new Map(); // id -> { file, size, mtimeMs }
  const waiting = new Map(); // id of a question to a page -> { page, resolve }
  let machine = engine; // null after it ended by itself
  let committed = fromMachine(await capture(machine, false));
  let context = {}; // what the project file does not hold: open sequence, playhead, selection
  let contextByMachine = false; // the pages do not know it yet
  let version = 1;
  let machineVersion = version;
  let machineContext = "{}";
  let editedInPage = false; // where the last change was made; only there it can be undone
  let driver = null;
  let running = null; // the page a call of the agent runs in
  let bridge = null;
  let exchanges = 0; // how often a person put another project in place of the committed one
  let personTouched = personUnsaved; // unsaved work of a person is in `committed`
  let draft = earlierDraft; // file in /work with a person's work that has no file of its own
  const drafts = new Set(); // those of documents in other tabs
  let problem = "";
  let exporting = false;
  let closed = false;
  let ids = 0;

  // What the agent left half done in the machine's engine, such as a command that waits for a point. Only there it can go on.
  let halfDone = unfinished(committed);

  committed.version = version;
  releaseDraft();
  context = await machineState();
  machineContext = JSON.stringify(context);
  watchMachine();
  const control = await startControl(async (method, params) => {
    const answer = running && (await question(running, { type: "request", method, params }));
    return answer ? { ok: answer.ok, result: answer.result, error: answer.error } : { ok: false, error: "the page went away" };
  }, { bridge: gui.bridge, stateDir });

  // -------------------------------------------------------------------------------------------
  // The machine's engine

  // Headless the content decides whether there is unsaved work.
  function fromMachine(doc) {
    return { ...doc, dirty: doc.path ? !doc.saved : Boolean(doc.dirty) };
  }

  function watchMachine() {
    const mine = machine;
    mine.client.onclose = () => {
      log("the headless engine ended, it is started again with the next call");
      if (machine === mine) machine = null;
    };
  }

  function runCommand(step, values = {}, timeout) {
    return callTool(machine, step.id, fill(web.run, { id: step.id, params: fill(step.params ?? {}, values) }), timeout);
  }

  // Null when nothing is; otherwise the state as interrupted() takes it.
  function unfinished({ running: command, inside }) {
    return command || inside?.length ? { running: command, inside } : null;
  }

  // Empty when there is nothing to describe, e.g. no open sequence.
  async function machineState() {
    if (!web.context) return {};
    if (!web.context.inspect) return (await inspect(machine)).context ?? {};
    const answer = await runCommand(web.context.inspect[0]).catch(() => null);
    return answer ? Object.fromEntries(Object.entries(web.context.keys).map(([key, keys]) => [key, at(answer, keys)])) : {};
  }

  // Brings the machine's engine to the committed state. Runs in `exclusive`: it may swap the project's file.
  async function sync() {
    if (!machine) {
      machine = await host.startBackend();
      machineVersion = committed.untouched ? committed.version : 0;
      machineContext = "{}";
      watchMachine();
    }
    if (machineVersion !== committed.version) {
      const saved = !committed.dirty && isSaved(committed, committed.file, false);
      const opened = { ...committed, saved, context: null };
      session()?.notes.push(...(await openIn(machine, opened)), ...interrupted(halfDone ?? {}));
      halfDone = null;
      machineContext = "{}";
      if (opened.path !== committed.path) moved(opened);
      machineVersion = committed.version;
    }
    if (committed.viewed) machine.viewed = viewKey(committed);
    const wanted = JSON.stringify(context);
    // Another view would end what the agent left half done.
    if (halfDone || wanted === machineContext) return;
    // A step without a value, or for something that no longer exists, does not matter.
    for (const step of web.context.restore) if (hasValues(step, context)) await runCommand(step, context).catch(() => {});
    machineContext = wanted;
  }

  // The committed project had no file and got one, because the machine could not take it without.
  function moved({ path: file, name: title }) {
    if (personTouched) files.savedForPerson(file, 0);
    Object.assign(committed, { path: file, name: title, dirty: false, version: ++version });
    personTouched = false;
    dropDraft();
    tellProject();
    for (const page of pages) follow(page, true);
  }

  const jobIds = async () => (await openJobs(machine)).map((job) => JSON.stringify(job.id));
  const goesOn = async (before) => Boolean(machine) && (await jobIds()).some((id) => !before.includes(id));

  // Commands may go on in the background and change the project at their end (proxies, mask tracking).
  async function settled(before) {
    while (await goesOn(before)) await delay(JOB_POLL_MS);
  }

  /** `run` works with the machine's engine and may change the project; what it did is committed. Runs in `exclusive`. */
  async function edit(run) {
    await sync();
    const before = await inspect(machine);
    const jobs = await jobIds();
    try {
      return await run();
    } finally {
      if (machine) {
        await settled(jobs);
        await commitMachine(before);
      }
    }
  }

  // `run` does not change the project: the person and the agent's other calls go on meanwhile. It gets what takeResults()
  // needs to know about the project it works with.
  function withMachine(run) {
    return onMachine(async () => {
      const start = await queue(async () => {
        await pull();
        await sync();
        return gui.results && { exchanges, path: committed.path, items: itemsById(committed.file, gui.results) };
      });
      return run(start);
    });
  }

  // An output can leave its result in the project itself, such as that an item of a render queue is done; the next output
  // would repeat it otherwise. Only that is taken over, the person may have changed the rest meanwhile, or opened another
  // project. `start` is what withMachine() gave the output.
  async function takeResults(start) {
    if (!machine || !start.items.size) return;
    const doc = await capture(machine, false);
    const after = itemsById(doc.file, gui.results);
    discard(doc);
    const found = () => (exchanges === start.exchanges || (start.path && committed.path === start.path) ? newResults(start.items, after, itemsById(committed.file, gui.results), gui.results) : new Map());
    if (!found().size) return;
    await queue(async () => {
      try {
        await pull(true);
        const results = found();
        if (!results.size) return;
        const project = JSON.parse(fs.readFileSync(committed.file, "utf8"));
        for (const item of project[gui.results.list]) Object.assign(item, results.get(item.id));
        const file = path.join(path.dirname(committed.file), `copy-${randomUUID()}.${gui.extension}`);
        fs.writeFileSync(file, JSON.stringify(project, null, 2));
        const isMachines = machineVersion === version;
        replaceCommitted({ ...committed, file, saved: false, dirty: true });
        if (isMachines) machineVersion = version;
        editedInPage = false;
        for (const page of pages) follow(page, false);
      } finally {
        sendAll({ type: "free" });
      }
    });
  }

  async function commitMachine(before) {
    let after = await inspect(machine);
    if (after.none) after = await openBlank(machine);
    halfDone = unfinished(after);
    context = await machineState();
    machineContext = JSON.stringify(context);
    contextByMachine = true;
    let same = after.revision === before.revision;
    if (same && after.path === before.path && after.name === before.name && after.dirty === before.dirty) return;
    const doc = fromMachine(await capture(machine, false));
    if (hasTabs) {
      // Every tab counts its revisions from one: only the content tells a saved document from another one.
      same = sameBytes(committed.file, doc.file);
      if (!same && (after.path !== before.path || after.name !== before.name)) switchDraft(doc);
    }
    if (!same) editedInPage = false;
    replaceCommitted({ ...doc, viewed: doc.viewed || (same && committed.viewed) });
    machineVersion = version;
    if (!committed.dirty) personTouched = false;
    if (same && committed.path && !committed.dirty) dropDraft();
    for (const page of pages) follow(page, same && committed.path && !committed.dirty);
  }

  // The page gets the state that was just committed. Only `saved`, it keeps its undo history.
  function follow(page, saved) {
    if (!page.lease) return;
    if (saved && page.lease.loaded && page.lease.version === version - 1) adopt(page);
    else load(page);
  }

  // This document takes the place in front. A draft stays for when somebody returns to its tab; its content is what they find
  // there, while names repeat. A document that is in its own file needs none, whatever it has in common with one.
  function switchDraft({ file, path: docPath, dirty }) {
    if (draft) drafts.add(draft);
    draft = (!docPath || dirty) && [...drafts].find((kept) => sameBytes(kept, file)) || null;
    drafts.delete(draft);
  }

  // A draft that was opened, or saved over, is the document's own file from now on: it must not go away as a draft.
  function releaseDraft() {
    if (!committed.path) return;
    const own = path.resolve(workDir, committed.path);
    drafts.delete(own);
    if (draft === own) draft = null;
  }

  function replaceCommitted(doc) {
    discard(committed);
    committed = { ...doc, untouched: false, version: ++version };
    releaseDraft();
    tellProject();
  }

  // -------------------------------------------------------------------------------------------
  // Pages

  const send = (page, message) => page.ws.readyState === page.ws.OPEN && page.ws.send(JSON.stringify(message));
  const sendAll = (message) => pages.forEach((page) => send(page, message));
  const note = (page, text) => send(page, { type: "note", text });
  const projectMessage = () => ({ type: "project", path: committed.path, name: committed.name, dirty: committed.dirty, draft, problem });
  const tellProject = () => sendAll(projectMessage());
  const tellRoles = () => pages.forEach((page) => send(page, { type: "role", driver: page === driver, taken: Boolean(driver) && page !== driver, readOnly: page.readOnly }));

  // Null when the page is lost meanwhile.
  function question(page, message) {
    if (!page.lease) return null;
    const id = ++ids;
    send(page, { ...message, id, lease: page.lease.id });
    return new Promise((resolve) => {
      const asked = Date.now();
      const timer = setInterval(() => {
        if (Date.now() - page.alive > ALIVE_MS || Date.now() - asked > REQUEST_MS) lose(page, "it does not answer");
      }, 500);
      waiting.set(id, {
        page,
        resolve(answer) {
          clearInterval(timer);
          waiting.delete(id);
          resolve(answer);
        },
      });
    });
  }

  // Nothing the page did since the last commit counts any more; it has to say hello again.
  function lose(page, reason) {
    if (!page.app) return;
    log(`window page lost: ${reason}`);
    if (page.busy && page.lease) page.lease.tainted = true;
    page.lease = null;
    page.app = false;
    page.isLoaded();
    for (const { page: asked, resolve } of [...waiting.values()]) if (asked === page) resolve(null);
    send(page, { type: "lost" });
    if (driver !== page) return;
    driver = null;
    const next = [...pages].find((p) => p.app && !p.readOnly);
    if (next) lead(next);
    else tellRoles();
  }

  function lead(page) {
    driver = page;
    if (page.lease) page.lease.driver = true;
    tellRoles();
  }

  function usable(page) {
    if (!page?.lease?.loaded || page.lease.version !== version) return false;
    if (Date.now() - page.alive <= ALIVE_MS) return true;
    lose(page, "it is silent");
    return false;
  }

  function load(page) {
    // One load at a time; loaded() asks for the next one.
    if (page.lease && !page.lease.loaded) return;
    const lease = { id: ++ids, version, state: null, loaded: false, tainted: false, driver: page === driver };
    leases.set(lease.id, lease);
    if (leases.size > MAX_LEASES) leases.delete(leases.keys().next().value);
    page.lease = lease;
    page.loading = new Promise((resolve) => (page.isLoaded = resolve));
    const text = fs.readFileSync(committed.file, inline ? "base64" : "utf8");
    const { path: file, name: title, dirty } = committed;
    send(page, { type: "load", lease: lease.id, doc: text, state: { path: file, name: title, dirty }, context, fit: !committed.viewed && !committed.untouched, media: inline ? [] : mediaIn(gui.results ? without(text, [gui.results.list]) : text) });
  }

  function loaded(page, message) {
    if (page.lease?.id !== message.lease) return;
    if (message.error) {
      note(page, `The project could not be opened in the browser: ${message.error}`);
      return lose(page, `cannot open the project: ${message.error}`);
    }
    confirm(page.lease, message.state);
    if (page.lease.version !== version) return load(page);
    page.isLoaded();
  }

  function confirm(lease, state) {
    lease.loaded = true;
    lease.state = state;
    if (lease.version === version) contextByMachine = false;
  }

  // The project was saved under `committed.path`; the page has the same content.
  function adopt(page) {
    if (!page.lease) return; // gone; hello() makes up for it
    page.lease.version = version;
    page.lease.state = { ...page.lease.state, path: committed.path, dirty: false };
    send(page, { type: "adopt", lease: page.lease.id, path: committed.path });
  }

  // Files in /work that the project names. A page reads them in pieces under their id, see media().
  function mediaIn(text) {
    const found = [];
    for (const token of new Set(text.match(PATH_TOKEN_RE))) {
      const entry = mediaEntry(JSON.parse(token));
      if (entry) found.push(entry);
    }
    return found;
  }

  function mediaEntry(file) {
    if (file === committed.path) return null;
    let stat;
    try {
      stat = fs.statSync(host.resolveInWork(file, "media"));
    } catch {
      return null; // missing or outside /work: offline in the page too
    }
    if (!stat.isFile()) return null;
    const { size, mtimeMs } = stat;
    const id = createHash("sha256").update(JSON.stringify([file, size, mtimeMs])).digest("hex").slice(0, 32);
    media.set(id, { file, size, mtimeMs });
    return { id, path: file, name: path.basename(file), size };
  }

  // -------------------------------------------------------------------------------------------
  // What comes from a page

  /** Takes the person's changes over and returns the state of the page; with `hold` it then takes no input until `free`. */
  async function pull(hold = false) {
    const page = driver;
    if (!usable(page)) return null;
    const change = await question(page, { type: "snapshot", hold });
    if (change) await take(page, change);
    return change?.state ?? null;
  }

  // `change` is what differs from the last state acknowledged to the page: { seq, state, doc, context, person }.
  async function take(page, change, lease = page.lease) {
    page.seq = change.seq;
    if (change.context && JSON.stringify(change.context) !== JSON.stringify(context)) {
      context = change.context;
      contextByMachine = false;
      committed.viewed = true;
    }
    // What the person is in the middle of leaves the version as it is.
    const { running: command, inside } = change.state;
    Object.assign(lease.state, { running: command, inside });
    if (!change.doc) return;
    const before = committed;
    const file = path.join(path.dirname(before.file), `copy-${randomUUID()}.${gui.extension}`);
    fs.writeFileSync(file, change.doc, inline ? "base64" : "utf8");
    // Compared within the page: it counts revisions on its own, not like the machine.
    const another = replaced(lease.state, change.state);
    // A new revision can stand for less than a change of the project, such as another layout in front.
    if (inline && !another && ["path", "name", "dirty"].every((key) => change.state[key] === lease.state[key]) && sameBytes(before.file, file)) {
      fs.rmSync(file);
      lease.state = change.state;
      return send(page, { type: "ack", seq: change.seq });
    }
    if (another) exchanges++;
    if (another && hasTabs) leave(page, before);
    const known = { ...before, draft };
    // It belongs to the project that went away, whose last state must stay in it.
    if (another && hasTabs) switchDraft({ ...change.state, file });
    else if (another) draft = null;
    editedInPage = true;
    replaceCommitted({ ...change.state, file, saved: false, viewed: true });
    lease.version = version;
    lease.state = change.state;
    send(page, { type: "ack", seq: change.seq });
    if (change.person) personTouched = true;
    // A path the page chose is not one of this machine yet.
    // Another tab with an empty document, or with one that is in its file in /work already, has nothing to save.
    const isKept = another && hasTabs && !committed.dirty && (!committed.path || (path.isAbsolute(committed.path) && inWork(committed.path) && fs.existsSync(committed.path)));
    if (!isKept && (change.person || (committed.path && committed.path !== before.path))) await savePerson(page, before.path);
    // Only now the project has its path in /work, or a draft.
    if (change.person) tellAgent(known, another);
    if (!committed.dirty) personTouched = false;
    for (const other of pages) if (other !== page && other.lease) load(other);
  }

  // The person put another tab in front of `doc`. The page and the machine let go of it, so unsaved work of the agent needs a
  // file; a draft has the person's work already.
  function leave(page, doc) {
    if (!doc.dirty || doc.untouched) return;
    if (draft && fs.existsSync(draft)) return fs.copyFileSync(doc.file, draft);
    draft = keepInWork(doc);
    files.savedForPerson(draft, Date.now());
    note(page, `The project that was in front is kept in ${draft}.`);
    session()?.notes.push(`A person put another project in front in the ${name} window; the unsaved state of the one before is kept in ${draft}.`);
  }

  // The agent of the session gets it with its next result.
  function tellAgent(known, another) {
    const link = session();
    if (link) personChanged(link, known, { ...committed, draft }, another);
  }

  // Writes the person's work into the project's own file; without one, or when that fails, into a draft in /work.
  async function savePerson(page, knownPath) {
    const start = Date.now();
    const chosen = committed.path;
    // The application in the page can only name files of its own (/projects/…): that becomes a new file in /work.
    problem = "";
    if (chosen) {
      try {
        const target = chosen === knownPath ? chosen : freeFile(path.join(workDir, fileName(chosen)));
        backUp(target);
        await writeCommitted(target);
        committed.path = target;
        committed.dirty = false;
        files.savedForPerson(target, start);
        dropDraft();
        adopt(page);
        return tellProject();
      } catch (err) {
        log(`cannot save the person's work into ${chosen}: ${err.message}`);
        problem = `Nothing can be saved into ${chosen === knownPath ? path.dirname(chosen) : workDir}; save the project elsewhere in ${workDir}.`;
        committed.path = knownPath;
        committed.dirty = true;
      }
    }
    try {
      if (draft && fs.existsSync(draft)) await writeCommitted(draft);
      else draft = keepInWork(committed);
      files.savedForPerson(draft, start);
    } catch (err) {
      log(`cannot keep the person's work: ${err.message}`);
      problem = `Your changes cannot be saved: ${err.message}`;
    }
    tellProject();
  }

  // A name from the page for a file directly in /work.
  function fileName(title) {
    const base = path.basename(title).slice(-MAX_NAME);
    if (["", ".", ".."].includes(base)) throw new Error(`${JSON.stringify(title)} is not a file name`);
    return base;
  }

  // Its content is in the project's own file now.
  function dropDraft() {
    if (draft) fs.rmSync(draft, { force: true });
    draft = null;
  }

  const kindOf = (file) => web.files?.[path.extname(file).slice(1).toLowerCase()];

  const digestOf = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

  // The engines keep the file they save over next to it. So does the person's work, except over what it wrote itself, also in
  // an earlier window: the original would be lost.
  function backUp(target) {
    const { backup } = kindOf(target) ?? {};
    if (!backup || !fs.existsSync(target) || written.get(target) === digestOf(target)) return;
    fs.copyFileSync(target, `${target.slice(0, -path.extname(target).length)}.${backup}`);
  }

  async function writeCommitted(target) {
    const real = fs.existsSync(target) ? fs.realpathSync(target) : target;
    const { convert } = kindOf(target) ?? {};
    const incoming = `${real}.workmux-${randomUUID().slice(0, 8)}${convert ? path.extname(target) : ""}`;
    try {
      if (convert) await promisify(execFile)(cli, fill(convert, { from: committed.file, to: incoming }), { cwd: workDir, env: cliEnv, timeout: CONVERT_MS });
      else fs.copyFileSync(committed.file, incoming);
      written.set(target, digestOf(incoming));
      fs.renameSync(incoming, real);
    } finally {
      fs.rmSync(incoming, { force: true });
    }
  }

  // The application in the page runs and can be seen, for the first time or again.
  async function hello(page, message) {
    if (closed || !pages.has(page) || page.away) return;
    page.app = true;
    const lease = leases.get(message.lease);
    if (!driver && !page.readOnly) lead(page);
    // The connection ended before the page could tell that it has the project.
    if (lease && !lease.loaded && message.opened) confirm(lease, message.opened);
    const current = lease && lease.loaded && !lease.tainted && lease.version === version;
    const work = lease?.driver && !page.readOnly && message.person && message.doc;
    if (current && ((work && page === driver) || message.clean)) {
      page.lease = lease;
      lease.driver ||= page === driver;
      page.isLoaded();
      const known = contextByMachine;
      send(page, { type: "resume", lease: lease.id, context: known ? context : null });
      if (page === driver) await take(page, { ...message, context: known ? null : message.context });
      // Its last change was saved after it went away.
      if (message.clean && committed.path && !committed.dirty && (message.state.dirty || message.state.path !== committed.path)) adopt(page);
      return;
    }
    if (work) {
      const start = Date.now();
      const doc = { name: message.state.name, file: path.join(path.dirname(committed.file), `copy-${randomUUID()}.${gui.extension}`) };
      fs.writeFileSync(doc.file, message.doc, inline ? "base64" : "utf8");
      const file = keepInWork(doc);
      discard(doc);
      files.savedForPerson(file, start);
      note(page, `The project went on while this page was away. Your last changes are in ${file}.`);
      session()?.notes.push(`A person's changes in the ${name} window, made while its page was disconnected, are not in the project; they are in ${file}.`);
    }
    page.lease = null;
    load(page);
  }

  async function takeOver(page) {
    if (page.readOnly || !page.app || page === driver) return;
    await pull();
    lead(page);
    if (!usable(page)) load(page);
  }

  // A project the person added from their device, now in /work.
  async function openForPerson(page, file) {
    if (page !== driver) return;
    host.resolveInWork(file, "project");
    await pull(true);
    if (hasTabs) leave(page, committed);
    const kept = !hasTabs && committed.dirty && !committed.untouched ? keepInWork(committed) : null;
    if (kept) note(page, `The project that was open is kept in ${kept}.`);
    const known = { ...committed, draft: kept ?? draft };
    try {
      await edit(() => ask(machine, "open", { path: file }));
    } catch (err) {
      return note(page, `${path.basename(file)} cannot be opened: ${err.message}`);
    } finally {
      sendAll({ type: "free" });
    }
    if (!hasTabs) draft = null; // it belongs to the project that went away
    tellAgent(known, true);
  }

  // The person's export, on the machine like the agent's.
  async function exportForPerson(page) {
    if (page !== driver || exporting) return;
    exporting = true;
    const start = Date.now();
    const [step] = web.export.steps;
    const file = freeFile(path.join(workDir, `${baseName(committed)}.${web.export.extension}`));
    const tell = (message) => sendAll({ type: "export", path: file, ...message });
    try {
      const { id, client } = await withMachine(async () => {
        if (!gui.jobStarted) tell({});
        const started = await runCommand(step, { path: file }, gui.jobStarted ? undefined : EXPORT_MS);
        return { id: started?.[gui.jobStarted], client: machine };
      });
      while (gui.jobStarted) {
        if (machine !== client) throw new Error("the engine ended");
        const job = (await ask(machine, "jobs")).find((j) => j.id === id);
        if (!job) throw new Error("the export is gone");
        const error = at(job, web.export.error);
        if (error) throw new Error(error);
        if (at(job, gui.jobFinished)) break;
        tell({ progress: at(job, web.export.progress) });
        await delay(JOB_POLL_MS);
      }
      files.savedForPerson(file, start);
      tell({ done: true });
    } catch (err) {
      log(`export for a person failed: ${err.message}`);
      tell({ error: err.message });
    } finally {
      exporting = false;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Files from the person's device: into /work first, or neither the export nor the agent would have them

  function startUpload(page, { upload, name: title, size }) {
    const fail = (error) => send(page, { type: "uploaded", upload, error });
    if (page !== driver) return fail("only the page that controls the window can add files");
    if (typeof title !== "string" || !Number.isSafeInteger(size) || size < 0) return fail("no name or size");
    const temporary = path.join(workDir, `.workmux-upload-${randomUUID()}`);
    try {
      page.uploads.set(upload, { title: fileName(title), size, received: 0, temporary, fd: fs.openSync(temporary, "wx"), start: Date.now() });
    } catch (err) {
      return fail(err.message);
    }
    if (!size) uploadPart(page, upload, Buffer.alloc(0));
  }

  function uploadPart(page, upload, bytes) {
    const entry = page.uploads.get(upload);
    if (!entry) return;
    try {
      if (entry.received + bytes.length > entry.size) throw new Error("more bytes than announced");
      for (let done = 0; done < bytes.length; ) done += fs.writeSync(entry.fd, bytes, done);
      entry.received += bytes.length;
      if (entry.received === entry.size) finishUpload(page, upload, entry);
      else send(page, { type: "uploaded", upload, received: entry.received });
    } catch (err) {
      dropUpload(page, upload, entry);
      send(page, { type: "uploaded", upload, error: err.message });
    }
  }

  function finishUpload(page, upload, entry) {
    const file = freeFile(path.join(workDir, entry.title));
    fs.renameSync(entry.temporary, file);
    dropUpload(page, upload, entry);
    files.savedForPerson(file, entry.start);
    send(page, { type: "uploaded", upload, media: mediaEntry(file) });
  }

  function dropUpload(page, upload, { fd, temporary }) {
    page.uploads.delete(upload);
    fs.closeSync(fd);
    fs.rmSync(temporary, { force: true });
  }

  // -------------------------------------------------------------------------------------------

  // Every message is handled here. `view` and pages that do not control the window reach nothing that writes.
  function receive(page, message) {
    page.alive = Date.now();
    if (message.input && page === driver) onInput();
    const reported = (done) =>
      done.catch((err) => {
        log(`window page: ${err.message}`);
        note(page, err.message);
      });
    const queued = (run) => reported(queue(run));
    switch (message.type) {
      case "alive":
        return;
      case "hello":
        page.away = false;
        return queued(() => hello(page, message));
      case "away":
        page.away = true;
        return lose(page, "it was hidden or closed");
      case "loaded":
        return loaded(page, message);
      case "answer":
      case "snapshot": {
        const asked = waiting.get(message.id);
        if (asked?.page === page) asked.resolve(message);
        return;
      }
      case "changed": {
        const { lease } = page;
        if (page !== driver || !lease?.loaded || lease.id !== message.lease) return;
        return queued(() => {
          if (closed || lease.tainted || lease.version !== version || message.seq <= page.seq) return;
          // A page that went away while this waited counts, one that somebody took the control from does not.
          if (page === driver || page.lease !== lease) return take(page, message, lease);
        });
      }
      case "reload":
        if (page === driver || !page.lease) return;
        note(page, "Only the page that controls the window changes the project. Your change was not kept.");
        return load(page);
      case "take":
        return queued(() => takeOver(page));
      case "export":
        return exportForPerson(page);
      case "upload":
        return startUpload(page, message);
      case "open":
        return reported(exclusive(() => openForPerson(page, String(message.path))));
    }
  }

  function connect(ws, visitor) {
    if (closed) return ws.close(1013, "the window is closing");
    const page = { ws, readOnly: visitor.readOnly, app: false, away: false, alive: Date.now(), lease: null, seq: 0, busy: false, loading: null, isLoaded() {}, uploads: new Map() };
    pages.add(page);
    ws.on("message", (data, binary) => {
      if (binary) {
        page.alive = Date.now();
        // The first four bytes are the number of the upload.
        return data.length > 4 && uploadPart(page, data.readUInt32BE(0), data.subarray(4));
      }
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return ws.close(1007, "not JSON");
      }
      receive(page, message);
    });
    ws.on("close", () => {
      for (const [upload, entry] of page.uploads) dropUpload(page, upload, entry);
      pages.delete(page);
      lose(page, "its connection ended");
    });
    const { api, commands: steps } = web;
    const described = web.context && { inspect: steps.inspect, keys: gui.context?.keys, ...web.context };
    send(page, { type: "welcome", api, commands: steps, context: described, state: { ...gui.state, ...gui.windowState, inside: gui.context?.inside }, extension: gui.extension, projects: Object.keys(web.files ?? { [gui.extension]: {} }), openAccept: web.openAccept, standalone: web.standalone, emptyState: gui.emptyState, contentRevision: gui.contentRevision, viewKeys: gui.viewKeys, noDocument: gui.noDocument, jobs: Boolean(gui.jobStarted) });
    send(page, projectMessage());
    tellRoles();
  }

  // -------------------------------------------------------------------------------------------
  // Calls of the agent

  // Where a call runs: `direct` asks the machine about its jobs, `output` only writes files there, `machine` may change
  // the project there (files, and what the browser cannot do), `page` is everything else. An argument that looks like a file
  // can be something else in a command of `web.page`.
  function placeOf(params) {
    const { name: tool, arguments: args = {} } = params;
    // Text can hold several commands, and one for an output asks for its parameters.
    if (commands.isTyped(params)) return commands.hasCode(params) || commands.words(params).some((id) => listed([...web.machine, ...web.outputs], id)) ? "machine" : "page";
    const places = commands.steps(args).map((step) => {
      const names = [tool, commands.stepName(step)];
      if (names.some((n) => listed(web.direct, n))) return "direct";
      if (names.some((n) => listed(web.outputs, n))) return "output";
      if (names.some((n) => listed(web.machine, n))) return "machine";
      return !names.some((n) => listed(web.page ?? [], n)) && host.namesFile(step) ? "machine" : "page";
    });
    if (places.every((place) => place === "direct")) return "direct";
    if (places.every((place) => place === "direct" || place === "output")) return "output";
    return places.every((place) => place === "page") ? "page" : "machine";
  }

  const undoes = (params) => Boolean(web.undo) && [params.name, commands.stepName(params.arguments), ...commands.words(params)].some((id) => web.undo.includes(id));

  async function engineCall(request, schema, options) {
    const { client } = machine;
    try {
      return await client.request(request, schema, options);
    } catch (err) {
      if (!(err instanceof McpError && err.code === ErrorCode.ConnectionClosed)) throw err;
      return textResult(`The ${name} engine ended during this call. The project goes on from the state before it; inspect it before you repeat the call.`);
    }
  }

  // Runs `work`, which talks to the application of `page`; LOST when the page went away meanwhile.
  async function inPage(page, work) {
    const { lease } = page;
    running = page;
    page.busy = true;
    try {
      if (!bridge) {
        bridge = await ui.startBridge(control);
        bridge.control = async (method, params) => (await question(running, { type: "request", method, params }))?.result;
      }
      const result = await work();
      return page.lease === lease ? result : LOST;
    } catch (err) {
      if (page.lease !== lease) return LOST;
      if (!(err instanceof McpError && err.code === ErrorCode.ConnectionClosed)) throw err;
      bridge = null;
      lose(page, "the bridge to it ended");
      return LOST;
    } finally {
      running = null;
      page.busy = false;
    }
  }

  // What keeps a call from running, as its result. Takes the person's changes over first.
  async function refused({ params }, options, hold) {
    options?.signal?.throwIfAborted();
    const dialog = usable(driver) ? await inPage(driver, () => ui.openDialog(bridge)) : null;
    if (dialog && dialog !== LOST) return textResult(ui.dialogText(dialog));
    const shown = await pull(hold);
    if (shown?.inside?.length) return textResult(insideText(shown.inside));
    if (shown?.running && commands.isTyped(params)) return textResult(ui.typingText(shown.running));
    if (!ui.discards(params, [...gui.discardCommands, ...web.discardCommands])) return null;
    if (personTouched && committed.dirty) return textResult(ui.discardText);
    if (!hasTabs) draft = null; // it belongs to the project that goes away
    return null;
  }

  const insideText = (part) => `A person is editing ${JSON.stringify(part)} inside the project in the ${name} window, and your call would land in it or end it. Nothing was done. Ask them to finish, then repeat the call.`;

  // LOST when there is no page to run it in, or it went away before the result was committed.
  async function pageCall(request, schema, options) {
    // A page that is just loading the project is worth a moment.
    if (driver?.lease && !driver.lease.loaded) await Promise.race([driver.loading, delay(LOAD_WAIT_MS)]);
    const refusal = await refused(request, options, false);
    if (refusal) return refusal;
    if (!usable(driver)) return LOST;
    const page = driver;
    const { running: typing } = page.lease.state;
    return inPage(page, async () => {
      const commit = async () => {
        const change = await question(page, { type: "snapshot" });
        if (!change) return;
        // Left half done, the call would go on in a page that can go away any time. It is not taken over, see LOST.
        if (change.state.inside?.length || (change.state.running && change.state.running !== typing)) return load(page);
        await take(page, change);
      };
      try {
        const answer = await bridge.client.request(request, schema, options);
        const cancelled = await ui.cancelledDialog(bridge, request.params, answer);
        await commit();
        return cancelled ?? answer;
      } catch (err) {
        // The client gave the call up; what was done is in the page and stays.
        if (page.lease) await commit();
        throw err;
      }
    });
  }

  async function machineCall(request, schema, options) {
    try {
      return (await refused(request, options, true)) ?? (await edit(() => engineCall(request, schema, options)));
    } finally {
      sendAll({ type: "free" });
    }
  }

  // The engine breaks an output off when it has to open the project of the page. One the agent does not wait for
  // (`calls.jobs`) therefore keeps it until its end, only the answer goes out at once.
  function outputCall(request, schema, options) {
    if (!gui.results) return withMachine(() => engineCall(request, schema, options));
    return new Promise((resolve, reject) => {
      withMachine(async (start) => {
        const jobs = await jobIds();
        const result = await engineCall(request, schema, options);
        // What the output wrote is there; an error now would make the agent repeat it.
        try {
          if (await goesOn(jobs)) resolve(result);
          await settled(jobs);
          await takeResults(start);
        } catch (err) {
          log(`cannot take the results of an output into the project: ${err.message}`);
        }
        resolve(result);
      }).catch(reject);
    });
  }

  async function agentCall(request, schema, options) {
    const place = placeOf(request.params);
    if (place === "direct" && machine) return engineCall(request, schema, options);
    if (place === "output") return outputCall(request, schema, options);
    if (place === "page" && !halfDone && (editedInPage || !undoes(request.params))) {
      const result = await queue(() => pageCall(request, schema, options));
      if (result !== LOST) return result;
    }
    return exclusive(() => machineCall(request, schema, options));
  }

  // Read on the machine: the same tools and resources in both engines.
  const onEngine = (run) => withMachine(() => run(machine.client));
  const info = { version: machine.client.getServerVersion(), capabilities: machine.client.getServerCapabilities(), instructions: machine.client.getInstructions() };

  return {
    connect,
    /** What stands under the session instead of its engine. */
    backend: {
      client: {
        getServerVersion: () => info.version,
        getServerCapabilities: () => info.capabilities,
        getInstructions: () => info.instructions,
        listTools: (...args) => onEngine((client) => client.listTools(...args)),
        listResources: (...args) => onEngine((client) => client.listResources(...args)),
        readResource: (...args) => onEngine((client) => client.readResource(...args)),
        request: (request, schema = CallToolResultSchema, options) => agentCall(request, schema, options),
      },
      transport: {
        get pid() {
          return machine?.transport.pid;
        },
      },
    },
    state: () => committed,
    hasPersonWork: () => personTouched && committed.dirty,
    /** The file behind a media id while it is the one the project was loaded with; null otherwise. */
    media(id) {
      const entry = media.get(id);
      try {
        const stat = entry && fs.statSync(host.resolveInWork(entry.file, "media"));
        return stat && stat.size === entry.size && stat.mtimeMs === entry.mtimeMs ? entry : null;
      } catch {
        return null;
      }
    },
    /** Ends the window and gives back the headless engine with everything in it. */
    release() {
      return exclusive(async () => {
        await pull(true);
        closed = true;
        const notes = [];
        await sync().catch((err) => {
          if (committed.untouched) return log(`cannot start the headless engine: ${err.message}`);
          const file = keepInWork(committed);
          log(`cannot reopen the project headless: ${err.message}; kept as ${file}`);
          notes.push(`The project from the window could not be reopened; its state is in ${file}, open that file.`);
        });
        await stop();
        if (machine) machine.client.onclose = undefined;
        discard(committed);
        return { machine, notes, draft, unsaved: committed.dirty && !committed.untouched, personUnsaved: personTouched && committed.dirty };
      });
    },
    /** SIGTERM: ends everything, the project is not moved. */
    async kill() {
      closed = true;
      await Promise.all([stop(), machine && ui.retire(machine)]);
    },
  };

  async function stop() {
    for (const page of [...pages]) {
      lose(page, "the window closes");
      page.ws.close(1001, "the window was closed");
    }
    control.close();
    if (bridge) await ui.retire(bridge);
  }
}
