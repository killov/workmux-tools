// The page of the version in the browser without a browser: gui/web/browser.js with the fake engine in place of the
// application. `faults` make it disappear at a chosen moment of the agent's work.

import { Engine } from "./fake-engine.mjs";
import { EDITOR, socket, waitFor } from "./plugin.mjs";

const versionOf = (state) => `${state.revision} ${state.path} ${state.dirty}`;

export class FakePage {
  ran = []; // methods the agent ran here that change the project
  notes = [];
  uploaded = new Map();
  exports = [];
  role = null;
  project = null;
  lease = null;
  lastLease = null;
  acked = null;
  person = false;
  seq = 0;
  versions = new Map();
  loads = 0;
  media = [];
  holding = false;
  faults = {}; // moment -> function; it runs once instead of the step

  constructor(plugin, headers = EDITOR, engine = new Engine(true)) {
    this.engine = engine;
    this.plugin = plugin;
    this.headers = headers;
    plugin.pages.push(this);
  }

  static async open(plugin, headers) {
    const page = new this(plugin, headers);
    await page.connect();
    await page.settled();
    return page;
  }

  async connect() {
    this.ws = await socket(this.plugin, "page", this.headers, (data) => this.receive(JSON.parse(data)));
    this.ws.on("close", () => (this.lease = null));
    this.alive = setInterval(() => this.send({ type: "alive" }), 1_000);
    await this.hello();
  }

  /** The state of the server is in the page. */
  settled() {
    return waitFor(() => this.lease !== null && this.lastLease === this.lease, "the page to load the project");
  }

  send(message) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(message));
  }

  /** The page closes, or its connection ends without a word. */
  drop() {
    clearInterval(this.alive);
    this.lease = null;
    this.ws.terminate();
  }

  /** The phone sleeps: the connection stays, nobody answers. */
  sleep() {
    clearInterval(this.alive);
    this.asleep = true;
  }

  hide() {
    this.hidden = true;
    this.lease = null;
    this.send({ type: "away" });
  }

  async state() {
    const { path, name, revision, dirty, cursor } = await this.engine.run("inspect");
    return { state: { path, name, revision, dirty }, context: { cursor } };
  }

  document() {
    return JSON.stringify(this.engine.doc);
  }

  open({ doc, state: { path, name, dirty }, context }) {
    Object.assign(this.engine, { doc: { ...JSON.parse(doc), name }, path, dirty, revision: this.engine.revision + 1, cursor: context.cursor ?? 0 });
  }

  restore({ cursor }) {
    this.engine.cursor = cursor;
  }

  adopt(path) {
    Object.assign(this.engine, { path, dirty: false });
  }

  async change() {
    const { state, context } = await this.state();
    const version = versionOf(state);
    this.versions.set(++this.seq, version);
    return { seq: this.seq, state, context, doc: version === this.acked ? null : this.document(), person: this.person };
  }

  show() {
    this.hidden = false;
    return this.hello();
  }

  async hello() {
    if (this.hidden) return;
    if (this.lastLease === null) return this.send({ type: "hello", lease: null });
    const now = await this.change();
    this.send({ type: "hello", lease: this.lastLease, clean: now.doc === null, ...now });
  }

  /** A step of the person; `send: false` when the page has no time to tell. */
  async act(name, params, { send = true } = {}) {
    const result = await this.engine.run(name, params);
    this.person = true;
    if (send) this.send({ type: "changed", lease: this.lease, ...(await this.change()) });
    return result;
  }

  async settle(lease) {
    this.acked = versionOf((await this.state()).state);
    this.person = false;
    this.lastLease = lease;
  }

  fault(moment) {
    const run = this.faults[moment];
    delete this.faults[moment];
    run?.();
    return Boolean(run);
  }

  async receive(message) {
    if (this.asleep) return;
    if (["load", "resume"].includes(message.type)) this.lease = message.lease;
    else if (message.lease && message.lease !== this.lease) return;
    switch (message.type) {
      case "load": {
        this.loads++;
        this.media = message.media;
        this.open(message);
        await this.settle(message.lease);
        return this.send({ type: "loaded", lease: message.lease, state: (await this.state()).state });
      }
      case "resume":
        if (message.context) this.restore(message.context);
        this.lastLease = message.lease;
        return;
      case "adopt":
        this.adopt(message.path);
        return this.settle(message.lease);
      case "ack":
        this.acked = this.versions.get(message.seq);
        this.person = false;
        return;
      case "request": {
        const changes = !["inspect", "ui", "ui.key"].includes(message.method);
        if (changes && this.fault("before the request")) return;
        const answer = await this.engine.run(message.method, message.params).then((result) => ({ ok: true, result }), (err) => ({ ok: false, error: err.message }));
        if (changes) this.ran.push(message.method);
        if (changes && this.fault("before the answer")) return;
        return this.send({ type: "answer", id: message.id, ...answer });
      }
      case "snapshot":
        if (this.ran.length && this.fault("before the snapshot")) return;
        this.holding ||= Boolean(message.hold);
        return this.send({ type: "snapshot", id: message.id, ...(await this.change()) });
      case "free":
        this.holding = false;
        return;
      case "lost":
        this.lease = null;
        return this.hello();
      case "note":
        return this.notes.push(message.text);
      case "export":
        return this.exports.push(message);
      case "uploaded":
        return this.uploaded.set(message.upload, message);
      case "role":
      case "project":
        this[message.type] = message;
    }
  }

  async upload(id, name, bytes, size = bytes.length) {
    this.send({ type: "upload", upload: id, name, size });
    const head = Buffer.alloc(4);
    head.writeUInt32BE(id);
    if (bytes.length) this.ws.send(Buffer.concat([head, bytes]));
    return waitFor(() => this.uploaded.get(id), "the upload");
  }
}
