// Files in /work: which paths the tools and the window accept, writing whole files, and the list WorkMux shows with what
// a person changed in the window.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const STATE_FILE = ".workmux-window.json";
const MAX_SCANNED = 5_000;
const MAX_FILES = 200;
const MAX_BYTES = 200_000; // of all entries as JSON; WorkMux takes answers up to 256 kB

/** An error whose text is meant for the bot or the person. */
export class ToolError extends Error {}

function isInside(dir, p) {
  const rel = path.relative(dir, p);
  return rel === "" || !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
}

/** Writes `file` whole or not at all. */
export function replaceFile(file, data) {
  const temporary = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, data);
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw new ToolError(`Cannot write ${file}: ${err.message}`);
  }
}

export function createFiles({ workDir, log }) {
  const stateFile = path.join(workDir, STATE_FILE);
  const human = new Map(); // relative path -> ISO time of the person's last change

  function resolveInWork(value, what) {
    if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) throw new ToolError(`${what} needs a path inside ${workDir}`);
    const abs = path.resolve(workDir, value);
    if (!isInside(workDir, abs)) throw new ToolError(`${what} ${JSON.stringify(value)} is outside ${workDir}; files must be in ${workDir} (upload them there first, download results from there)`);
    let probe = abs;
    while (!fs.existsSync(probe) && probe !== workDir) probe = path.dirname(probe);
    if (!isInside(fs.realpathSync(workDir), fs.realpathSync(probe))) throw new ToolError(`${what} ${JSON.stringify(value)} leads outside ${workDir} through a symlink`);
    return abs;
  }

  function existingFile(value, what) {
    const abs = resolveInWork(value, what);
    const stat = fs.statSync(abs, { throwIfNoEntry: false });
    if (!stat) throw new ToolError(`${what} ${abs} does not exist; upload the file to ${workDir} first (plugin_upload_file)`);
    if (!stat.isFile()) throw new ToolError(`${what} ${abs} is not a file`);
    return abs;
  }

  /** The first of `name.ext`, `name (2).ext`… that does not exist in /work. */
  function freeFile(name) {
    const { name: stem, ext } = path.parse(name);
    let free = path.join(workDir, `${stem}${ext}`);
    for (let n = 2; fs.lstatSync(free, { throwIfNoEntry: false }); n++) free = path.join(workDir, `${stem} (${n})${ext}`);
    return free;
  }

  // Regular files below /work; no symlinks, nothing hidden.
  function walk(dir = "", found = []) {
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(workDir, dir), { withFileTypes: true });
    } catch {} // a folder that is not ours, or just removed
    for (const entry of entries) {
      if (entry.name.startsWith(".") || found.length >= MAX_SCANNED) continue;
      const name = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(name, found);
      else if (entry.isFile()) {
        const stat = fs.lstatSync(path.join(workDir, name), { throwIfNoEntry: false });
        if (stat) found.push({ path: name, size: stat.size, modifiedAt: stat.mtime.toISOString() });
      }
    }
    return found.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  /** What WorkMux gets: `files`, those a person changed first, and the newest `humanChangedAt`. */
  function forWorkMux() {
    const all = walk().map((file) => ({ ...file, humanChangedAt: human.get(file.path) }));
    const changed = all.filter((file) => file.humanChangedAt).sort((a, b) => b.humanChangedAt.localeCompare(a.humanChangedAt));
    const files = [];
    let bytes = 0;
    for (const file of [...changed, ...all.filter((f) => !f.humanChangedAt)].slice(0, MAX_FILES)) {
      bytes += Buffer.byteLength(JSON.stringify(file)) + 1;
      if (bytes > MAX_BYTES) break;
      files.push(file);
    }
    return { files, humanChangedAt: files[0]?.humanChangedAt };
  }

  function changedByPerson(file) {
    human.set(path.relative(workDir, file), new Date().toISOString());
    try {
      replaceFile(stateFile, JSON.stringify({ humanChangedAt: Object.fromEntries(human) }, null, 2));
    } catch (err) {
      log(err.message);
    }
  }

  if (fs.existsSync(stateFile)) {
    try {
      for (const [name, time] of Object.entries(JSON.parse(fs.readFileSync(stateFile, "utf8")).humanChangedAt)) human.set(name, new Date(time).toISOString());
    } catch (err) {
      log(`ignoring what is broken in ${stateFile}: ${err.message}`);
    }
  }

  return { workDir, resolveInWork, existingFile, freeFile, walk, forWorkMux, changedByPerson };
}
