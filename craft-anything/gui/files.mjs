// GENERATED from craft-common/gui/files.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The files in /work for WorkMux, and which of them a person changed in the window.
//
// The application saves files the same way for a person and for the agent, so the author follows from the time: a file
// written after a person's first input in the open window, outside every call of an agent, is the person's. Uploads
// belong to another user. The times are kept in a file in /work, so that they survive a restart of the plugin.

import fs from "node:fs";
import path from "node:path";

const STATE_FILE = ".workmux-window.json";
const FRESH_MS = 2_000; // a scan this old is good enough for the next answer
const WAIT_MS = 1_000; // an answer waits this long for a scan, then it has the previous one
const SETTLED_MS = 1_000; // a file still being written is judged once it rests
const CLOCK_MS = 10; // file times lag behind the clock by up to a tick
const MAX_SCANNED = 5_000;
const MAX_FILES = 200;
const MAX_BYTES = 200_000; // of all entries as JSON; WorkMux takes answers up to 256 kB

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Writes `file` whole or not at all. */
export function replaceFile(file, text) {
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

/** `file`, or the first of `name (2).ext`, `name (3).ext`… that does not exist, or that `isSame` accepts. */
export function freeFile(file, isSame = () => false) {
  const { dir, name, ext } = path.parse(file);
  let free = file;
  for (let n = 2; fs.lstatSync(free, { throwIfNoEntry: false }) && !isSame(free); n++) free = path.join(dir, `${name} (${n})${ext}`);
  return free;
}

export function createFiles({ workDir, log }) {
  const stateFile = path.join(workDir, STATE_FILE);
  const human = new Map(); // relative path -> ISO time of the person's last change
  const seen = new Map(); // relative path -> ctime the author was decided for
  const calls = new Set(); // { start, end } of the agents' calls since the last scan
  const outputs = new Set(); // relative paths that exports of agents write in the background
  let personSince = null; // first input of a person in the open window
  let current = []; // { path, size, modifiedAt }, newest first
  let scannedAt = 0;
  let scanning = null;

  function load() {
    if (!fs.existsSync(stateFile)) return;
    try {
      for (const [name, time] of Object.entries(JSON.parse(fs.readFileSync(stateFile, "utf8")).humanChangedAt)) {
        human.set(name, new Date(time).toISOString());
      }
    } catch (err) {
      log(`ignoring what is broken in ${stateFile}: ${err.message}`);
    }
  }

  function save() {
    try {
      replaceFile(stateFile, JSON.stringify({ humanChangedAt: Object.fromEntries(human) }, null, 2));
    } catch (err) {
      log(`cannot write ${stateFile}: ${err.message}`);
    }
  }

  // Regular files below `dir`; no symlinks, nothing hidden, no file of a switch in progress (documents.mjs).
  async function walk(dir, found) {
    const entries = await fs.promises.readdir(path.join(workDir, dir), { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.name.startsWith(".") || entry.name.includes(".workmux-")) return;
        const name = path.join(dir, entry.name);
        if (entry.isDirectory()) return walk(name, found);
        if (!entry.isFile() || found.size >= MAX_SCANNED) return;
        found.set(name, null);
        const stat = await fs.promises.lstat(path.join(workDir, name)).catch(() => null);
        if (stat?.isFile()) found.set(name, stat);
        else found.delete(name);
      }),
    );
  }

  const isOutput = (name) => [...outputs].some((output) => name === output || name.startsWith(`${output}/`));

  function byPerson(name, { ctimeMs, uid }) {
    if (personSince === null || ctimeMs < personSince || uid !== process.getuid() || isOutput(name)) return false;
    return ![...calls].some(({ start, end }) => ctimeMs >= start - CLOCK_MS && ctimeMs <= end);
  }

  async function scanOnce(final) {
    const start = Date.now();
    const found = new Map();
    await walk("", found);
    let changed = false;
    for (const [name, stat] of found) {
      if (seen.get(name) === stat.ctimeMs || (!final && start - stat.ctimeMs < SETTLED_MS)) continue;
      seen.set(name, stat.ctimeMs);
      if (!byPerson(name, stat)) continue;
      human.set(name, stat.ctime.toISOString());
      changed = true;
    }
    for (const name of seen.keys()) if (!found.has(name)) seen.delete(name);
    for (const name of human.keys()) {
      if (!found.has(name) && !fs.existsSync(path.join(workDir, name))) changed = human.delete(name);
    }
    for (const call of calls) if (call.end < start - SETTLED_MS) calls.delete(call);
    current = [...found]
      .sort(([, a], [, b]) => b.mtimeMs - a.mtimeMs)
      .map(([name, stat]) => ({ path: name, size: stat.size, modifiedAt: stat.mtime.toISOString() }));
    scannedAt = Date.now();
    if (changed) save();
  }

  function scan() {
    scanning ??= scanOnce(false).finally(() => (scanning = null));
    return scanning;
  }

  // Those a person changed come first, so that the newest change is always among them.
  function listed() {
    const all = current.map((file) => ({ ...file, humanChangedAt: human.get(file.path) }));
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

  load();
  return {
    scan,
    /** What WorkMux gets: `files` and the newest `humanChangedAt`. */
    async list() {
      if (Date.now() - scannedAt > FRESH_MS) await Promise.race([scan(), delay(WAIT_MS)]);
      return listed();
    },
    /** A person gave input in the open window. */
    personInput() {
      personSince ??= Date.now();
    },
    /** The window ends: what was written until now is judged, later changes are the plugin's own or the agent's. */
    async personLeft() {
      await scanning;
      if (personSince !== null) await scanOnce(true);
      personSince = null;
    },
    /** An agent's call begins; returns what ends it. */
    agentCall() {
      const call = { start: Date.now(), end: Infinity };
      calls.add(call);
      return () => (call.end = Date.now());
    },
    /** An export of an agent goes on writing `file` after the call. */
    agentOutput: (file) => outputs.add(path.relative(workDir, path.resolve(workDir, file))),
    /** `file` holds work of a person although an agent or the plugin wrote it, if that happened since `start`. */
    savedForPerson(file, start) {
      const name = path.relative(workDir, file);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (name.startsWith("..") || !stat?.isFile() || stat.ctimeMs < start - CLOCK_MS) return;
      seen.set(name, stat.ctimeMs);
      human.set(name, stat.ctime.toISOString());
      save();
    },
  };
}
