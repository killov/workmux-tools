// GENERATED from craft-common/gui/web/browser.js by craft-common/sync.mjs — do not edit, run the sync instead.
// The version of the window that runs in the browser: the application in a frame, and the connection that lets the agent
// work in it and keeps the project on the machine. The other side is browser.mjs, the messages are described in
// craft-common/README.md.

import { $, wsUrl, RETRY_MS } from "./common.js";

const START_MS = 90_000; // download and start of the application
const RESTART_MS = 2_000;
const LOAD_MS = 60_000; // one step of opening a project; a large file is indexed over the network
const REQUEST_MS = 28_000; // the application gives up a request after 30 s, but still runs it later
const ALIVE_EVERY_MS = 2_000;
const CHECK_MS = 250;
const REST_MS = 500; // changes are sent once the person rests this long …
const BUSY_MS = 2_000; // … and at least this often while they do not
const IDLE_CHECK_MS = 5_000; // the application also changes the project by itself, e.g. when an import ends
const PERSON_MS = 10_000; // a change that begins this long after the last input is still the person's
const RESEND_MS = 5_000;
const UPLOAD_PART = 1024 * 1024;
const NARROW = 1000; // the application does not fit into less; a narrower page shows it scaled down
const MAX_ZOOM = 4;
const WHOLE_LIMIT = 192 * 1024 * 1024; // larger files of these kinds are slow, or cannot be opened in the browser
const WHOLE_RE = /\.(mkv|webm|wav|aiff?|flac|ogg|mp3|png|jpe?g|tiff?|exr|dpx|gif)$/i;
const SNAPSHOT = "workmux-state";
const UNNAMED = "Untitled"; // a project without a file, in an application that names projects after their file

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (promise, ms, what) => Promise.race([promise, delay(ms).then(() => Promise.reject(Object.assign(new Error(`${what} took too long`), { late: true })))]);
// The step `*` is the item of a list that is `active`.
const at = (object, keys) => keys.split(".").reduce((o, k) => (k === "*" ? o?.find?.((item) => item.active) : o?.[k]), object);
const baseName = (path) => path.split("/").at(-1);
const quoted = JSON.stringify;

function fill(template, values) {
  if (typeof template === "string") {
    const key = template.match(/^\{(\w+)\}$/)?.[1];
    return key in values ? values[key] : template;
  }
  if (Array.isArray(template)) return template.map((t) => fill(t, values));
  if (template && typeof template === "object") return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, fill(v, values)]));
  return template;
}

// The name of the file at `path` without its extension.
const stem = (path) => baseName(path).replace(/(.)\.[^.]*$/, "$1");

// Has `values` something for every "{key}" of the command?
const hasValues = (command, values) => Object.values(fill(command.params ?? {}, values)).every((v) => v != null && !/^\{\w+\}$/.test(v));

// Tells contents apart (cyrb53); crypto.subtle is missing on a page without https.
function digest(text) {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${(b >>> 0).toString(16)}-${(a >>> 0).toString(16)}`;
}

function graphicsMissing() {
  if (navigator.gpu) return false;
  return !document.createElement("canvas").getContext("webgl2");
}

export function start({ status, changed }) {
  let stopped = false;
  let frame = null;
  let app = null; // the application's object in the frame, once it runs
  let web = null; // what the server says about the application
  let ws = null;
  let role = { driver: false, taken: false, readOnly: true };
  let project = null;
  let problem = "";
  let notice = "";
  let exportText = "";
  let chain = Promise.resolve(); // steps in the application, one after another
  let lease = null; // of the state the server gave this page; null while the page counts for nothing
  let lastLease = null;
  let opened = null; // state of the project right after its load
  let newest = null; // the last `load` that arrived
  let aliases = new Map(); // path on the machine -> { id, alias } of a file the application knows under another name
  let taken = new Set(); // names the documents in the application's tabs have, see saveAs()
  let content = null; // the project when it was last read for its revision: { rest, doc, revision }
  let unnamed = null; // path in the page of a project that has no file on the machine
  const ours = []; // names of files the application hands over because this page told it to save, not the person
  let acked = null; // version of the state the server has
  let known = null; // version of the state up to which it is known who changed it
  let lastSeen = 0; // when the project was at `known`; an outage can make that long ago
  let person = false; // a person changed something since `acked`
  let sent = { seq: 0, version: null, time: 0 };
  let ackedBySeq = new Map();
  let lastInput = 0;
  let inputTold = 0;
  let lastCheck = 0;
  let holding = false;
  let loading = false;
  let uploads = new Map();
  let ids = 0;

  const send = (message) => ws?.readyState === WebSocket.OPEN && ws.send(quoted(message));
  const step = (run) => (chain = chain.then(() => !stopped && run()).catch((err) => stopped || failed(err)));

  function failed(err) {
    if (app && frame.contentWindow[`${web.api}Load`]?.fatal) return fail("The application stopped working.");
    // A late request may still run: only a new start of the application is certain.
    if (err.late) return restart();
    console.error(err);
  }

  function fail(reason) {
    if (problem) return;
    problem = `${reason} The project is safe on the machine. Try again, or use the Cloud version.`;
    dropFrame();
    changed();
  }

  // -------------------------------------------------------------------------------------------
  // The application

  // A step is a command, or with `method` a request of the control protocol.
  function run({ id, method, params = {} }, values = {}) {
    const filled = fill(params, values);
    return within(method ? app.request(method, filled) : app.execute(id, filled), REQUEST_MS, method ?? id);
  }

  // The answer of one step, or {results} of several.
  const runAll = async (commands, values) => {
    const results = [];
    for (const command of commands) results.push(await run(command, values));
    return results.length > 1 ? { results } : results[0];
  };

  // The project is a tab among others, and moves as bytes.
  const inline = () => Boolean(web.commands.read);

  const versionOf = (state) => `${state.revision} ${state.path} ${state.dirty} ${state.name}`;

  // The state in the application's own names; null when every tab is closed.
  async function appState() {
    const answer = await runAll(web.commands.inspect).catch((err) => {
      if (web.noDocument && err.message.includes(web.noDocument)) return null;
      throw err;
    });
    if (!answer) return null;
    const keys = ["path", "name", "revision", "dirty", "running", "inside", "tab", ...Object.keys(web.emptyState ?? {})];
    const state = Object.fromEntries(keys.filter((key) => web.state[key]).map((key) => [key, at(answer, web.state[key])]));
    if (state.path && state.path === unnamed) state.path = null;
    if (!web.state.name) state.name = state.path ? stem(state.path) : UNNAMED;
    return state;
  }

  // `mayDiffer`: can the content be another one than last time?
  async function inspect(mayDiffer = true) {
    const state = await appState();
    if (!state) {
      // The person closed the last tab.
      await runAll(web.commands.new);
      return inspect();
    }
    if (web.contentRevision) state.revision = await contentRevision(quoted(state), mayDiffer);
    return inline() ? JSON.parse(toMachine(quoted(state))) : state;
  }

  // The application does not count its changes, so the content stands for the revision. A large project takes time to read:
  // unless it `mayDiffer`, the last one counts as long as the `rest` of the state is the same.
  async function contentRevision(rest, mayDiffer) {
    if (mayDiffer || rest !== content?.rest) {
      const doc = await readProject();
      const revision = doc === content?.doc ? content.revision : digest(web.viewKeys ? withoutView(doc) : doc);
      content = { rest, doc, revision };
    }
    return content.revision;
  }

  // What was in view is a part of the project file, but no change of the project.
  function withoutView(doc) {
    const project = JSON.parse(doc);
    for (const key of web.viewKeys) delete project[key];
    return quoted(project);
  }

  // Empty when there is nothing to describe, e.g. no open sequence.
  async function readContext() {
    if (!web.context) return {};
    const answer = await runAll(web.context.inspect).catch((err) => (err.late ? Promise.reject(err) : null));
    return answer ? Object.fromEntries(Object.entries(web.context.keys).map(([key, keys]) => [key, at(answer, keys)])) : {};
  }

  async function restore(context) {
    if (!web.context || !context || quoted(context) === quoted(await readContext())) return;
    for (const command of web.context.restore) if (hasValues(command, context)) await run(command, context).catch((err) => err.late && Promise.reject(err));
  }

  // The application knows media only under names of its own. A path is always a whole JSON string.
  const toMachine = (text) => [...aliases].reduce((t, [path, { alias }]) => t.replaceAll(quoted(alias), quoted(path)), unnamed ? text.replaceAll(quoted(unnamed), "null") : text);
  const toApp = (text) => [...aliases].reduce((t, [path, { alias }]) => t.replaceAll(quoted(path), quoted(alias)), text);

  // Just read by inspect() when the content is the revision.
  const documentText = () => (web.contentRevision ? content.doc : readProject());

  async function readProject() {
    if (inline()) return at(await runAll(web.commands.read), "data");
    const path = `/workmux/${SNAPSHOT}.${web.extension}`;
    await runAll(web.commands.saveCopy, { path });
    return toMachine(new TextDecoder().decode(await within(app.readFile(path), REQUEST_MS, "reading the project")));
  }

  function see(version) {
    known = version;
    lastSeen = Date.now();
  }

  const isPersons = () => lastInput > lastSeen - PERSON_MS;

  function notePerson(state) {
    const version = versionOf(state);
    if (version !== known && isPersons()) person = true;
    see(version);
  }

  // What differs from the state the server has. A step between the two questions shows up again next time, because the
  // version is the older one.
  async function change() {
    const [state, context] = await Promise.all([inspect(), readContext()]);
    notePerson(state);
    const version = versionOf(state);
    const seq = sent.seq + 1;
    const doc = version === acked ? null : await documentText();
    sent = { seq, version, time: Date.now() };
    ackedBySeq.set(seq, version);
    return { seq, state, context, doc, person };
  }

  async function addMedia({ id, path, name, size }) {
    if (size > WHOLE_LIMIT && (web.standalone || WHOLE_RE.test(name))) say(`${name} is large for the browser; the Cloud version opens it faster.`);
    const url = new URL(`media/${id}`, location.href.replace(/[?#].*$/, "")).href;
    const { paths } = await within(app.importFiles([frame.contentWindow.workmuxFile(name, size, url)]), LOAD_MS, `opening ${name}`);
    aliases.set(path, { id, alias: paths[0] });
  }

  async function load(message) {
    if (message !== newest || message.lease !== lease) return;
    loading = true;
    veil();
    try {
      if (inline()) await openInline(message);
      else await openProject(message);
      if (message.state.dirty) await runAll(web.commands.markDirty);
      await restore(message.context);
      // Nobody has seen this project yet, its view can be anywhere.
      if (message.fit && web.commands.fit) await runAll(web.commands.fit);
      const loaded = await inspect();
      settle(loaded);
      lastLease = message.lease;
      opened = loaded;
      send({ type: "loaded", lease: message.lease, state: loaded });
    } catch (err) {
      send({ type: "loaded", lease: message.lease, error: err.message });
      fail(`The project could not be opened in the browser: ${err.message}.`);
    } finally {
      loading = false;
      veil();
    }
  }

  async function openProject({ doc, media, state: { path, name } }) {
    for (const entry of media) {
      if (aliases.get(entry.path)?.id === entry.id) continue;
      await addMedia(entry).catch((err) => {
        if (err.late || !web.standalone) throw err;
        say(`${entry.name} cannot be shown in the browser: ${err.message}`);
      });
    }
    const keepsNoFile = !path && !web.commands.openAsNew;
    const file = new frame.contentWindow.File([toApp(doc)], `${keepsNoFile ? UNNAMED : SNAPSHOT}.${web.extension}`);
    unnamed = null;
    await within(app.openProject(file), LOAD_MS, "opening the project");
    if (path) await saveAs(path);
    else if (keepsNoFile) unnamed = (await appState()).path;
    else await runAll(web.commands.openAsNew, { path: (await inspect()).path, name });
  }

  // Takes the place of the tab in front. Tabs the person opened next to it stay.
  async function openInline({ doc: data, state: { path, name, dirty } }) {
    if (namesItself()) {
      // A page that has just started shows an empty one.
      const front = await appState();
      if (front) await closeFront(front);
    } else if (lastLease !== null) await runAll(web.commands.close); // a page that has just started has none
    if (!path) return runAll(dirty ? web.commands.openAsNew : web.commands.open, { data, name, file: `${name}.${web.extension}` });
    if (namesItself()) return openNamed(path, data);
    await runAll(web.commands.open, { data, name: baseName(aliasOf(path)) });
    await saveAs(path);
  }

  // Does the application give the project a name by itself when it saves it, the one it was opened with? The page then
  // knows which path on the machine that name stands for, and keeps the names in the tabs apart.
  const namesItself = () => !quoted(web.commands.saveAs).includes('"{path}"');

  async function closeFront({ path: alias }) {
    await runAll(web.commands.close);
    taken.delete(alias);
  }

  async function openNamed(path, data) {
    const name = stem(path);
    let file = `${name}.${web.extension}`;
    for (let n = 2; taken.has(file); n++) file = `${name} (${n}).${web.extension}`;
    await runAll(web.commands.open, { data, file });
    await saveUnnamed(path);
  }

  async function saveUnnamed(path) {
    let front = await appState();
    const isNew = !front.path;
    if (isNew || front.dirty) {
      ours.push(front.path ?? `${front.name}.${web.extension}`);
      await runAll(web.commands.saveAs);
      for (const end = Date.now() + REQUEST_MS; !(front = await appState()).path; await delay(CHECK_MS)) if (Date.now() > end) throw new Error("the application did not save the project");
    }
    if (isNew && taken.has(front.path)) {
      // The document in another tab has this name.
      const { data } = await runAll(web.commands.read);
      await runAll(web.commands.close);
      return openNamed(path, data);
    }
    for (const [known, { alias }] of aliases) if (alias === front.path) aliases.delete(known);
    aliases.set(path, { alias: front.path });
    taken.add(front.path);
  }

  // The application can read a file of another kind, but only write its own: it knows this one under a name of its own.
  function aliasOf(path) {
    if (namesItself()) return aliases.get(path)?.alias ?? path;
    if (!inline() || path.endsWith(`.${web.extension}`)) return path;
    for (const known of [path, baseName(path)]) aliases.set(known, { alias: `${known}.${web.extension}` });
    return aliases.get(path).alias;
  }

  function saveAs(path) {
    if (namesItself()) return saveUnnamed(path);
    const alias = aliasOf(path);
    if (inline() || web.standalone) ours.push(baseName(alias));
    return runAll(web.commands.saveAs, { path: alias });
  }

  // The server and the page have the same state from now on.
  function settle(state) {
    acked = versionOf(state);
    see(acked);
    person = false;
    changed();
  }

  async function adopt({ path }) {
    const [revision] = (acked ?? "").split(" ");
    await saveAs(path);
    const state = await inspect();
    // Something the person did meanwhile is newer than what was saved.
    if (String(state.revision) === revision) return settle(state);
    acked = versionOf({ ...state, revision });
    notePerson(state);
  }

  async function request({ id, method, params }) {
    if (isPersons()) notePerson(await inspect());
    let answer;
    try {
      answer = { ok: true, result: JSON.parse(toMachine(quoted((await within(app.request(method, params), REQUEST_MS, method)) ?? null))) };
    } catch (err) {
      if (err.late) throw err;
      answer = { ok: false, error: err.message };
    }
    see(versionOf(await inspect(!web.commands.inspect.some((step) => step.method === method))));
    send({ type: "answer", id, ...answer });
  }

  async function handle(message) {
    if (!app || message.lease !== lease) return;
    if (message.type === "load") return load(message);
    if (message.type === "adopt") return adopt(message);
    if (message.type === "request") return request(message);
    if (message.type === "snapshot") {
      if (message.hold) holding = true;
      veil();
      return send({ type: "snapshot", id: message.id, ...(await change()) });
    }
    if (message.type === "resume") return restore(message.context);
  }

  // The page counts again after the start, a pause or an outage, once the server knows what it has.
  async function hello() {
    if (!app || document.hidden || lease !== null || ws?.readyState !== WebSocket.OPEN) return;
    if (lastLease === null) return send({ type: "hello", lease: null });
    const now = await change();
    send({ type: "hello", lease: lastLease, clean: now.doc === null, opened, ...now });
  }

  // Tells the server what the person changed.
  async function check() {
    if (lease === null || loading) return;
    lastCheck = Date.now();
    const state = await inspect(lastCheck - lastInput < PERSON_MS + IDLE_CHECK_MS);
    notePerson(state);
    const version = versionOf(state);
    if (version === acked || (version === sent.version && Date.now() - sent.time < RESEND_MS)) return;
    if (!role.driver) return person ? send({ type: "reload" }) : undefined;
    const now = await change();
    if (now.doc !== null) send({ type: "changed", lease, ...now });
  }

  const timer = setInterval(() => {
    if (!app || lease === null || loading || document.hidden) return;
    const now = Date.now();
    const rested = lastInput > lastCheck && (now - lastInput > REST_MS || now - lastCheck > BUSY_MS);
    if (!rested && now - lastCheck < IDLE_CHECK_MS) return;
    lastCheck = now;
    step(check);
    if (frame.contentWindow[`${web.api}Load`]?.fatal) fail("The application stopped working.");
  }, CHECK_MS);

  // Only a page that draws can work for the agent: browsers stop drawing in a hidden page and on a locked phone.
  let aliveTold = 0;
  function alive() {
    if (stopped) return;
    if (app && Date.now() - aliveTold > ALIVE_EVERY_MS) {
      aliveTold = Date.now();
      send({ type: "alive", input: lastInput > inputTold });
      inputTold = lastInput;
    }
    requestAnimationFrame(alive);
  }

  // -------------------------------------------------------------------------------------------
  // Start and end of the application

  async function launch() {
    if (graphicsMissing()) return fail("This browser has neither WebGPU nor WebGL2.");
    frame = document.createElement("iframe");
    frame.title = status().name || "Application";
    frame.allow = "fullscreen; clipboard-read; clipboard-write; autoplay";
    window.workmuxNarrow = $("app").clientWidth < NARROW;
    window.workmuxOpens = web.openAccept ? { accept: web.openAccept, projects: web.projects } : null;
    window.workmuxStandalone = web.standalone ? web.api : null;
    frame.src = `app/index.html?${web.standalone ? "nosw" : "host=parent"}`;
    $("app").prepend(frame);
    layout();
    loading = true;
    veil();
    const mine = frame;
    // A failed start leaves its error in the frame. When WebGPU was the reason, the frame loads again with WebGL2.
    let errors = 0;
    for (const end = Date.now() + START_MS; !stopped && mine === frame && !app; await delay(CHECK_MS)) {
      const error = mine.contentWindow?.[`${web.api}Load`]?.error;
      errors = error ? errors + 1 : 0;
      if (errors * CHECK_MS > RESTART_MS) return fail(`The application did not start: ${error}.`);
      if (Date.now() > end) return fail("The application did not start in time.");
    }
  }

  function dropFrame() {
    frame?.remove();
    frame = null;
    app = null;
    lease = lastLease = newest = acked = known = null;
    aliases = new Map();
    taken = new Set();
    content = unnamed = null;
    ackedBySeq = new Map();
    person = holding = loading = false;
    send({ type: "away" });
    veil();
  }

  // What the frame has beyond the last confirmed state is lost; a late step of the agent must not appear in it.
  function restart() {
    say("The application did not answer and was started again.");
    dropFrame();
    launch();
  }

  function onMessage(event) {
    if (!frame || event.source !== frame.contentWindow || event.origin !== location.origin) return;
    const { type } = event.data ?? {};
    if (type === "workmux:input") lastInput = Date.now();
    else if (type === "workmux:files") addFiles(event.data.files);
    else if (type === `${web.api}:ready`) {
      // It started itself again, e.g. after it lost the graphics card, and has no project any more.
      if (app) return restart();
      app = frame.contentWindow[web.api];
      loading = false;
      veil();
      changed();
      step(hello);
    } else if (type === `${web.api}:save`) saved(event.data);
    else if (type === `${web.api}:failed`) fail(`The application did not start: ${event.data.error}.`);
  }

  // The application hands over every file it writes. The project itself is taken as a change, everything else goes to
  // /work.
  function saved({ name, saveAs, bytes }) {
    if (name === `${SNAPSHOT}.${web.extension}`) return;
    const mine = ours.indexOf(name);
    if (mine >= 0) return ours.splice(mine, 1);
    if (inline()) {
      // Only the application knows whether it saved the project or exported it.
      return step(async () => {
        const { path } = await inspect();
        if (path && baseName(aliasOf(path)) === name) return check();
        store(name, bytes);
      });
    }
    if (web.standalone && name.endsWith(`.${web.extension}`)) {
      // It does not tell a copy from the project.
      return step(async () => {
        const { path } = await appState();
        if (!path && name === baseName(unnamed ?? "")) unnamed = null; // a person saved it, so it gets a file
        else if (baseName(path ?? "") !== name) return store(name, bytes);
        await check();
      });
    }
    if (name.endsWith(`.${web.extension}`) && (saveAs || name === project?.path?.split("/").at(-1))) return step(check);
    store(name, bytes);
  }

  function store(name, bytes) {
    if (role.driver) upload(new File([bytes], name)).then(({ path }) => say(`Saved as ${path}.`), (err) => say(`${name} was not saved: ${err.message}`));
  }

  function onVisibility() {
    if (document.hidden) {
      lease = null;
      send({ type: "away" });
    } else step(hello);
  }

  function onPageHide() {
    lease = null;
    send({ type: "away" });
  }

  // -------------------------------------------------------------------------------------------
  // Connection

  function connect() {
    if (stopped) return;
    ws = new WebSocket(wsUrl("page"));
    ws.onmessage = (event) => receive(JSON.parse(event.data));
    ws.onclose = () => {
      lease = null;
      holding = false;
      for (const { reject } of uploads.values()) reject(new Error("the connection was lost"));
      uploads = new Map();
      veil();
      changed();
      if (!stopped) setTimeout(connect, RETRY_MS);
    };
  }

  function receive(message) {
    switch (message.type) {
      case "welcome":
        web = message;
        if (frame) step(hello);
        else if (!problem) launch();
        return;
      case "role":
        role = message;
        $("take").hidden = role.driver || role.readOnly || !role.taken;
        for (const id of ["add", "export"]) $(id).disabled = !role.driver;
        return changed();
      case "project":
        project = message;
        return changed();
      case "note":
        return say(message.text);
      case "export":
        exportText = message.error ? `Export failed: ${message.error}` : message.done ? `Exported to ${message.path}` : `Exporting ${baseName(message.path)}${web.jobs ? ` ${Math.round(100 * (message.progress ?? 0))} %` : "…"}`;
        return changed();
      case "uploaded": {
        const waiting = uploads.get(message.upload);
        if (!waiting) return;
        if (message.error) waiting.reject(new Error(message.error));
        else if (message.media) waiting.resolve(message.media);
        else waiting.next();
        return;
      }
      case "ack":
        acked = ackedBySeq.get(message.seq) ?? acked;
        if (acked === known) person = false;
        for (const seq of ackedBySeq.keys()) if (seq < message.seq) ackedBySeq.delete(seq);
        return;
      case "free":
        // After everything that came before it, e.g. a load.
        return step(() => {
          holding = false;
          veil();
        });
      case "lost":
        lease = null;
        holding = false;
        return step(hello);
      case "load":
        newest = message;
        lease = message.lease;
        return step(() => handle(message));
      case "resume":
        lease = message.lease;
        return step(() => handle(message));
      default:
        return step(() => handle(message));
    }
  }

  // -------------------------------------------------------------------------------------------
  // Files from the person's device

  // Resolves with what the server says about the file in /work.
  function upload(file) {
    return new Promise((resolve, reject) => {
      const id = ++ids;
      let offset = 0;
      const end = (settleIt) => (value) => {
        uploads.delete(id);
        settleIt(value);
      };
      const next = async () => {
        try {
          const bytes = new Uint8Array(await file.slice(offset, offset + UPLOAD_PART).arrayBuffer());
          const part = new Uint8Array(4 + bytes.length);
          new DataView(part.buffer).setUint32(0, id);
          part.set(bytes, 4);
          offset += bytes.length;
          ws.send(part);
        } catch (err) {
          end(reject)(err);
        }
      };
      uploads.set(id, { resolve: end(resolve), reject: end(reject), next });
      if (ws?.readyState !== WebSocket.OPEN) return end(reject)(new Error("no connection to the machine"));
      send({ type: "upload", upload: id, name: file.name, size: file.size });
      if (file.size) next();
    });
  }

  async function addFiles(list) {
    for (const file of list) {
      if (!role.driver) return say("Only the page that controls the window can add files.");
      try {
        say(`Uploading ${file.name}…`);
        const entry = await upload(file);
        if (web.projects.some((ending) => entry.name.toLowerCase().endsWith(`.${ending}`))) send({ type: "open", path: entry.path });
        else if (!inline()) {
          step(async () => {
            await addMedia(entry);
            lastInput = Date.now();
            await check();
          });
        }
        say(`${entry.path} is on the machine.`);
      } catch (err) {
        say(`${file.name} was not added: ${err.message}`);
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // What the person sees

  let noticeTimer = null;
  function say(text) {
    notice = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      notice = "";
      changed();
    }, 15_000);
    changed();
  }

  let focused = false;
  function veil() {
    const covered = loading || holding;
    if (frame && frame.inert !== covered) {
      if (covered) focused = document.activeElement === frame;
      frame.inert = covered;
      if (!covered && focused) frame.focus();
    }
    $("veil").hidden = !covered;
    $("veil-text").textContent = !app ? "Starting the application…" : loading ? "Opening the project…" : "The bot is working on the machine…";
  }

  function text() {
    if (problem) return "";
    const online = ws?.readyState === WebSocket.OPEN;
    const file = project?.path?.split("/").at(-1);
    const work = !project ? "" : project.problem || (file ? `${file}${project.dirty ? " (not saved)" : " saved"}` : project.draft ? `No file yet, your work is kept in ${project.draft}` : "");
    const control = !app ? "" : !online ? "Disconnected; your changes are sent when the connection returns" : role.driver || role.readOnly ? "" : role.taken ? "Another page controls the window" : "";
    return [control, work, exportText, notice].filter(Boolean).join(" · ");
  }

  // The application does not rearrange for a narrow page: it keeps its width and is scaled, and can be zoomed and moved.
  let zoom = 1;
  let pan = { x: 0, y: 0 };
  function layout() {
    if (!frame) return;
    const { clientWidth: width, clientHeight: height } = $("app");
    const narrow = width < NARROW;
    const scale = narrow ? width / NARROW : 1;
    $("zoom").hidden = !narrow;
    if (!narrow) {
      zoom = 1;
      $("pan").hidden = true;
      $("zoom").setAttribute("aria-pressed", "false");
    }
    pan = { x: Math.min(0, Math.max(pan.x, width * (1 - zoom))), y: Math.min(0, Math.max(pan.y, height * (1 - zoom))) };
    Object.assign(frame.style, narrow ? { width: `${NARROW}px`, height: `${height / scale}px`, transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale * zoom})` } : { width: "100%", height: "100%", transform: "" });
  }
  const sizes = new ResizeObserver(layout);
  sizes.observe($("app"));

  const fingers = new Map();
  const spread = () => {
    const [a, b] = [...fingers.values()];
    return { x: (a.x + (b ?? a).x) / 2, y: (a.y + (b ?? a).y) / 2, distance: b ? Math.hypot(a.x - b.x, a.y - b.y) : 0 };
  };
  const pad = $("pan");
  pad.onpointerdown = (event) => {
    pad.setPointerCapture(event.pointerId);
    if (fingers.size < 2) fingers.set(event.pointerId, { x: event.offsetX, y: event.offsetY });
  };
  pad.onpointermove = (event) => {
    if (!fingers.has(event.pointerId)) return;
    const before = spread();
    fingers.set(event.pointerId, { x: event.offsetX, y: event.offsetY });
    const now = spread();
    const wanted = before.distance ? Math.min(MAX_ZOOM, Math.max(1, (zoom * now.distance) / before.distance)) : zoom;
    // The point between the fingers stays under them.
    pan = { x: now.x - ((before.x - pan.x) * wanted) / zoom, y: now.y - ((before.y - pan.y) * wanted) / zoom };
    zoom = wanted;
    layout();
  };
  pad.onpointerup = pad.onpointercancel = (event) => fingers.delete(event.pointerId);

  $("zoom").onclick = () => {
    const on = pad.hidden;
    pad.hidden = !on;
    $("zoom").setAttribute("aria-pressed", String(on));
    if (on && zoom === 1) zoom = 2;
    layout();
  };
  $("take").onclick = () => send({ type: "take" });
  $("export").onclick = () => send({ type: "export" });
  $("add").onclick = () => {
    const input = Object.assign(document.createElement("input"), { type: "file", multiple: true });
    input.onchange = () => addFiles([...input.files]);
    input.click();
  };

  window.addEventListener("message", onMessage);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onPageHide);
  connect();
  requestAnimationFrame(alive);

  return {
    shown: () => Boolean(frame),
    problem: () => problem,
    text,
    reopened() {},
    statusChanged() {},
    stop() {
      stopped = true;
      clearInterval(timer);
      clearTimeout(noticeTimer);
      sizes.disconnect();
      window.removeEventListener("message", onMessage);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      dropFrame();
      ws?.close();
    },
  };
}
