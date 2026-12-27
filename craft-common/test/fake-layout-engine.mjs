// The engine of the fake applications in the way of DesignCraft: like that of fake-named-engine.mjs, but headless it starts
// with an empty document and in the window without any, only headless it stays in /work, a document as bytes has to be
// small, commands come also as a script, and every run has a folder of its own for the autosaves.

import fs from "node:fs";
import path from "node:path";

import { encode } from "./fake-inline-engine.mjs";
import { NamedEngine } from "./fake-named-engine.mjs";

const MAX_MESSAGE = 1024 * 1024;

export class LayoutEngine extends NamedEngine {
  isPlacing = false;
  checks = 0; // of a linked file that are left

  constructor(inWindow, askFile) {
    super(inWindow, askFile);
    if (inWindow) Object.assign(this, { tabs: [], shown: -1, named: 0 });
  }

  // A document that comes with its name does not count.
  add(document) {
    super.add(document);
    if (document) this.named--;
  }

  keepTabs() {
    if (!this.inWindow) return;
    const dir = path.join(process.env.HOME, "autosave", "run-1");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "lock"), "");
    this.tabs.forEach((tab, i) => {
      if (!tab.dirty) return;
      fs.writeFileSync(path.join(dir, `${i}.fake`), encode(tab.items));
      fs.writeFileSync(path.join(dir, `${i}.json`), JSON.stringify({ title: tab.title }));
    });
  }

  inWork(file) {
    return this.inWindow ? file : super.inWork(file);
  }

  async command(name, p) {
    switch (name) {
      case "script":
        for (const line of p.text.split("\n")) {
          const [, id, params] = line.match(/^(\S+) *(.*)$/);
          await this.command(id, params ? JSON.parse(params) : {});
        }
        return {};
      case "open_bytes":
        if (p.data.length > MAX_MESSAGE) throw new Error("the message is too large");
        return super.command(name, p);
      // The digest of the linked file comes later, by itself.
      case "link":
        this.change([...this.tab.items, "link"]);
        this.checks = 3;
        return {};
      case "inspect":
        if (this.checks && !--this.checks) this.tab.items = [...this.tab.items, "digest"];
        return { ...(await super.command(name, p)), checking: this.checks > 0 };
      case "wait":
        await new Promise((resolve) => setTimeout(resolve, p.ms));
        return {};
      // Answers before its file dialog is there.
      case "place":
        this.isPlacing = true;
        return {};
      case "ui":
        if (this.isPlacing) this.askFile();
        this.isPlacing = false;
        return super.command(name, p);
      case "dismiss":
        this.dialog = null;
        return {};
      default:
        return super.command(name, p);
    }
  }
}
