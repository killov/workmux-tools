// The engine of the fake applications in the way of DeckCraft: tabs that nothing switches between, no count of changes, a
// project that gets its name from the file its bytes came in, no files outside /work and a file dialog that keeps the
// application from answering. Documents are those of fake-inline-engine.mjs.

import fs from "node:fs";
import path from "node:path";

import { InlineEngine, decode, encode } from "./fake-inline-engine.mjs";

const SHOWN = 100;
const stem = (file) => path.basename(file).replace(/\.[^.]*$/, "");

export class NamedEngine extends InlineEngine {
  /** `askFile` shows a file dialog and resolves when it ends. */
  constructor(inWindow, askFile) {
    super(inWindow);
    this.askFile = askFile;
  }

  keepTabs() {
    if (!this.inWindow || this.inPage) return;
    const dir = path.join(process.env.HOME, "autosave");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    this.tabs.forEach((tab, i) => {
      if (!tab.dirty) return;
      fs.writeFileSync(path.join(dir, `${i}.fake`), encode(tab.items));
      fs.writeFileSync(path.join(dir, `${i}.json`), JSON.stringify({ title: tab.title }));
    });
  }

  // Both processes of the application run in /work.
  inWork(file) {
    if (!path.resolve(file).startsWith(`${process.cwd()}/`)) throw new Error(`${file} is outside of the allowed folder`);
    return file;
  }

  async command(name, p) {
    switch (name) {
      case "inspect": {
        const { pid, items, ...state } = await super.command(name, p);
        return { pid, items: items.map((item) => item.slice(0, SHOWN)), ...state };
      }
      case "fill":
        this.change([...this.tab.items, "x".repeat(p.size)]);
        return {};
      case "date":
        this.change([...this.tab.items, this.inPage ? "" : "today"]);
        return {};
      case "setup":
        this.tab.dirty = true;
        return {};
      case "open":
        this.add({ items: decode(fs.readFileSync(this.inWork(p.path))), path: p.path, title: stem(p.path) });
        return {};
      case "open_bytes":
        this.add({ items: decode(Buffer.from(p.data, "base64")), title: stem(p.file) });
        return {};
      case "save_copy":
        fs.writeFileSync(this.inWork(p.path), encode(this.tab.items));
        return {};
      case "save": {
        const file = p.path ?? this.tab.path;
        if (!file && this.askFile) {
          await this.askFile();
          return { needsPath: true };
        }
        await super.command(name, { path: file && this.inWork(file) });
        this.tab.title = stem(file);
        return { path: file };
      }
      case "read":
      case "switch":
      case "touch":
      case "open_as_new":
        throw new Error(`unknown tool ${name}`);
      default:
        return super.command(name, p);
    }
  }
}
