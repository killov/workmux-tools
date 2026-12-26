// The engine of the fake applications, behaving like FilmCraft's where the window depends on it. Projects are JSON files
// {items, name}; the cursor is not in them, like FilmCraft's playhead.

import fs from "node:fs";
import path from "node:path";

export class Engine {
  doc = { items: [], name: "Untitled" };
  path = null;
  revision = 1;
  dirty = false;
  jobs = [];
  dialog = null;
  cursor = 0;

  constructor(inWindow) {
    this.inWindow = inWindow;
  }

  load(file, docPath = file) {
    this.doc = JSON.parse(fs.readFileSync(file, "utf8"));
    this.path = docPath;
    this.revision++;
    this.dirty = false;
    this.cursor = 0;
  }

  save(file) {
    fs.writeFileSync(file, JSON.stringify(this.doc));
    return { path: file };
  }

  async run(name, p = {}) {
    switch (name) {
      case "inspect":
        return { ...this.doc, path: this.path, revision: this.revision, dirty: this.dirty, cursor: this.cursor, pid: process.pid };
      case "set_cursor":
        this.cursor = p.cursor;
        return {};
      case "add":
        this.doc.items.push(p.item);
        this.revision++;
        this.dirty = true;
        return { added: p.item };
      case "save":
        this.path = p.path ?? this.path;
        this.dirty = false;
        return this.save(this.path);
      case "save_copy":
        return this.save(p.path);
      case "open":
        if (this.inWindow && this.dirty) {
          this.dialog = { command: "open" };
          return { dialog: "openProject" };
        }
        this.load(p.path);
        return { path: this.path };
      case "new_from":
        if (this.dirty && !p.force) throw new Error("the project has unsaved changes");
        this.load(p.template, null);
        this.doc.name = p.name;
        return {};
      case "mark_dirty":
        this.revision++;
        this.dirty = true;
        return {};
      case "write":
        fs.writeFileSync(p.path, p.text ?? "x");
        return {};
      case "new_project":
        this.doc = { items: [], name: "Untitled" };
        this.path = null;
        this.revision++;
        this.dirty = false;
        return {};
      case "wait":
        return new Promise((resolve) => setTimeout(resolve, p.ms, {}));
      case "open_demo":
        this.doc = { items: ["demo"], name: "Demo" };
        this.path = null;
        this.revision++;
        this.dirty = false;
        return {};
      case "export": {
        const job = { id: this.jobs.length + 1, finished: false };
        this.jobs.push(job);
        const done = new Promise((resolve) => setTimeout(resolve, p.ms)).then(() => {
          job.finished = true;
          return this.save(p.path);
        });
        return p.wait ? done : { job: job.id, path: p.path };
      }
      case "jobs":
        if (this.inWindow && fs.existsSync(path.join(process.env.HOME, "no-jobs"))) throw new Error("jobs failed");
        if (fs.existsSync(path.join(process.env.HOME, "slow-jobs"))) await new Promise((resolve) => setTimeout(resolve, 1_500));
        return this.jobs;
      case "ui":
        return { ui: { question: this.dialog } };
      case "dismiss":
        this.dialog = null;
        return {};
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }
}
