// GENERATED from craft-common/gui/manager.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The window of a plugin: opens and closes the desktop application while MCP sessions keep running.
//
// Without a window every session has its own headless CLI, as always. While the window is open, one session talks to
// the desktop application instead (the CLI in bridge mode), so the person and the agent work on the same document. The
// session's `Mcp-Session-Id` stays; only the backend under it is swapped, between calls, and the document moves along.
//
// With `gui.web` the window has two versions: in the browser, where the application runs in the person's page and the
// headless engine stays (browser.mjs), and the cloud version described above (desktop.mjs). The person at the page
// switches between them; the document moves along.
//
// With `gui.agent` the calls get into the application through its own AI agent, and the session's headless engine stays
// next to the window with the same document (agent.mjs).
//
// The host (the plugin's server.mjs) gives `startBackend()` for a headless engine, `resolveInWork()`, `namesFile()` (does
// a call name a file in its arguments?), `isHidden()` (is a tool not for the agent?) and `log()`, and
// calls adopt() for every new session, handleHttp() for the contract's calls and touch() before it looks for idle sessions.
// What differs per application comes from the `gui` key of craft.json (or from gui.json), see craft-common/README.md.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import { createCommands } from "./commands.mjs";
import { CLOSE_PATH, HUMAN_CHANGED, OPEN_PATH, STATE_PATH, loadContract } from "./contract.mjs";
import { Desktop } from "./desktop.mjs";
import { QUERY_TIMEOUT_MS, at, createDocuments, fill, itemsById, newResults, personChanged, replaced, resultJson, takeChange } from "./documents.mjs";
import { createFiles } from "./files.mjs";

const COPY_AFTER_MS = 2_000; // copy of the document once the person or the agent pauses …
const COPY_EVERY_MS = 10_000; // … and at least this often while they do not
const SWITCH_IDLE_MS = 10_000; // the window's session must be quiet this long before the window moves to another one
const PERSON_STEP_MS = 2_000; // what a person starts with a click, such as opening a project, shows up within this long
const LOOK_EVERY_MS = 30_000; // with gui.agent a look at the person's changes shows in the window, so it comes less often
const DIALOG_CHECK_MS = 500;
const PERSON_ACTIVE_MS = 5 * 60_000; // after the last input the window stays with its session this long

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const textResult = (text) => ({ content: [{ type: "text", text }], isError: true });

// What the rest expects of an application whose document agent.mjs moves.
const AGENT_GUI = { extension: "json", calls: {}, sameDocument: [], untouchedRevision: 0, openCommands: [], discardCommands: [] };

export function createWindow({ gui: settings, name, cli, workDir, idleMs, env, host }) {
  const { log } = host;
  const gui = settings.agent ? { ...AGENT_GUI, ...settings } : settings;
  const agent = gui.agent && import("./agent.mjs");
  const contract = loadContract(env, { web: Boolean(gui.web) });
  const stateDir = env.CRAFT_GUI_DIR || path.join(os.homedir(), ".craft-window");
  const documents = createDocuments({ gui, stateDir, workDir, host, agent });
  const { hasTabs, ask, callTool, openJobs, inspect, capture, discard, isBlank, isKept, startWith, undoSwap, show, openIn, headlessWith, keptFile, keepInWork, keepShown, keepTabs, dropTabs, keepOtherTabs, keepCrashCopies } = documents;
  const commands = createCommands({ gui, ask: (backend, params) => callTool(backend, "the list of commands", params) });
  const files = createFiles({ workDir, log });
  const written = new Map(); // file -> digest of what the version in the browser wrote into it last
  const cliEnv = { PATH: process.env.PATH, LANG: "C.UTF-8", HOME: os.homedir() }; // the CLI gets nothing else of this env
  const sessions = new Set(); // sessions adopted from the host, each with `link` = { backend, active, gate, … }
  let requested = false; // WorkMux has the window open
  let wanted = false; // should the application run? Not after a crash, until somebody starts it again
  let win = null; // the open window: { desktop, backend, sess, last, … }, in the browser { browser, backend, sess, … }
  let chosen = gui.web ? "browser" : "cloud"; // the version the person wants
  let orphan = null; // engine with the project of a window without a session, between its two versions
  let web = null;
  let looping = false;
  let again = false; // something changed since the loop last looked
  let stopped = false;
  let status = { state: "closed", message: "" };
  // What became of projects the application left unsaved (reportTabs), as {text, failed}: for the person until the window is
  // opened again, for the agent until the next call of any session. There may be no session yet, after a restart.
  const forPerson = [];
  const forAgent = [];

  function setStatus(state, message = "") {
    status = { state, message };
    log(`window ${state}${message ? `: ${message}` : ""}`);
    web?.statusChanged();
  }

  async function startBridge({ port, token, env: appEnv }) {
    const transport = new StdioClientTransport({
      command: cli,
      args: ["mcp", ...gui.bridge.args.map((a) => a.replace("{port}", port).replace("{work}", workDir))],
      cwd: workDir,
      env: { ...appEnv, ...(gui.bridge.tokenEnv && { [gui.bridge.tokenEnv]: token }) },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => process.stderr.write(`[window bridge] ${d}`));
    const client = new Client({ name: "workmux-window", version: "0.1.0" });
    try {
      await client.connect(transport, { timeout: QUERY_TIMEOUT_MS });
    } catch (err) {
      await transport.close().catch(() => {});
      throw err;
    }
    return { client, transport };
  }

  // -------------------------------------------------------------------------------------------
  // Sessions: `link.backend` is the current engine of a session, `link.gate` holds its calls during a swap

  function closeGate(link) {
    let open;
    const gate = new Promise((resolve) => (open = resolve));
    link.gate = gate;
    return () => {
      if (link.gate === gate) link.gate = null;
      open();
    };
  }

  // Waits for a moment without a running call or export and holds new calls from then on. Calls are not held while
  // waiting, the agent may need them (jobs.list). Null when `go()` stops holding meanwhile. Without `exports` only calls
  // count: the engine stays and goes on with its jobs.
  async function quiet(link, go, { exports = true } = {}) {
    let told = false;
    const done = (release) => {
      if (told) setStatus(status.state);
      return release;
    };
    for (;;) {
      if (!go()) return done(null);
      if (!link.active) {
        const release = closeGate(link);
        if (!exports) return done(release);
        const jobs = await openJobs(link.backend).catch((err) => {
          done(release)();
          throw err;
        });
        if (!jobs.length) return done(release);
        release();
      }
      if (!told) setStatus(status.state, "Waiting until the running call or export finishes.");
      told = true;
      await delay(link.active ? 50 : 1_000);
    }
  }

  function use(sess, backend) {
    const { link } = sess;
    link.backend = backend;
    link.known = null;
    // A headless engine that ends by itself ends its session; the window's bridge is replaced instead (see lost).
    if (backend !== win?.backend) backend.client.onclose = () => link.client.onclose?.();
  }

  const retire = (backend) => {
    backend.client.onclose = undefined;
    return backend.client.close().catch(() => {});
  };

  // What an inspect call says about the version of the document; saving under another name keeps the revision, and
  // two new documents have the same one.
  const version = (state) => `${state.revision} ${state.path} ${state.name}`;

  // Is `state` of the window something else than its session knows (`link.known`, the state after its last call)?
  const isNew = (link, state) => Boolean(link.known) && version(state) !== version(link.known);

  // A command that waits for input and that no call of the agent started is a person's.
  function know(link, state, byAgent = false) {
    if (state.running !== link.known?.running) link.personCommand = byAgent ? null : state.running;
    link.known = state;
    link.knownAt = Date.now();
  }

  // The window has `state` by a person's hand; the session is told with its next result.
  function changedByPerson(link, state) {
    const another = replaced(link.known, state);
    personChanged(link, { ...link.known, draft: link.draft }, state, another);
    // The draft belongs to the project that went away.
    if (another) link.draft = null;
    know(link, state);
  }

  /** Replaces `sess.backend` by one whose engine the window can swap; everything else in the host stays the same. */
  function adopt(sess) {
    const link = { active: 0, calls: new Set(), gate: null, lastCall: Date.now(), notes: [], humanChanged: false, exchange: null, personUnsaved: false, draft: null, known: null, knownAt: 0, personCommand: null, client: null };
    sess.link = link;
    use(sess, sess.backend);
    const forward = async (run) => {
      while (link.gate) await link.gate;
      link.active++;
      link.lastCall = Date.now();
      const ended = files.agentCall();
      try {
        return await run(link.backend.client);
      } finally {
        link.active--;
        link.lastCall = Date.now();
        // The host writes inline images of the result into /work right after this, before the next turn.
        setImmediate(ended);
      }
    };
    link.client = {
      onclose: undefined,
      getServerVersion: () => link.backend.client.getServerVersion(),
      getServerCapabilities: () => link.backend.client.getServerCapabilities(),
      getInstructions: () => link.backend.client.getInstructions(),
      listTools: (...args) => forward((client) => client.listTools(...args)),
      listResources: (...args) => forward((client) => client.listResources(...args)),
      readResource: (...args) => forward((client) => client.readResource(...args)),
      request: (...args) => forward((client) => call(sess, client, args)),
      close: () => leave(sess),
    };
    sess.backend = {
      client: link.client,
      transport: {
        get pid() {
          return link.backend.transport.pid;
        },
      },
    };
    sessions.add(sess);
    if (win && !win.sess) run();
  }

  // The session ends. The window outlives its session: the person may be working in it.
  async function leave(sess) {
    sessions.delete(sess);
    if (win?.sess === sess) win.sess = null;
    else await retire(sess.link.backend);
  }

  const latest = () => [...sessions].sort((a, b) => b.link.lastCall - a.link.lastCall)[0] ?? null;

  // -------------------------------------------------------------------------------------------
  // Calls of the agent

  async function call(sess, client, [request, schema, options]) {
    const { link } = sess;
    const start = Date.now();
    const inWindow = win?.desktop && link.backend === win.backend;
    const result = inWindow ? await callInWindow(win, link, client, request, schema, options) : await client.request(request, schema, options);
    if (link.personUnsaved && link.backend !== win?.backend) {
      const state = await inspect(link.backend).catch(() => null);
      if (state?.dirty === false) {
        link.personUnsaved = false;
        if (state.path) files.savedForPerson(state.path, start);
      }
    }
    if (gui.agent && !inWindow && !result.isError) await (await agent).noteCall(link.backend, request.params);
    noteOutputs(result);
    if (win && win.sess !== sess) scheduleMove();
    const answer = { ...result };
    const notes = [...link.notes.splice(0), ...forAgent.splice(0).map((note) => note.text)];
    if (notes.length) answer.content = [...(result.content ?? []), { type: "text", text: `Note: ${notes.join(" ")}` }];
    const summary = takeChange(link, name);
    if (summary) answer._meta = { ...result._meta, [HUMAN_CHANGED]: { summary } };
    return answer;
  }

  // Remembers the files that a job started by the agent writes after the call: {"job": 1, "path": …}, also in a batch.
  function noteOutputs(result) {
    if (!gui.jobStarted) return;
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (gui.jobStarted in node && typeof node.path === "string") files.agentOutput(node.path);
      Object.values(node).forEach(walk);
    };
    walk(resultJson(result));
  }

  // What keeps the agent out of the window right now; null = nothing. A file dialog comes from a program of its own, which
  // can start a moment after the command that asked for it was answered.
  const openDialog = async (w) => fileDialog(w) ?? (await appDialog(w.backend)) ?? fileDialog(w);
  const fileDialog = (w) => (w.desktop.fileDialogs().length ? "a file dialog" : null);

  async function appDialog(backend) {
    if (!gui.calls.ui) return null;
    const ui = await ask(backend, "ui");
    const found = gui.dialogs.find((keys) => at(ui, keys) != null);
    if (!found) return null;
    const dialog = at(ui, found);
    return dialog.command ?? (gui.typed && typeof dialog === "string" ? dialog : found.split(".").at(-1));
  }

  // Does `test` pass for a text anywhere in these arguments (also in a batch)?
  const someText = (args, test) => Boolean(args) && typeof args === "object" && Object.values(args).some((v) => (typeof v === "string" ? test(v) : someText(v, test)));

  // Is the call `params` one of these commands, by default those that replace the open project without asking, or does it name one? A typed
  // one asks in the window (cancelledDialog), and the same word can be input for another command. Where commands are typed,
  // a call has one step, and its other texts can be anything, such as a label "CLOSE".
  const discards = (params, ids = gui.discardCommands) => (gui.typed ? ids.includes(commands.stepName(params.arguments)) : ids.includes(params.name) || someText(params.arguments, (v) => ids.includes(v)) || commands.scriptWords(params).some((id) => ids.includes(id)));

  const dialogText = (dialog) => `A person has a dialog open in the ${name} window (${dialog}). Nothing was done. Ask them to finish or cancel it, then repeat the call.`;
  const discardText = `The project in the ${name} window has unsaved work of a person, and this command would discard it. Nothing was done. Save the project first, then repeat the call.`;

  const typingText = (command) => `A person is in the middle of the command ${command} in the ${name} window, and this call would type into it. Nothing was done. Use a tool that takes the whole command with its parameters, or ask them to finish it.`;

  // Commands that would discard unsaved work ask in the window instead of failing: {"dialog": ...}, also in a batch; one
  // typed without its parameters does so without a word. The dialog is cancelled and the agent gets this answer; null = the
  // command opened none.
  async function cancelledDialog(backend, params, result, dialogOpen = () => appDialog(backend), closeOthers = () => {}) {
    const mayHave = gui.dialogResult ? result.content?.some((c) => c.text?.includes(`"${gui.dialogResult}"`)) : Boolean(gui.calls.ui) && (!gui.typed || commands.isTyped(params));
    if (!mayHave || !(await dialogOpen())) return null;
    closeOthers();
    await ask(backend, "dismiss");
    return cancelledResult(result);
  }

  const cancelledResult = (result) =>
    textResult(`${name} opened a dialog in the window instead of running the command; it was cancelled. Pass every parameter the command needs, and save the project first when the command closes it. Answer of the command: ${result.content.map((c) => c.text ?? "").join(" ").slice(0, 2_000)}`);

  // Runs `send`, a call the application cannot answer while a file dialog is open (`gui.blockingDialogs`): one that opens
  // during it is closed. The answer is then that of a cancelled dialog.
  async function withoutFileDialog(w, send) {
    if (!gui.blockingDialogs) return send();
    let closed = false;
    const watch = setInterval(() => {
      if (!w.desktop.fileDialogs().length) return;
      closed = true;
      w.desktop.closeFileDialogs();
    }, DIALOG_CHECK_MS);
    try {
      const result = await send();
      return closed ? cancelledResult(result) : result;
    } finally {
      clearInterval(watch);
    }
  }

  // The project of the window, which is about to end. A file dialog left open would keep the application from answering.
  async function captureLast(w) {
    if (gui.blockingDialogs) w.desktop.closeFileDialogs();
    await w.backend.sync?.({ names: true });
    return capture(w.backend, true);
  }

  // The application in the window is not confined to /work, and the host does not look into scripts; null = they stay there.
  function outsideText(params) {
    for (const text of commands.scriptTexts(params)) {
      try {
        if (text.trim()) host.resolveInWork(text, "script");
      } catch (err) {
        return `${err.message}. Nothing was done.`;
      }
    }
    return null;
  }

  // Why this call must not reach the window now; null = it may.
  async function refusal(w, link, params) {
    const outside = outsideText(params);
    if (outside) return outside;
    const dialog = await openDialog(w);
    if (dialog) return dialogText(dialog);
    const isAlone = () => ![...link.calls].some((c) => c.sent);
    if (isAlone() && w.backend.isAhead?.(PERSON_STEP_MS)) await w.backend.sync();
    const state = await inspect(w.backend);
    // Once a parallel call is on its way, a new version can be the agent's own.
    if (isAlone()) {
      if (isNew(link, state)) {
        w.personTouched = true;
        changedByPerson(link, state);
      } else know(link, state);
      if (link.personCommand && commands.isTyped(params)) return typingText(link.personCommand);
    }
    // Saved work of a person is no longer theirs to lose; what comes next may be the agent's.
    if (!state.dirty) w.personTouched = false;
    w.personUnsaved = w.personTouched;
    if (w.personUnsaved && discards(params)) return discardText;
    return null;
  }

  // Does this call run nothing but `gui.exports`? One that only starts (`wait: false`) is answered in time.
  function onlyExports({ name: tool, arguments: args }) {
    const steps = commands.steps(args);
    return Boolean(gui.exports) && steps.length > 0 && steps.every((step) => step.params?.wait !== false && [tool, commands.stepName(step)].some((id) => gui.exports.includes(id)));
  }

  // Runs an export on a copy of the project in a headless engine of its own: the window answers no call for longer than
  // about a minute, and the person would wait with it.
  async function exportCopy(w, link, request, schema, options) {
    let doc = null;
    let opened = null;
    let backend = null;
    try {
      try {
        doc = await capture(w.backend, true);
        backend = await host.startBackend();
        opened = { ...doc };
        await openIn(backend, opened);
      } catch (err) {
        log(`cannot copy the project for an export: ${err.message}`);
        return textResult(`The project in the ${name} window could not be copied for the export (${err.message}). Nothing was exported. Repeat the call.`);
      }
      const result = await backend.client.request(request, schema, options).catch((err) => {
        if (err.code !== ErrorCode.ConnectionClosed) throw err;
        backend = null;
        return textResult(`The ${name} engine ended during this export; its files may be incomplete. The project in the window is as it was.`);
      });
      if (gui.results && backend) await settleResults(w, link, doc, backend).catch((err) => log(`cannot mark the finished exports in the window: ${err.message}`));
      return result;
    } finally {
      if (backend) await retire(backend);
      // The project itself did not move, so a file it got for that goes away again.
      if (opened && opened.path !== doc.path) fs.rmSync(opened.path, { force: true });
      discard(doc);
    }
  }

  // What the export left in its copy of the project, such as that an item of a render queue is done, is not in the window: the
  // next export would repeat it. `gui.results.settle` tells the window; this is no change of a person. `before` is the project
  // the copy was made of, the window may have another one by now.
  async function settleResults(w, link, before, backend) {
    const items = (doc) => itemsById(doc.file, gui.results);
    const known = items(before);
    if (!known.size) return;
    const doc = await capture(backend, false);
    const after = items(doc);
    discard(doc);
    const now = await capture(w.backend, true);
    const results = replaced(before, now) ? new Map() : newResults(known, after, items(now), gui.results);
    discard(now);
    if (!results.size) return;
    if (isNew(link, now)) {
      w.personTouched = true;
      changedByPerson(link, now);
    }
    // One the window refuses, such as an item a person removed just now, must not keep the others from it.
    for (const id of results.keys()) await callTool(w.backend, "settle", fill(gui.results.settle, { id })).catch((err) => log(`cannot mark the finished export ${id} in the window: ${err.message}`));
    know(link, await inspect(w.backend), true);
    scheduleCopy(w);
  }

  // Commands and tools that open another project; a project the agent saves elsewhere has its path in the call.
  const openers = [...gui.discardCommands, ...(gui.openCommands ?? [gui.calls.open, gui.calls.openAsNew].filter(Boolean).map((c) => commands.stepName(c.arguments) ?? c.name))];
  const mayHaveOpened = (params, file) => openers.includes(params.name) || discards(params, openers) || commands.words(params).some((id) => openers.includes(id)) || (Boolean(file) && someText(params, (v) => path.resolve(workDir, v) === file));

  // Is `state` another project that a person opened while calls of the agent run? They were at work since the
  // session last knew the project, and none of the calls opens one. An export also names a file, but opens nothing.
  function openedDuringCalls(w, link, state) {
    return Boolean(link.known) && replaced(link.known, state) && w.lastInput > link.knownAt - PERSON_STEP_MS && ![...link.calls].some((c) => mayHaveOpened(c.params, state.path));
  }

  // The state after a call of the agent, which still counts as running.
  function noteAfter(w, link, state) {
    if (openedDuringCalls(w, link, state)) {
      w.personTouched = true;
      return changedByPerson(link, state);
    }
    if (link.known && replaced(link.known, state)) link.draft = null;
    know(link, state, true);
  }

  async function callInWindow(w, link, client, request, schema, options) {
    const start = Date.now();
    const running = { params: request.params, sent: false };
    link.calls.add(running);
    try {
      const refused = await refusal(w, link, request.params).catch((err) => {
        if (err.code === ErrorCode.ConnectionClosed) throw err;
        // One that opened right after the check can keep the application from answering.
        if (w.desktop.fileDialogs().length) return dialogText("a file dialog");
        return `The ${name} window does not answer (${err.message}). Nothing was done. Try again later, or ask the person to close the window.`;
      });
      if (refused) return textResult(refused);
      if (onlyExports(request.params)) return await exportCopy(w, link, request, schema, options);
      running.sent = true;
      const result = await withoutFileDialog(w, () => client.request(request, schema, options));
      const cancelled = await cancelledDialog(w.backend, request.params, result, () => openDialog(w), () => w.desktop.closeFileDialogs());
      if (cancelled) return cancelled;
      const after = await inspect(w.backend).catch(() => null);
      if (after) noteAfter(w, link, after);
      if (after?.dirty === false) {
        if (w.personUnsaved && after.path) files.savedForPerson(after.path, start);
        w.personTouched = false;
      }
      scheduleCopy(w);
      return result;
    } catch (err) {
      if (!(err instanceof McpError && err.code === ErrorCode.ConnectionClosed)) throw err;
      // The window ended under the call; lost() holds the gate until the project is open headless.
      await w.recovered;
      return textResult(`The ${name} window ended during this call. Check with an inspect call whether the change is in the project before you repeat it.`);
    } finally {
      link.calls.delete(running);
    }
  }

  // -------------------------------------------------------------------------------------------
  // The copy a crash falls back to

  function scheduleCopy(w) {
    const left = w.last.time + COPY_EVERY_MS - Date.now();
    // An overdue copy is not put off again, or input without a pause would keep it away for good.
    if (w.copyTimer && left <= 0) return;
    clearTimeout(w.copyTimer);
    w.copyTimer = setTimeout(() => {
      w.copyTimer = null;
      copyNow(w).catch((err) => w.dead || log(`cannot copy the project in the window: ${err.message}`));
    }, Math.min(COPY_AFTER_MS, Math.max(500, left)));
  }

  async function copyNow(w) {
    if (win !== w || w.dead || w.closing) return;
    if (w.copying) return scheduleCopy(w);
    w.copying = true;
    const taken = Date.now();
    try {
      if (w.backend.isAhead?.(PERSON_STEP_MS) && w.backend.isListening()) {
        if (w.backend.age() < LOOK_EVERY_MS) return scheduleCopy(w);
        await w.backend.sync();
      }
      const state = await inspect(w.backend);
      // Every tab is closed: the last copy stays until there is something new to copy.
      if (state.none) return;
      warnReadOnly(state.path);
      const { link } = w.sess ?? {};
      const byPerson = link ? (link.active ? openedDuringCalls(w, link, state) : isNew(link, state)) : !isBlank(w.backend, state);
      if (byPerson) w.personTouched = true;
      if (!state.dirty) w.personTouched = false;
      if (state.dirty === w.last.dirty && version(state) === version(w.last)) {
        w.last.time = Date.now();
        return;
      }
      const doc = { ...(await capture(w.backend, true)), byPerson, taken, time: Date.now() };
      const old = win === w && !w.dead ? w.last : doc;
      if (old !== doc) w.last = doc;
      discard(old);
    } finally {
      w.copying = false;
    }
  }

  // Folders of an upload belong to root. The application's own message about a failed save soon gives way to others.
  function warnReadOnly(file) {
    let message = "";
    try {
      if (file) fs.accessSync(path.dirname(file), fs.constants.W_OK);
    } catch {
      message = `Nothing can be saved into ${path.dirname(file)}; save the project elsewhere in ${workDir}.`;
    }
    if (status.state === "open" && status.message !== message) setStatus("open", message);
  }

  function personInput() {
    if (!win?.desktop) return;
    win.lastInput = Date.now();
    files.personInput();
    scheduleCopy(win);
  }

  // -------------------------------------------------------------------------------------------
  // Open, close, move, crash: one loop, so that quick clicks in WorkMux never overlap

  function run() {
    again = true;
    if (!looping) loop();
  }

  // Goes on as long as somebody called run() meanwhile, or a close or a crash during the last step would be lost.
  async function loop() {
    looping = true;
    while (again && !stopped) {
      again = false;
      try {
        while (!stopped && (await step()));
      } catch (err) {
        log("window failed:", err);
        // An open that arrived during the failing step is a new attempt.
        if (!again) wanted = false;
        setStatus("failed", err.message);
      }
    }
    looping = false;
  }

  // False = nothing to do.
  async function step() {
    if (win?.dead) await afterCrash(win);
    else if (wanted && !win) await openWindow(latest());
    else if (!wanted && win) await closeWindow();
    else if (win && win.version !== chosen) await switchVersion();
    else if (win?.moveTo) await moveWindow();
    // Closing the page takes a moment too; an open that arrives meanwhile is seen in the next round.
    else if (!requested && !win && (web || status.state !== "closed")) await closeWeb();
    else return Boolean(win && !win.sess && sessions.size) && attach(latest());
    return true;
  }

  async function closeWeb() {
    setStatus("closed");
    await web?.close();
    web = null;
  }

  async function openWindow(sess) {
    setStatus("opening");
    if (!web) {
      const { startWeb } = await import("./web.mjs");
      web = await startWeb({ port: Number(env.CRAFT_GUI_PORT || gui.port), contract, name, log, window: api, appDir: gui.web && (env.CRAFT_WEB_DIR || "/usr/share/craft-web"), settings: gui.web?.settings });
    }
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    undoSwap();
    reportTabs(await keepTabs());
    if (chosen === "browser") return openBrowser(sess);
    const desktop = new Desktop({ gui, stateDir, workDir, log });
    const w = { version: "cloud", desktop, backend: null, sess, last: null, lastInput: 0, lastViewer: Date.now(), personTouched: false, personUnsaved: false, dead: false, closing: false, captured: false, endedBy: "" };
    let release = null;
    let doc = null;
    let machine = null;
    let started = false;
    try {
      if (sess) {
        release = await quiet(sess.link, () => wanted && !stopped && sessions.has(sess));
        if (!release) return; // closed again, or the session ended: the loop decides anew
        doc = await capture(sess.link.backend, false);
      } else if (orphan) doc = await capture(orphan, false);
      else doc = { path: null, name: "", revision: 0, file: null, untouched: true, saved: false, dirty: false };
      const notes = [];
      if (gui.agent) {
        machine = sess?.link.backend ?? (await host.startBackend());
        const onNote = (text) => (w.sess?.link.notes ?? notes).push(text);
        w.backend = await (await agent).startAgent({ gui, name, desktop, machine, host, workDir, onNote, lastInput: () => w.lastInput });
      } else {
        const args = startWith(doc);
        started = true;
        await desktop.start(args);
        w.backend = await startBridge(desktop);
        Object.assign(w.backend, { inWindow: true, control: (method, params) => desktop.control(method, params) });
      }
      if (!gui.recovery && !gui.agent) {
        await opened(w.backend, { untouched: true });
        notes.push(...(await show(w.backend, doc)));
      }
      await commands.learn(w.backend);
      const shown = await opened(w.backend, doc);
      // The machine ended with its session.
      if (machine && sess && !sessions.has(sess)) throw new Error("the session ended");
      w.last = { ...doc, time: Date.now() };
      desktop.onexit = (reason) => lost(w, reason);
      w.backend.client.onclose = () => lost(w, "the bridge to the window ended");
      win = w;
      if (sess && sessions.has(sess)) {
        await take(sess, w, shown);
        sess.link.notes.push(...notes);
      }
      else w.sess = null;
      if (orphan) {
        w.personTouched = !doc.untouched && !doc.saved;
        await keepHeadlessTabs(orphan, doc);
        await retire(orphan);
        orphan = null;
      }
      if (!w.dead) setStatus("open");
    } catch (err) {
      // The headless engine still has the project: the agent goes on, the person sees why there is no window. An open
      // that arrives from now on is a new attempt.
      const sessionEnded = sess && !sessions.has(sess);
      if (!sessionEnded) wanted = false;
      discard(doc);
      if (w.backend) await retire(w.backend);
      if (machine && !sess) await retire(machine);
      else if (machine && !sessionEnded) use(sess, machine);
      await desktop.stop();
      // The headless engine has the document that the application may have autosaved already.
      if (started && win !== w) dropTabs();
      // The end of the session is no failure of the window: the loop opens it with another one, or empty.
      if (sessionEnded) return;
      log("cannot open the window:", err);
      setStatus("failed", err.message);
    } finally {
      release?.();
    }
  }

  // The version in the browser: the headless engine of the session stays, the page only comes in front of it.
  async function openBrowser(sess) {
    let release = null;
    let machine = null;
    try {
      if (sess) {
        release = await quiet(sess.link, () => wanted && !stopped && sessions.has(sess), { exports: false });
        if (!release) return; // closed again, or the session ended: the loop decides anew
      }
      machine = sess?.link.backend ?? orphan ?? (await host.startBackend());
      await commands.learn(machine);
      const { startBrowser } = await import("./browser.mjs");
      const w = { version: "browser", browser: null, backend: null, sess, lastInput: 0, lastViewer: Date.now() };
      w.browser = await startBrowser({
        gui, name, cli, cliEnv, workDir, stateDir, host, documents, commands, files, written, machine,
        draft: sess?.link.draft ?? null,
        personUnsaved: Boolean(sess?.link.personUnsaved),
        session: () => w.sess?.link,
        onInput: () => (w.lastInput = Date.now()),
        ui: { startBridge: (control) => startBridge({ ...control, env: { ...cliEnv, ...control.env } }), openDialog: appDialog, discards, dialogText, discardText, typingText, cancelledDialog, retire },
      });
      w.backend = w.browser.backend;
      orphan = null;
      win = w;
      if (sess) use(sess, w.backend);
      setStatus("open");
    } catch (err) {
      if (sess && !sessions.has(sess)) return; // the loop opens it with another session, or empty
      wanted = false;
      if (machine && !sess && machine !== orphan) await retire(machine);
      log("cannot open the window:", err);
      setStatus("failed", err.message);
    } finally {
      release?.();
    }
  }

  // Ends the version in the browser. Its engine goes on under the session; without one it is returned.
  async function leaveBrowser(w) {
    const { machine, notes, draft, unsaved, personUnsaved } = await w.browser.release();
    win = null;
    const { sess } = w;
    if (!machine) {
      // It could not be started again: the session ends as with an engine that ends by itself.
      sess?.link.client.onclose?.();
      return null;
    }
    if (!sess || !sessions.has(sess)) return { machine, unsaved: unsaved && !(draft && personUnsaved) };
    use(sess, machine);
    sess.link.notes.push(...notes);
    Object.assign(sess.link, { personUnsaved, draft });
    return null;
  }

  // Work without a session and without a file stays in /work.
  async function endOrphan({ machine, unsaved }) {
    if (unsaved || hasTabs) {
      const doc = await capture(machine, false);
      if (unsaved) log(`the window had unsaved work and no session, kept as ${keepInWork(doc)}`);
      await keepHeadlessTabs(machine, doc);
      discard(doc);
    }
    await retire(machine);
  }

  // The headless engine ends because the window takes `doc` over; its other tabs would be lost with it.
  async function keepHeadlessTabs(backend, doc, link) {
    try {
      const kept = await keepOtherTabs(backend, doc);
      if (!kept.length) return;
      log(`the engine had more unsaved projects, kept as ${kept.join(", ")}`);
      link?.notes.push(`The window carries the project in front only. The unsaved ones in your other tabs were saved as ${kept.join(", ")}.`);
    } catch (err) {
      log(`cannot keep the unsaved projects in other tabs: ${err.message}`);
    }
  }

  // Waits for the exports too when the engine under the window ends with it.
  const quietWindow = (w, go, options) => quiet(w.sess?.link ?? { active: 0, gate: null, backend: w.backend }, go, options);

  async function closeBrowser(w) {
    setStatus("closing");
    const release = await quietWindow(w, () => !wanted && !stopped, { exports: !w.sess });
    if (!release) return wanted && setStatus("open");
    try {
      const left = await leaveBrowser(w);
      if (left) await endOrphan(left);
    } finally {
      release();
    }
  }

  // The person chose the other version: this one ends, and the other one opens with the same project.
  async function switchVersion() {
    const w = win;
    const { sess } = w;
    const release = await quietWindow(w, () => !w.dead && wanted && !stopped && w.sess === sess && w.version !== chosen);
    if (!release) return;
    try {
      setStatus("opening", "Switching to the other version.");
      if (w.browser) orphan = (await leaveBrowser(w))?.machine ?? null;
      else {
        w.closing = true;
        const doc = await captureLast(w);
        await leaveWith(w, doc, { keep: true });
      }
    } catch (err) {
      if (w.browser) throw err;
      return lost(w, `the window does not answer: ${err.message}`);
    } finally {
      release();
    }
    if (!win) await openWindow(sess && sessions.has(sess) ? sess : orphan ? null : latest());
  }

  // Waits until the application shows `doc`: its control port answers before the start or a long project is done.
  async function opened(backend, doc) {
    const end = Date.now() + QUERY_TIMEOUT_MS;
    for (;;) {
      let problem = "the project did not appear";
      try {
        const shown = await inspect(backend);
        if (doc.untouched || gui.sameDocument.every((key) => JSON.stringify(shown[key]) === JSON.stringify(doc[key]))) return shown;
      } catch (err) {
        if (err.code === ErrorCode.ConnectionClosed) throw err;
        problem = err.message;
      }
      if (Date.now() > end) throw new Error(`${name} did not open the project in the window: ${problem}`);
      await delay(100);
    }
  }

  // The session works in the window from now on.
  async function take(sess, w, shown) {
    const headless = sess.link.backend;
    w.sess = sess;
    use(sess, w.backend);
    know(sess.link, shown);
    w.personTouched ||= sess.link.personUnsaved;
    await keepHeadlessTabs(headless, w.last, sess.link);
    if (w.backend.machine !== headless) await retire(headless);
  }

  async function closeWindow() {
    const w = win;
    if (w.browser) return closeBrowser(w);
    setStatus("closing");
    const release = w.sess ? await quiet(w.sess.link, () => !w.dead && !wanted && !stopped && w.sess).catch(() => null) : () => {};
    if (!release) {
      if (w.dead) return;
      if (wanted) setStatus("open");
      // The session may also have ended while waiting: the next round closes without it.
      else if (w.sess) lost(w, "the window does not answer");
      return;
    }
    w.closing = true;
    try {
      let doc = null;
      for (let tries = 3; !doc; tries--) {
        try {
          doc = await captureLast(w);
        } catch (err) {
          log(`cannot take the project from the window: ${err.message}`);
          if (w.dead || tries === 1) return lost(w, "the window does not answer");
          await delay(1_000);
        }
      }
      await leaveWith(w, doc);
    } finally {
      release();
    }
  }

  // Ends the window with `doc`, just captured from it, as the state everything goes on from. With `keep` the project of a
  // window without a session goes on as `orphan`.
  async function leaveWith(w, doc, { keep = false } = {}) {
    const { sess } = w;
    if (sess && isNew(sess.link, doc)) {
      w.personTouched = true;
      changedByPerson(sess.link, doc);
    }
    if (w.dead) {
      // It ended right after the capture: afterCrash() goes on from this copy, there is no newer one.
      discard(w.last);
      w.last = { ...doc, time: Date.now() };
      return;
    }
    w.captured = true;
    try {
      if (keep && !w.sess) orphan = (await headlessWith(doc)).backend;
      else await handOver(w, doc);
    } catch (err) {
      w.captured = false;
      if (w.endedBy) lost(w, w.endedBy);
      throw err;
    }
    await end(w, doc);
    discard(doc);
  }

  // Gives the document of the window to its session, or to /work when there is none.
  async function handOver(w, doc) {
    const { sess } = w;
    const personUnsaved = w.personTouched && !doc.saved && !doc.untouched;
    await files.personLeft();
    if (gui.agent) return handOverMachine(w);
    if (sess) {
      try {
        const { backend, notes } = await headlessWith(doc);
        if (sessions.has(sess)) {
          use(sess, backend);
          sess.link.notes.push(...notes);
          sess.link.personUnsaved = personUnsaved;
          return;
        }
        await retire(backend);
      } catch (err) {
        log(`cannot start the headless engine: ${err.message}`);
        w.sess = null;
        sess.link.client.onclose?.();
      }
    }
    if (isKept(doc)) return;
    const start = Date.now();
    const file = await keepShown(doc);
    if (!file) return;
    if (personUnsaved) files.savedForPerson(file, start);
    log(`the window had unsaved work and no session, kept as ${file}`);
    if (gui.autosave) for (const list of [forPerson, forAgent]) list.push(keptNote([file]));
  }

  // The machine next to the window goes on under the session.
  async function handOverMachine(w) {
    const { sess } = w;
    const machine = w.backend.release();
    if (!machine) {
      // It ended with the window: the session ends as with an engine that ends by itself.
      w.sess = null;
      return sess?.link.client.onclose?.();
    }
    if (sess && sessions.has(sess)) return use(sess, machine);
    const state = await inspect(machine);
    if (!isBlank(machine, state)) {
      const file = keptFile(state);
      await (await agent).save(machine, file);
      log(`the window had work and no session, kept as ${file}`);
    }
    await retire(machine);
  }

  // `doc` is the document of the window that already has its place, unless not `placed`.
  async function end(w, doc, placed = true) {
    clearTimeout(w.copyTimer);
    win = null;
    const start = Date.now();
    const crashed = w.dead || Boolean(w.endedBy);
    const others = crashed ? [] : await keepOtherTabs(w.backend, doc).catch((err) => log(`cannot keep the unsaved projects of the window: ${err.message}`) ?? []);
    await retire(w.backend);
    await w.desktop.stop();
    reportTabs(await keepTabs(placed ? doc : null));
    keepOthers(w, doc, others, crashed, start);
    discard(w.last);
  }

  const keptNote = (kept) => ({ text: `Unsaved projects of the window were saved as ${kept.join(", ")}.` });

  // Tells the person and the agent what keepTabs() did.
  function reportTabs({ kept, failed, dir, error }) {
    const notes = kept.length ? [keptNote(kept)] : [];
    if (failed) {
      const [reason] = error.split(",");
      notes.push({ failed: true, text: `Unsaved projects of the window (${failed}) could not be saved into ${workDir}: ${reason}. They stay in ${dir} in the container, where no tool reaches them. Free space in ${workDir} or make it writable, then open the window again: that saves them.` });
    }
    for (const file of kept) files.savedForPerson(file, 0);
    for (const { text } of notes) log(text);
    // An earlier failure was tried again just now.
    for (const list of [forPerson, forAgent]) list.splice(0, list.length, ...list.filter((note) => !note.failed), ...notes);
    if (notes.length) web?.statusChanged();
  }

  // Unsaved projects the window had open besides `doc` become files in /work; `others` are there already, written since `start`.
  function keepOthers(w, doc, others, crashed, start) {
    try {
      const kept = [...others, ...(crashed ? keepCrashCopies(doc) : [])];
      if (!kept.length) return;
      for (const file of kept) files.savedForPerson(file, start);
      log(`the window had more unsaved projects, kept as ${kept.join(", ")}`);
      w.sess?.link.notes.push(`The window also had unsaved projects in other tabs, or newer than the copy after a crash; they were saved as ${kept.join(", ")}.`);
    } catch (err) {
      log(`cannot keep the unsaved projects of the window: ${err.message}`);
    }
  }

  // The application, the X server or the bridge ended by itself.
  function lost(w, reason) {
    if (w.dead || stopped) return;
    // Nothing is lost any more and the window is ending anyway, see leaveWith.
    if (w.captured) {
      w.endedBy = reason;
      return;
    }
    w.dead = true;
    // Before the project is back headless: an open that arrives meanwhile starts the application again.
    wanted = false;
    w.backend.abort?.();
    // From now on calls wait for the headless engine.
    w.release = w.sess ? closeGate(w.sess.link) : () => {};
    w.recovered = new Promise((resolve) => (w.isRecovered = resolve));
    log(`window lost: ${reason}`);
    if (requested) setStatus("crashed", `${name} ended (${reason}). The agent continues with a copy taken ${copyAge(w)} s before.`);
    run();
  }

  const copyAge = (w) => Math.round((Date.now() - w.last.time) / 1000);

  async function afterCrash(w) {
    let placed = false;
    try {
      const { link } = w.sess ?? {};
      // Older than what the session knows, the copy only lacks something; the note says so.
      if (link && w.last.byPerson && isNew(link, w.last) && w.last.taken >= link.knownAt) changedByPerson(link, w.last);
      w.sess?.link.notes.push(`The window ended unexpectedly; the project continues headless from a copy taken ${copyAge(w)} s earlier, changes after it may be missing. Inspect the project before you go on.`);
      await handOver(w, w.last);
      placed = true;
    } finally {
      await end(w, w.last, placed);
      w.release();
      w.isRecovered();
    }
  }

  // The window has no session (nobody had started one, or it ended). One that has done nothing yet takes over what is
  // in the window; one with a project of its own gets the window only when no person needs it. False = nothing to do.
  async function attach(sess) {
    const w = win;
    let release = null;
    try {
      release = await quiet(sess.link, () => !w.dead && wanted && sessions.has(sess));
      if (!release) return true;
      if (!isBlank(sess.link.backend, await inspect(sess.link.backend))) {
        if (await holdsPerson(w)) return false;
        w.moveTo = sess;
        return true;
      }
      const shown = w.browser ? w.browser.state() : await inspect(w.backend);
      if (w.browser ? !shown.untouched : !isBlank(w.backend, shown)) sess.link.notes.push(`A person has the ${name} window open and this session works in it: the project there is open, inspect it first.`);
      await take(sess, w, shown);
      return true;
    } catch (err) {
      // The session or the window ended meanwhile: the loop decides anew. Otherwise the window stays as it is, and the
      // next call of the session tries again (scheduleMove).
      if (w.dead || !sessions.has(sess)) return true;
      log(`cannot give the window to a session: ${err.message}`);
      return false;
    } finally {
      release?.();
    }
  }

  // A person is at work in the window, or left unsaved work in it.
  const holdsPerson = async (w) => Date.now() - w.lastInput < PERSON_ACTIVE_MS || (w.browser ? w.browser.hasPersonWork() : w.personTouched && Boolean((await inspect(w.backend)).dirty));

  // The window shows the session that worked last, but never leaves a session in the middle of its work or a person
  // who works in it.
  function scheduleMove() {
    const w = win;
    w.moveTimer ??= setTimeout(async () => {
      w.moveTimer = null;
      const sess = latest();
      if (win !== w || w.dead || !wanted || looping || !sess || sess === w.sess) return;
      if (w.sess && (w.sess.link.active || Date.now() - w.sess.link.lastCall < SWITCH_IDLE_MS)) return scheduleMove();
      if (await holdsPerson(w).catch(() => true)) return;
      w.moveTo = sess;
      run();
    }, 3_000);
  }

  async function moveWindow() {
    const target = win.moveTo;
    win.moveTo = null;
    const w = win;
    let release = () => {};
    if (w.browser) return moveBrowser(w, target);
    try {
      if (w.sess) release = await quiet(w.sess.link, () => !w.dead && wanted);
    } catch (err) {
      return log(`cannot move the window to another session: ${err.message}`);
    }
    if (!release) return;
    setStatus("opening", "Switching to the project the agent works on now.");
    try {
      w.closing = true;
      await leaveWith(w, await captureLast(w));
    } catch (err) {
      return lost(w, `the window does not answer: ${err.message}`);
    } finally {
      release();
    }
    // A close or a crash that came meanwhile is the loop's to handle.
    if (wanted && !win) await openWindow(sessions.has(target) ? target : latest());
  }

  async function moveBrowser(w, target) {
    const release = await quietWindow(w, () => wanted && !stopped, { exports: !w.sess });
    if (!release) return;
    setStatus("opening", "Switching to the project the agent works on now.");
    try {
      const left = await leaveBrowser(w);
      if (left) await endOrphan(left);
    } finally {
      release();
    }
    if (wanted) await openWindow(sessions.has(target) ? target : latest());
  }

  // -------------------------------------------------------------------------------------------

  // Answers one of the contract's calls; the switch itself goes on in the background.
  async function answerCall(req, res, pathname) {
    const answer = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!contract.allows(req)) return answer(401, { error: "unauthorized" });
    const method = pathname === STATE_PATH ? "GET" : "POST";
    if (req.method !== method) return answer(405, { error: `use ${method}` });
    if (pathname === OPEN_PATH) api.open();
    else if (pathname === CLOSE_PATH) api.close();
    const listed = await files.list();
    answer(200, contract.answer({ ...api.status(), requested, wanted }, listed));
  }

  // A window nobody looks at for as long as an idle session lives closes by itself, in case no close arrives.
  const watch = setInterval(() => {
    if (!win) return;
    // WorkMux may not be asking for the state; the scan also drops the calls it no longer needs.
    files.scan();
    if (web?.viewers()) win.lastViewer = Date.now();
    else if (Date.now() - win.lastViewer > idleMs) {
      api.close();
    }
  }, Math.min(30_000, idleMs));
  watch.unref();

  const api = {
    adopt,
    status: () => ({ ...status, message: [status.message, ...forPerson.map((note) => note.text)].filter(Boolean).join(" "), version: win?.version ?? chosen, versions: gui.web ? ["browser", "cloud"] : ["cloud"] }),
    /** Path of the VNC socket while there is something to show. */
    vncSocket: () => (win?.desktop && !win.closing && !win.dead ? win.desktop.vncSocket : null),
    record: () => (win?.desktop && !win.dead ? win.desktop.record() : null),
    /** The version in the browser while it is open. */
    browser: () => win?.browser ?? null,
    personInput,
    /** The application cannot be used in a smaller desktop. */
    minSize: gui.minSize,
    /** Keeps the window's session from looking idle to the host. */
    touch() {
      if (win?.sess) win.sess.lastSeen = Date.now();
    },
    open() {
      if (!requested) forPerson.length = 0;
      requested = true;
      return api.start();
    },
    /** Starts the application again after a crash; the person at the page may ask for it. */
    start() {
      wanted = requested;
      run();
      return status;
    },
    /** The other version of the window, or the same one again after a failure. */
    choose(version) {
      if (!gui.web || !["browser", "cloud"].includes(version)) return;
      chosen = version;
      web?.statusChanged();
      api.start();
    },
    close() {
      requested = wanted = false;
      run();
      return status;
    },
    /** Answers the contract's calls on mcp.port; false = another path. */
    handleHttp(req, res, pathname) {
      if (![STATE_PATH, OPEN_PATH, CLOSE_PATH].includes(pathname)) return false;
      req.resume();
      answerCall(req, res, pathname).catch((err) => {
        log("window call failed:", err);
        res.destroy();
      });
      return true;
    },
    /** SIGTERM: the container goes away, nothing is moved back. */
    async shutdown() {
      stopped = true;
      clearInterval(watch);
      const w = win;
      await files.personLeft();
      win = null;
      if (w) {
        clearTimeout(w.copyTimer);
        clearTimeout(w.moveTimer);
        await (w.browser ? w.browser.kill() : Promise.all([retire(w.backend), w.desktop.stop()]));
      }
      await web?.close();
    },
  };
  // A file that a killed container left swapped goes back before any session opens it.
  undoSwap();
  return api;
}
