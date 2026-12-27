// The engine of the fake applications in the way of CADCraft (tabs without `gui.recovery`, a command line, documents that
// move as bytes). A document is a file {items} with a byte that is not UTF-8 at its end; `.own` files have another head.

import fs from "node:fs";
import path from "node:path";

const TAIL = Buffer.from([0xff, 0x00, 0xfe]);
const HEADS = { ".fake": "FAKE", ".own": "OWN1" };
const ALIASES = { line: ["l"], save: ["qsave"], close: [], print: [], add: [], undo: ["u"] };

export const encode = (items, extension = ".fake") => Buffer.concat([Buffer.from(HEADS[extension] + JSON.stringify(items)), TAIL]);
export function decode(bytes) {
  if (!Object.values(HEADS).includes(bytes.toString("latin1", 0, 4)) || !bytes.subarray(-TAIL.length).equals(TAIL)) throw new Error("not a document");
  return JSON.parse(bytes.subarray(4, -TAIL.length));
}

export class InlineEngine {
  tabs = [];
  shown = -1;
  named = 0;
  running = null; // {command, point}
  dialog = null;

  constructor(inWindow) {
    this.inWindow = inWindow;
    this.add();
  }

  get tab() {
    if (!this.tabs[this.shown]) throw new Error("no document open");
    return this.tabs[this.shown];
  }

  add(document = {}) {
    this.shown = this.tabs.push({ items: [], path: null, title: `Untitled${++this.named}`, revision: 1, dirty: false, undo: [], space: "Model", inside: null, ...document }) - 1;
  }

  change(items) {
    const { tab } = this;
    tab.undo.push(tab.items);
    Object.assign(tab, { items, revision: tab.revision + 1, dirty: true });
  }

  // The application's own autosave: every document with unsaved work has a copy.
  keepTabs() {
    if (!this.inWindow || this.inPage) return;
    const dir = path.join(process.env.HOME, "autosave");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    this.tabs.forEach((tab, i) => tab.dirty && fs.writeFileSync(path.join(dir, `${tab.title}_${i}.sv`), encode(tab.items)));
  }

  /** What was typed: words are commands, or input of the one that runs; an empty text ends it. */
  async type(text) {
    if (!text) this.running = null;
    for (const word of text.split(/\s+/).filter(Boolean)) {
      if (this.running) {
        const { point } = this.running;
        if (point) this.change([...this.tab.items, `${point}-${word}`]);
        this.running.point = word;
        continue;
      }
      const plain = word.toLowerCase().replace(/^_\./, "");
      const command = Object.keys(ALIASES).find((id) => id === plain || ALIASES[id].includes(plain));
      if (command === "line") this.running = { command };
      else if (command === "print" && this.inWindow) this.dialog = "print";
      else if (command) await this.run(command, { item: "typed" });
      else throw new Error(`Unknown command ${word}`);
    }
    return { running: this.running?.command ?? null };
  }

  async run(name, params = {}) {
    const result = await this.command(name, params);
    this.keepTabs();
    return result;
  }

  async command(name, p) {
    switch (name.toLowerCase()) {
      case "list_commands":
        return Object.entries(ALIASES).map(([id, aliases]) => ({ id, aliases }));
      case "command_line":
        return this.type(p.text);
      case "inspect": {
        const { items, path: docPath, title, dirty, space, inside } = this.tab;
        return { items, path: docPath, title, dirty, space, inside, pid: process.pid };
      }
      case "time":
        return { message: `Revision: ${this.tab.revision}` };
      case "variable":
        return { value: this.running && `"${this.running.command.toUpperCase()}"` };
      case "ui":
        return { dialog: this.dialog, session: { running: this.running?.command ?? null, documents: this.tabs.map(({ revision }, index) => ({ index, revision, active: index === this.shown })) } };
      case "ui.key":
        this.dialog = null;
        return {};
      case "read":
        return { data: encode(this.tab.items).toString("base64") };
      case "add":
        this.change([...this.tab.items, p.item]);
        return {};
      case "label":
        this.change([...this.tab.items, p.text]);
        return {};
      case "undo":
        if (!this.tab.undo.length) throw new Error("nothing to undo");
        Object.assign(this.tab, { items: this.tab.undo.pop(), revision: this.tab.revision + 1, dirty: true });
        return {};
      case "touch":
        Object.assign(this.tab, { revision: this.tab.revision + 1, dirty: true });
        return {};
      case "set_space":
        this.running = null;
        this.tab.space = p.space;
        return {};
      case "edit_inside":
        this.tab.inside = p.name;
        return {};
      case "open":
        this.add({ items: decode(fs.readFileSync(p.path)), path: p.path, title: path.basename(p.path) });
        return {};
      case "open_as_new":
        this.add({ items: decode(fs.readFileSync(p.path)), title: p.name });
        return {};
      case "new":
        this.add();
        return {};
      case "close":
        this.running = null;
        this.tabs.splice(this.shown, this.tab ? 1 : 0);
        this.shown = Math.min(this.shown, this.tabs.length - 1);
        return {};
      case "switch":
        if (!this.tabs[p.index]) throw new Error(`no document ${p.index}`);
        this.shown = p.index;
        return {};
      case "save": {
        const { tab } = this;
        const file = p.path ?? tab.path;
        if (!file) throw new Error("the document has no path");
        fs.writeFileSync(file, encode(tab.items, path.extname(file)));
        Object.assign(tab, { path: file, title: path.basename(file), dirty: false });
        return { path: file };
      }
      case "export":
        fs.writeFileSync(p.path, JSON.stringify({ items: this.tab.items, pid: process.pid }));
        return { path: p.path };
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }
}
