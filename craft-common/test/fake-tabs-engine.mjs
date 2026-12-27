// The engine of the fake applications in the way of AniCraft (`gui.autosave`): documents in tabs, no jobs and no dialog
// tools, `inspect` without the path, copies through its own autosave and recovery. Documents are JSON files {items}.

import fs from "node:fs";
import path from "node:path";

const recoveryDir = () => path.join(process.env.HOME, "recovery");

export class TabsEngine {
  tabs = [];
  states = 0; // of all tabs: a value names one state of one document
  shown = 0;

  constructor({ inWindow, root }) {
    this.inWindow = inWindow;
    this.root = root;
    this.tabs.push(this.document());
    // What an earlier application left, for the person to recover.
    this.found = inWindow && fs.existsSync(recoveryDir()) ? fs.readdirSync(recoveryDir()) : [];
    // The application starts with a sample instead of an empty document.
    if (inWindow) this.tab.items = ["sample"];
  }

  get tab() {
    return this.tabs[this.shown];
  }

  document(items = [], docPath = null) {
    const state = ++this.states;
    return { items, path: docPath, state, saved: state, undo: [], cursor: 0, editing: [] };
  }

  step(items) {
    const { tab } = this;
    tab.undo.push({ items: tab.items, state: tab.state });
    Object.assign(tab, { items, state: ++this.states });
  }

  write(tab, dir, session) {
    fs.writeFileSync(path.join(dir, `${session}.fake`), JSON.stringify({ items: tab.items }));
    fs.writeFileSync(path.join(dir, `${session}.json`), JSON.stringify({ session, original: tab.path, name: tab.path ? path.basename(tab.path) : "Untitled", saved_at: Math.floor(Date.now() / 1000), app: "fake" }));
  }

  // The application's own autosave: every tab with unsaved work has a copy.
  keepTabs() {
    if (!this.inWindow) return;
    const dir = recoveryDir();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    this.tabs.forEach((tab, i) => tab.state !== tab.saved && this.write(tab, dir, `tab-${i}`));
  }

  confined(dir) {
    if (this.root && !dir.startsWith(`${this.root}/`)) throw new Error(`${dir} is outside the automation root`);
    return dir;
  }

  async run(name, params = {}) {
    const result = await this.command(name, params);
    this.keepTabs();
    return result;
  }

  async command(name, p) {
    const { tab } = this;
    const dirty = tab.state !== tab.saved;
    if (["open", "new", "recover"].includes(name) && dirty && !p.confirm) throw new Error("the document has unsaved changes, pass confirm");
    switch (name) {
      case "inspect":
        return { items: tab.items, folder: tab.path && path.dirname(tab.path), name: tab.path && path.parse(tab.path).name, state: tab.state, dirty, cursor: tab.cursor, editing: tab.editing, pid: process.pid };
      case "add":
        if (p.ms) await new Promise((resolve) => setTimeout(resolve, p.ms));
        this.step([...this.tab.items, p.item]);
        return { added: p.item };
      case "undo":
        Object.assign(tab, tab.undo.pop());
        return {};
      case "set_cursor":
        tab.cursor = p.cursor;
        return {};
      case "edit_inside":
        tab.editing = [p.name];
        return {};
      case "save":
        tab.path = p.path ?? tab.path;
        fs.writeFileSync(tab.path, JSON.stringify({ items: tab.items }));
        tab.saved = tab.state;
        return { path: tab.path };
      case "autosave":
        this.write(tab, this.confined(p.dir), p.session);
        return {};
      case "recover": {
        const read = (ext) => JSON.parse(fs.readFileSync(path.join(this.confined(p.dir), `${p.session}.${ext}`), "utf8"));
        const { original, saved_at: savedAt } = read("json");
        const newer = original && fs.existsSync(original) && fs.statSync(original).mtimeMs > savedAt * 1000;
        this.tabs[this.shown] = Object.assign(this.document(read("fake").items, newer ? null : original), { saved: null });
        if (this.inWindow && fs.existsSync(path.join(process.env.HOME, "broken-recover"))) {
          this.keepTabs();
          throw new Error("recover is broken");
        }
        return {};
      }
      case "open":
        this.tabs[this.shown] = this.document(JSON.parse(fs.readFileSync(p.path, "utf8")).items, p.path);
        return {};
      case "new":
        this.tabs[this.shown] = this.document();
        return {};
      case "found":
        return { sessions: this.found };
      case "new_tab":
        this.shown = this.tabs.push(this.document()) - 1;
        return {};
      case "show_tab":
        this.shown = p.tab;
        return {};
      case "export":
        await new Promise((resolve) => setTimeout(resolve, p.ms ?? 0));
        fs.writeFileSync(p.path, JSON.stringify({ items: tab.items, pid: process.pid }));
        return { written: p.path };
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }
}
