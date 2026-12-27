// The engine of the fake applications in the way of EffectCraft: one project without a name of its own, no count of
// changes, no way to open a file as a new project, a render queue inside the project, and jobs in a list of their own.
// A project is JSON {items, view, queue}; `view` is what was in front, no content.

import fs from "node:fs";

const EMPTY = { items: [], view: null, queue: [] };

export const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

export class StandaloneEngine {
  doc = structuredClone(EMPTY);
  path = null;
  dirty = false;
  time = 0;
  jobs = [];
  dialog = null;

  open(doc, file) {
    // It ends a render of the project that goes away.
    for (const job of this.jobs) clearTimeout(job.timer);
    Object.assign(this, { doc, path: file, dirty: false, time: 0, jobs: [] });
  }

  change(changes) {
    Object.assign(this.doc, changes);
    this.dirty = true;
  }

  // Every item of the queue that waits writes a line into its file, so that a second one shows.
  render(ms) {
    const items = this.doc.queue.filter(({ status }) => status === "Queued");
    const finish = () => {
      for (const item of items) fs.appendFileSync(item.output, `${JSON.stringify({ items: this.doc.items, pid: process.pid })}\n`);
      for (const item of items) item.status = "Done";
      this.dirty = true;
    };
    return new Promise((resolve) => {
      const end = (finish) => {
        clearTimeout(job.timer);
        finish?.();
        this.jobs = this.jobs.filter((other) => other !== job);
        resolve({});
      };
      const job = { id: "render", stop: () => end(), timer: setTimeout(end, ms, finish) };
      this.jobs.push(job);
    });
  }

  async run(name, p = {}) {
    switch (name) {
      case "inspect":
        return { items: this.doc.items, view: this.doc.view, path: this.path, dirty: this.dirty, time: this.time, pid: process.pid };
      case "add":
        this.change({ items: [...this.doc.items, p.item] });
        return {};
      case "date":
        this.change({ items: [...this.doc.items, this.inPage ? "" : "today"] });
        return {};
      case "group":
        for (const { command, params } of p.steps) await this.run(command, params);
        return {};
      case "touch":
        this.dirty = true;
        return {};
      case "show":
        this.doc.view = p.item;
        return {};
      case "set_time":
        this.time = p.time;
        return {};
      case "new":
        this.open(structuredClone(EMPTY), null);
        return {};
      case "open":
        this.open(read(p.path), p.path);
        return {};
      case "save_copy":
        if (this.failsNext) {
          this.failsNext = false;
          throw new Error("cannot copy");
        }
        fs.writeFileSync(p.path, JSON.stringify(this.doc));
        return {};
      case "save":
        this.path = p.path ?? this.path;
        if (!this.path) throw new Error("no path");
        fs.writeFileSync(this.path, JSON.stringify(this.doc));
        this.dirty = false;
        return {};
      case "queue":
        this.change({ queue: [...this.doc.queue, { id: this.doc.queue.length + 1, status: "Queued", output: p.output, locked: p.locked }] });
        return {};
      case "unqueue":
        this.change({ queue: this.doc.queue.filter(({ id }) => id !== p.id) });
        return {};
      case "stop":
        for (const job of this.jobs) job.stop();
        return {};
      case "skip":
        if (this.doc.queue.find(({ id }) => id === p.id).locked) throw new Error("the item is locked");
        this.change({ queue: this.doc.queue.map((item) => (item.id === p.id ? { ...item, status: "Skipped" } : item)) });
        return {};
      case "render": {
        const done = this.render(p.ms ?? 0);
        this.failsNext = Boolean(p.breaksCopy);
        return p.wait === false ? {} : done;
      }
      case "preview":
        fs.writeFileSync(p.path, JSON.stringify(this.doc.items));
        return {};
      case "jobs":
        return { running: this.jobs.map(({ id }) => ({ id })), finished: [] };
      case "ui":
        return { dialog: this.dialog };
      case "ui.key":
        this.dialog = null;
        return {};
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }
}
