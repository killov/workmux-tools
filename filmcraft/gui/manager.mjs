// GENERATED from craft-common/gui/manager.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The window of a plugin: opens and closes the desktop application while MCP sessions keep running.
//
// Without a window every session has its own headless CLI, as always. While the window is open, one session talks to
// the desktop application instead (the CLI in bridge mode), so the person and the agent work on the same document. The
// session's `Mcp-Session-Id` stays; only the backend under it is swapped, between calls, and the document moves along.
//
// The host (the plugin's server.mjs) gives `startBackend()` for a headless engine, `resolveInWork()` and `log()`, and
// calls adopt() for every new session, handleHttp() for the contract's calls and touch() before it looks for idle sessions.
// What differs per application comes from the `gui` key of craft.json (or from gui.json), see craft-common/README.md.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import { CLOSE_PATH, HUMAN_CHANGED, OPEN_PATH, STATE_PATH, loadContract } from "./contract.mjs";
import { Desktop } from "./desktop.mjs";
import { QUERY_TIMEOUT_MS, at, createDocuments, resultJson } from "./documents.mjs";
import { createFiles } from "./files.mjs";

const COPY_AFTER_MS = 2_000; // copy of the document once the person or the agent pauses …
const COPY_EVERY_MS = 10_000; // … and at least this often while they do not
const SWITCH_IDLE_MS = 10_000; // the window's session must be quiet this long before the window moves to another one
const PERSON_ACTIVE_MS = 5 * 60_000; // after the last input the window stays with its session this long

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const textResult = (text) => ({ content: [{ type: "text", text }], isError: true });

export function createWindow({ gui, name, cli, workDir, idleMs, env, host }) {
  const { log } = host;
  const contract = loadContract(env);
  const stateDir = env.CRAFT_GUI_DIR || path.join(os.homedir(), ".craft-window");
  const { ask, inspect, capture, discard, startWith, undoSwap, headlessWith, keepInWork } = createDocuments({ gui, stateDir, workDir, host });
  const files = createFiles({ workDir, log });
  const sessions = new Set(); // sessions adopted from the host, each with `link` = { backend, active, gate, … }
  let requested = false; // WorkMux has the window open
  let wanted = false; // should the application run? Not after a crash, until somebody starts it again
  let win = null; // the open window: { desktop, backend, sess, last, … }
  let web = null;
  let looping = false;
  let again = false; // something changed since the loop last looked
  let stopped = false;
  let status = { state: "closed", message: "" };

  function setStatus(state, message = "") {
    status = { state, message };
    log(`window ${state}${message ? `: ${message}` : ""}`);
    web?.statusChanged();
  }

  async function startBridge(desktop) {
    const transport = new StdioClientTransport({
      command: cli,
      args: ["mcp", ...gui.bridge.args.map((a) => a.replace("{port}", desktop.port))],
      cwd: workDir,
      env: { ...desktop.env, [gui.bridge.tokenEnv]: desktop.token },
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
  // waiting, the agent may need them (jobs.list). Null when `go()` stops holding meanwhile.
  async function quiet(link, go) {
    let told = false;
    const done = (release) => {
      if (told) setStatus(status.state);
      return release;
    };
    for (;;) {
      if (!go()) return done(null);
      if (!link.active) {
        const release = closeGate(link);
        const jobs = await ask(link.backend, "jobs").catch((err) => {
          done(release)();
          throw err;
        });
        if (!jobs.some((job) => !at(job, gui.jobFinished))) return done(release);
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
    link.seen = undefined;
    // A headless engine that ends by itself ends its session; the window's bridge is replaced instead (see lost).
    if (backend !== win?.backend) backend.client.onclose = () => link.client.onclose?.();
  }

  const retire = (backend) => {
    backend.client.onclose = undefined;
    return backend.client.close().catch(() => {});
  };

  // What an inspect call says about the version of the document; saving under another name keeps the revision.
  const version = (state) => `${state.revision} ${state.path}`;

  /** Replaces `sess.backend` by one whose engine the window can swap; everything else in the host stays the same. */
  function adopt(sess) {
    const link = { active: 0, gate: null, lastCall: Date.now(), notes: [], humanChanged: false, personUnsaved: false, seen: undefined, client: null };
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
    const result = win && link.backend === win.backend ? await callInWindow(win, link, client, request, schema, options) : await client.request(request, schema, options);
    if (link.personUnsaved && link.backend !== win?.backend) {
      const state = await inspect(link.backend).catch(() => null);
      if (state?.dirty === false) {
        link.personUnsaved = false;
        if (state.path) files.savedForPerson(state.path, start);
      }
    }
    noteOutputs(result);
    if (win && win.sess !== sess) scheduleMove();
    const answer = { ...result };
    const notes = link.notes.splice(0);
    if (notes.length) answer.content = [...(result.content ?? []), { type: "text", text: `Note: ${notes.join(" ")}` }];
    if (link.humanChanged) answer._meta = { ...result._meta, [HUMAN_CHANGED]: { summary: `A person changed the project in the ${name} window since your last call; inspect it again before you rely on earlier ids or values.` } };
    link.humanChanged = false;
    return answer;
  }

  // Remembers the files that a job started by the agent writes after the call: {"job": 1, "path": …}, also in a batch.
  function noteOutputs(result) {
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (gui.jobStarted in node && typeof node.path === "string") files.agentOutput(node.path);
      Object.values(node).forEach(walk);
    };
    walk(resultJson(result));
  }

  // What keeps the agent out of the window right now; null = nothing.
  async function openDialog(w) {
    if (w.desktop.fileDialogs().length) return "a file dialog";
    const ui = await ask(w.backend, "ui");
    const found = gui.dialogs.find((keys) => at(ui, keys) != null);
    return found ? (at(ui, `${found}.command`) ?? found.split(".").at(-1)) : null;
  }

  // Commands that replace the open project without asking, wherever they are in the arguments (also in a batch).
  const discards = (args) =>
    args && typeof args === "object" && Object.values(args).some((v) => (typeof v === "string" ? gui.discardCommands.includes(v) : discards(v)));

  // Why this call must not reach the window now; null = it may.
  async function refusal(w, link, args) {
    const dialog = await openDialog(w);
    if (dialog) return `A person has a dialog open in the ${name} window (${dialog}). Nothing was done. Ask them to finish or cancel it, then repeat the call.`;
    const state = await inspect(w.backend);
    // With parallel calls a new version can be the agent's own.
    if (link.active === 1 && link.seen !== undefined && version(state) !== link.seen) {
      w.personTouched = true;
      link.humanChanged = true;
      link.seen = version(state);
    }
    // Saved work of a person is no longer theirs to lose; what comes next may be the agent's.
    if (!state.dirty) w.personTouched = false;
    w.personUnsaved = w.personTouched;
    if (w.personUnsaved && discards(args)) return `The project in the ${name} window has unsaved work of a person, and this command would discard it. Nothing was done. Save the project first, then repeat the call.`;
    return null;
  }

  async function callInWindow(w, link, client, request, schema, options) {
    const start = Date.now();
    try {
      const refused = await refusal(w, link, request.params?.arguments).catch((err) => {
        if (err.code === ErrorCode.ConnectionClosed) throw err;
        return `The ${name} window does not answer (${err.message}). Nothing was done. Try again later, or ask the person to close the window.`;
      });
      if (refused) return textResult(refused);
      const result = await client.request(request, schema, options);
      // Commands that would discard unsaved work ask in the window instead of failing: {"dialog": ...}, also in a batch.
      if (result.content?.some((c) => c.text?.includes(`"${gui.dialogResult}"`)) && (await openDialog(w))) {
        w.desktop.closeFileDialogs();
        await ask(w.backend, "dismiss");
        return textResult(`${name} opened a dialog in the window instead of running the command; it was cancelled. Pass every parameter the command needs, and save the project first when the command closes it. Answer of the command: ${result.content.map((c) => c.text ?? "").join(" ").slice(0, 2_000)}`);
      }
      const after = await inspect(w.backend).catch(() => null);
      if (after) link.seen = version(after);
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
    try {
      const state = await inspect(w.backend);
      warnReadOnly(state.path);
      const { link } = w.sess ?? {};
      if (link ? !link.active && link.seen !== undefined && version(state) !== link.seen : state.revision > gui.untouchedRevision) w.personTouched = true;
      if (!state.dirty) w.personTouched = false;
      if (state.dirty === w.last.dirty && version(state) === version(w.last)) {
        w.last.time = Date.now();
        return;
      }
      const doc = { ...(await capture(w.backend, true)), time: Date.now() };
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
    if (!win) return;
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
      web = await startWeb({ port: Number(env.CRAFT_GUI_PORT || gui.port), contract, name, log, window: api });
    }
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    undoSwap();
    const desktop = new Desktop({ gui, stateDir, workDir, log });
    const w = { desktop, backend: null, sess, last: null, lastInput: 0, lastViewer: Date.now(), personTouched: false, personUnsaved: false, dead: false, closing: false, captured: false, endedBy: "" };
    let release = null;
    let doc = null;
    try {
      if (sess) {
        release = await quiet(sess.link, () => wanted && !stopped && sessions.has(sess));
        if (!release) return; // closed again, or the session ended: the loop decides anew
        doc = await capture(sess.link.backend, false);
      } else doc = { path: null, name: "", revision: 0, file: null, untouched: true, saved: false, dirty: false };
      await desktop.start(startWith(doc));
      w.backend = await startBridge(desktop);
      const shown = await opened(w.backend, doc);
      w.last = { ...doc, time: Date.now() };
      desktop.onexit = (reason) => lost(w, reason);
      w.backend.client.onclose = () => lost(w, "the bridge to the window ended");
      win = w;
      if (sess && sessions.has(sess)) await take(sess, w, shown);
      else w.sess = null;
      if (!w.dead) setStatus("open");
    } catch (err) {
      // The headless engine still has the project: the agent goes on, the person sees why there is no window. An open
      // that arrives from now on is a new attempt.
      const sessionEnded = sess && !sessions.has(sess);
      if (!sessionEnded) wanted = false;
      discard(doc);
      if (w.backend) await retire(w.backend);
      await desktop.stop();
      // The end of the session is no failure of the window: the loop opens it with another one, or empty.
      if (sessionEnded) return;
      log("cannot open the window:", err);
      setStatus("failed", err.message);
    } finally {
      release?.();
    }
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
    sess.link.seen = version(shown);
    w.personTouched ||= sess.link.personUnsaved;
    await retire(headless);
  }

  async function closeWindow() {
    const w = win;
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
          doc = await capture(w.backend, true);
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

  // Ends the window with `doc`, just captured from it, as the state everything goes on from.
  async function leaveWith(w, doc) {
    const { sess } = w;
    if (sess && version(doc) !== sess.link.seen) sess.link.humanChanged = w.personTouched = true;
    if (w.dead) {
      // It ended right after the capture: afterCrash() goes on from this copy, there is no newer one.
      discard(w.last);
      w.last = { ...doc, time: Date.now() };
      return;
    }
    w.captured = true;
    try {
      await handOver(w, doc);
    } catch (err) {
      w.captured = false;
      if (w.endedBy) lost(w, w.endedBy);
      throw err;
    }
    discard(doc);
    await end(w);
  }

  // Gives the document of the window to its session, or to /work when there is none.
  async function handOver(w, doc) {
    const { sess } = w;
    const personUnsaved = w.personTouched && !doc.saved && !doc.untouched;
    await files.personLeft();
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
    if (doc.untouched || doc.saved) return;
    const start = Date.now();
    const file = keepInWork(doc);
    if (personUnsaved) files.savedForPerson(file, start);
    log(`the window had unsaved work and no session, kept as ${file}`);
  }

  async function end(w) {
    clearTimeout(w.copyTimer);
    win = null;
    await retire(w.backend);
    await w.desktop.stop();
    discard(w.last);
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
    // From now on calls wait for the headless engine.
    w.release = w.sess ? closeGate(w.sess.link) : () => {};
    w.recovered = new Promise((resolve) => (w.isRecovered = resolve));
    log(`window lost: ${reason}`);
    if (requested) setStatus("crashed", `${name} ended (${reason}). The agent continues with a copy taken ${copyAge(w)} s before.`);
    run();
  }

  const copyAge = (w) => Math.round((Date.now() - w.last.time) / 1000);

  async function afterCrash(w) {
    try {
      w.sess?.link.notes.push(`The window ended unexpectedly; the project continues headless from a copy taken ${copyAge(w)} s earlier, changes after it may be missing. Inspect the project before you go on.`);
      await handOver(w, w.last);
    } finally {
      await end(w);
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
      if ((await inspect(sess.link.backend)).revision > gui.untouchedRevision) {
        if (await holdsPerson(w)) return false;
        w.moveTo = sess;
        return true;
      }
      const shown = await inspect(w.backend);
      if (shown.revision > gui.untouchedRevision) sess.link.notes.push(`A person has the ${name} window open and this session works in it: the project there is open, inspect it first.`);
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
  const holdsPerson = async (w) => Date.now() - w.lastInput < PERSON_ACTIVE_MS || (w.personTouched && Boolean((await inspect(w.backend)).dirty));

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
    try {
      if (w.sess) release = await quiet(w.sess.link, () => !w.dead && wanted);
    } catch (err) {
      return log(`cannot move the window to another session: ${err.message}`);
    }
    if (!release) return;
    setStatus("opening", "Switching to the project the agent works on now.");
    try {
      w.closing = true;
      await leaveWith(w, await capture(w.backend, true));
    } catch (err) {
      return lost(w, `the window does not answer: ${err.message}`);
    } finally {
      release();
    }
    // A close or a crash that came meanwhile is the loop's to handle.
    if (wanted && !win) await openWindow(sessions.has(target) ? target : latest());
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
    answer(200, contract.answer({ ...status, requested, wanted }, listed));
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
    status: () => status,
    /** Path of the VNC socket while there is something to show. */
    vncSocket: () => (win && !win.closing && !win.dead ? win.desktop.vncSocket : null),
    record: () => (win && !win.dead ? win.desktop.record() : null),
    personInput,
    /** Keeps the window's session from looking idle to the host. */
    touch() {
      if (win?.sess) win.sess.lastSeen = Date.now();
    },
    open() {
      requested = true;
      return api.start();
    },
    /** Starts the application again after a crash; the person at the page may ask for it. */
    start() {
      wanted = requested;
      run();
      return status;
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
        await Promise.all([retire(w.backend), w.desktop.stop()]);
      }
      await web?.close();
    },
  };
  // A file that a killed container left swapped goes back before any session opens it.
  undoSwap();
  return api;
}
