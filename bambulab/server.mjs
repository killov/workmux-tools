// WorkMux plugin: OrcaSlicer CLI and Bambu Lab LAN printing behind a streamable HTTP MCP endpoint.
//
// Tools:
//   slice           a model in /work -> .gcode.3mf for a Bambu Lab printer (OrcaSlicer CLI, Bambu system profiles)
//   printer_status  state, temperatures, AMS trays, the running job (MQTT report)
//   print           upload a .gcode.3mf over FTPS and start it (needs confirm: true)
//   print_control   pause / resume / stop the running job
//   print_status    progress, remaining time, HMS errors translated to text
//
// The printer is reached in LAN mode only: FTPS with implicit TLS on 990 and MQTT over TLS on 8883, user bblp,
// password = the access code from BAMBU_ACCESS_CODE. The access code is never logged or returned.

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { Client as FtpClient } from "basic-ftp";
import { unzipSync, zipSync } from "fflate";
import mqtt from "mqtt";

// ---------------------------------------------------------------------------------------------
// Configuration

const env = process.env;
const WORK_DIR = path.resolve(env.WORK_DIR || "/work");
const ORCA_BIN = env.ORCA_BIN || "orca-slicer";
const ORCA_DIR = path.resolve(env.ORCA_DIR || "/opt/orca");
const HOST = env.HOST || "0.0.0.0";
const PORT = Number(env.PORT || 8080);
const MCP_PATH = env.MCP_PATH || "/mcp";
const VERSION = "1.0.0";
const SLICE_TIMEOUT_S = Number(env.SLICE_TIMEOUT_SECONDS || 600);
const PROFILE_TIMEOUT_S = 60;
const STDERR_LIMIT = 16 * 1024;
const SESSION_IDLE_MS = Number(env.SESSION_IDLE_MINUTES || 60) * 60_000;
const MAX_SESSIONS = Number(env.MAX_SESSIONS || 16);
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const MQTT_PORT = Number(env.BAMBU_MQTT_PORT || 8883);
const FTPS_PORT = Number(env.BAMBU_FTPS_PORT || 990);
const PROBE_TIMEOUT_MS = 5_000;
const REPORT_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 15_000;
const FTP_TIMEOUT_MS = 30_000;

const MODEL_EXTENSIONS = [".stl", ".3mf", ".step", ".stp", ".obj"];
const NOZZLES = ["0.2", "0.4", "0.6", "0.8"];
const DEFAULT_MODEL = "X1 Carbon";
// Short names people use for the printers whose profile name differs (the rest match after normalizing).
const MODEL_ALIASES = { x1c: "X1 Carbon", a1m: "A1 mini", h2dp: "H2D Pro" };
const SUPPORTS = { none: null, normal: "normal(auto)", tree: "tree(auto)" };
const BRIMS = { auto: "auto_brim", none: "no_brim", outer: "outer_only" };
const BED_TYPES = { textured_pei: "Textured PEI Plate", cool: "Cool Plate", engineering: "Engineering Plate", high_temp: "High Temp Plate", supertack: "Supertack Plate" };
// Orca refuses user presets without a parseable version; any valid one is accepted.
const PRESET_VERSION = "1.0.0.0";

const log = (...args) => console.error(new Date().toISOString(), ...args);

// ---------------------------------------------------------------------------------------------
// Paths

class ToolError extends Error {}

function isInside(dir, p) {
  const rel = path.relative(dir, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveInWork(value, what) {
  if (typeof value !== "string" || value.trim() === "") throw new ToolError(`${what} needs a path inside ${WORK_DIR}`);
  const abs = path.resolve(WORK_DIR, value);
  if (!isInside(WORK_DIR, abs)) throw new ToolError(`${what} ${JSON.stringify(value)} is outside ${WORK_DIR}; files must be in ${WORK_DIR} (upload them there first, download results from there)`);
  let probe = abs;
  while (!fs.existsSync(probe) && probe !== WORK_DIR) probe = path.dirname(probe);
  let real = probe;
  try {
    real = fs.realpathSync(probe);
  } catch {}
  if (!isInside(fs.realpathSync(WORK_DIR), real)) throw new ToolError(`${what} ${JSON.stringify(value)} leads outside ${WORK_DIR} through a symlink`);
  return abs;
}

function existingFile(value, what) {
  const abs = resolveInWork(value, what);
  if (!fs.existsSync(abs)) throw new ToolError(`${what} ${abs} does not exist; upload the file to ${WORK_DIR} first (plugin_upload_file)`);
  if (!fs.statSync(abs).isFile()) throw new ToolError(`${what} ${abs} is not a file`);
  return abs;
}

const stripExt = (p) => p.replace(/(\.gcode)?\.[^./]+$/i, "");

// ---------------------------------------------------------------------------------------------
// OrcaSlicer

const running = new Set(); // kill functions of the OrcaSlicer runs in progress

// Runs OrcaSlicer in its own process group: the wrapper starts Xvfb next to it and a timeout has to end both.
function runOrca(args, { cwd, timeoutS, signal }) {
  return new Promise((resolve) => {
    const child = spawn(ORCA_BIN, args, {
      cwd,
      env: { PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin", HOME: os.homedir(), TMPDIR: os.tmpdir() },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let output = "";
    let timedOut = false;
    let spawnError = null;
    const collect = (c) => {
      output += c.toString("utf8");
      if (output.length > STDERR_LIMIT * 4) output = output.slice(-STDERR_LIMIT * 2);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }, 3000).unref();
    };
    running.add(kill);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutS * 1000);
    signal?.addEventListener("abort", kill);
    child.on("error", (err) => (spawnError = err));
    child.on("close", (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      running.delete(kill);
      resolve({ code, sig, timedOut, spawnError, output });
    });
  });
}

// A throwaway Orca data dir outside /work: the Bambu system profiles linked in, our presets as user presets.
// Orca's CLI resolves `inherits` of a user preset only when the preset file is part of the loaded data dir.
function newRun() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-"));
  const data = path.join(dir, "data");
  const system = path.join(data, "system");
  fs.mkdirSync(system, { recursive: true });
  for (const name of ["BBL", "BBL.opc", "OrcaFilamentLibrary.opc"]) fs.symlinkSync(path.join(ORCA_DIR, "resources", "profiles", name), path.join(system, name));
  const preset = (type, name, inherits, overrides = {}) => {
    const file = path.join(data, "user", "default", type, `${name}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ type, name, inherits, from: "User", version: PRESET_VERSION, ...overrides }));
    return file;
  };
  return { dir, data, preset, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function readResult(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"));
  } catch {
    return null;
  }
}

function orcaFailure(r, dir, what, timeoutS) {
  if (r.spawnError) return `Cannot start OrcaSlicer (${ORCA_BIN}): ${r.spawnError.message}`;
  if (r.timedOut) return `${what} did not finish within ${timeoutS} s and was stopped. Simplify the model or slice fewer copies.`;
  const result = readResult(dir);
  const tail = r.output
    .split("\n")
    .filter((l) => l.trim() && !/^orientation:|^best:|XDG_RUNTIME_DIR/.test(l))
    .slice(-8)
    .join("\n");
  return [`${what} failed (exit code ${r.code ?? r.sig}).`, result?.error_string && `OrcaSlicer: ${result.error_string}`, tail && `Last output:\n${tail}`].filter(Boolean).join("\n");
}

// Names of the Bambu system presets, read once per container from Orca's debug log (its CLI cannot list them).
let profilesPromise = null;
function loadProfiles(signal) {
  profilesPromise ??= (async () => {
    const run = newRun();
    try {
      const logFile = path.join(run.dir, "profiles.log");
      const machine = run.preset("machine", "workmux machine", `Bambu Lab ${DEFAULT_MODEL} 0.4 nozzle`);
      const r = await runOrca(["--datadir", run.data, "--debug", "4", "--logfile", logFile, "--load-settings", machine, "--export-settings", path.join(run.dir, "settings.json")], { cwd: run.dir, timeoutS: PROFILE_TIMEOUT_S, signal });
      const index = { machine: new Set(), process: new Set(), filament: new Set() };
      const text = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
      for (const m of text.matchAll(/commit_vendor_preset, got preset (.+?), filament_id [^,]*, from .*\/system\/[^/]+\/(machine|process|filament)\//g)) index[m[2]].add(m[1]);
      if (!index.machine.size) throw new ToolError(`Cannot read the Bambu Lab profiles of OrcaSlicer. ${orcaFailure(r, run.dir, "Loading the profiles", PROFILE_TIMEOUT_S)}`);
      return index;
    } finally {
      run.remove();
    }
  })();
  profilesPromise.catch(() => (profilesPromise = null));
  return profilesPromise;
}

const modelKey = (s) => s.toLowerCase().replace(/^bambu ?lab/, "").replace(/[\s_-]+/g, "");

function resolveModel(value, profiles) {
  const models = [...new Set([...profiles.machine].map((n) => n.match(/^Bambu Lab (.+) \d\.\d nozzle$/)?.[1]).filter(Boolean))].sort();
  const wanted = MODEL_ALIASES[modelKey(value)] ?? value;
  const model = models.find((m) => modelKey(m) === modelKey(wanted));
  if (!model) throw new ToolError(`Unknown printer_model ${JSON.stringify(value)}. Bambu Lab models: ${models.join(", ")} (short names X1C, A1M, H2DP work too).`);
  return model;
}

// The flattened config of a system preset chain, as Orca resolves it.
async function exportSettings(run, settingsFile, signal) {
  const out = path.join(run.dir, "settings.json");
  fs.rmSync(out, { force: true });
  const r = await runOrca(["--datadir", run.data, "--load-settings", settingsFile, "--export-settings", out], { cwd: run.dir, timeoutS: PROFILE_TIMEOUT_S, signal });
  if (r.code !== 0 || !fs.existsSync(out)) throw new ToolError(orcaFailure(r, run.dir, "Resolving the printer profile", PROFILE_TIMEOUT_S));
  return JSON.parse(fs.readFileSync(out, "utf8"));
}

const presetSuffix = (name) => name.slice(name.indexOf(" @BBL ") + 1);

// Process preset of this printer and nozzle with the nearest layer height; the exact height is set as an override.
function pickProcess(machine, layerHeight, profiles) {
  const fallback = machine.default_print_profile;
  if (layerHeight === undefined) return fallback;
  const suffix = presetSuffix(fallback);
  const candidates = [...profiles.process].filter((n) => n.endsWith(` ${suffix}`) && /^\d\.\d+mm /.test(n));
  const rank = (n) => [Math.abs(parseFloat(n) - layerHeight), n === fallback ? 0 : /Standard/.test(n) ? 1 : 2];
  candidates.sort((a, b) => {
    const [da, pa] = rank(a);
    const [db, pb] = rank(b);
    return da - db || pa - pb || a.localeCompare(b);
  });
  return candidates[0] || fallback;
}

function pickFilament(machine, value, profiles) {
  const fallback = [].concat(machine.default_filament_profile)[0];
  if (!value) return fallback;
  const byLower = new Map([...profiles.filament].map((n) => [n.toLowerCase(), n]));
  if (value.includes("@")) {
    const exact = byLower.get(value.toLowerCase());
    if (exact) return exact;
  }
  // "Bambu PLA Basic @BBL X1C 0.2 nozzle": prefer the nozzle variant, then the printer's base preset.
  const suffix = presetSuffix(fallback);
  const suffixes = [suffix, suffix.replace(/ \d\.\d nozzle$/, "")];
  const base = value.replace(/ @.*$/, "").trim();
  for (const s of suffixes) {
    const hit = byLower.get(`${base} ${s}`.toLowerCase());
    if (hit) return hit;
  }
  const valid = [...new Set([...profiles.filament].filter((n) => suffixes.some((s) => n.endsWith(` ${s}`))).map((n) => n.replace(/ @BBL .*$/, "")))].sort();
  throw new ToolError(`No filament profile ${JSON.stringify(value)} for this printer and nozzle. Filaments: ${valid.join(", ")}`);
}

function parseSliceInfo(xml) {
  const plates = [];
  for (const block of xml.match(/<plate>[\s\S]*?<\/plate>/g) || []) {
    const meta = (key) => block.match(new RegExp(`<metadata key="${key}" value="([^"]*)"`))?.[1];
    let usedM = 0;
    let usedG = 0;
    const filaments = [];
    for (const f of block.matchAll(/<filament ([^>]*)\/>/g)) {
      const attr = (k) => f[1].match(new RegExp(`\\b${k}="([^"]*)"`))?.[1];
      usedM += Number(attr("used_m") || 0);
      usedG += Number(attr("used_g") || 0);
      filaments.push({ id: Number(attr("id")), type: attr("type"), color: attr("color"), used_g: Number(attr("used_g") || 0) });
    }
    plates.push({ plate: Number(meta("index")), estimated_time_s: Number(meta("prediction") || 0), filament_g: Number(meta("weight") || usedG), filament_m: Math.round(usedM * 100) / 100, filaments });
  }
  return plates;
}

const hhmm = (s) => `${Math.floor(s / 3600)}:${String(Math.round((s % 3600) / 60)).padStart(2, "0")}`;

// The entries of a .gcode.3mf; only the small metadata and the plate previews are decompressed.
function open3mf(file) {
  const names = [];
  try {
    const entries = unzipSync(fs.readFileSync(file), {
      filter: (f) => {
        names.push(f.name);
        return f.name === "Metadata/slice_info.config" || /^Metadata\/plate_\d+\.png$/.test(f.name);
      },
    });
    return { names, entries };
  } catch (err) {
    throw new ToolError(`${file} is not a valid .gcode.3mf (zip): ${err.message}`);
  }
}

function setBedType(project, bedType) {
  const entries = unzipSync(fs.readFileSync(project));
  const name = "Metadata/project_settings.config";
  const settings = entries[name] ? JSON.parse(Buffer.from(entries[name]).toString("utf8")) : {};
  settings.curr_bed_type = bedType;
  entries[name] = Buffer.from(JSON.stringify(settings, null, 4));
  fs.writeFileSync(project, zipSync(entries));
}

async function slice(a, signal) {
  const input = existingFile(a.path, "path");
  const ext = path.extname(input).toLowerCase();
  if (!MODEL_EXTENSIONS.includes(ext)) throw new ToolError(`path must be a model file (${MODEL_EXTENSIONS.join(", ")}), got ${path.basename(input)}`);
  if (fs.statSync(input).size === 0) throw new ToolError(`${input} is empty`);
  const output = a.output ? resolveInWork(a.output, "output") : `${stripExt(input)}.gcode.3mf`;
  if (!output.toLowerCase().endsWith(".3mf")) throw new ToolError("output must end with .gcode.3mf");
  if (output === input) throw new ToolError(`output would overwrite the model ${input}; pass another output`);
  fs.mkdirSync(path.dirname(output), { recursive: true });

  const nozzle = a.nozzle === undefined ? "0.4" : Number(a.nozzle).toFixed(1);
  if (!NOZZLES.includes(nozzle)) throw new ToolError(`nozzle must be one of ${NOZZLES.join(", ")} (mm)`);
  const layerHeight = a.layer_height === undefined ? undefined : Number(a.layer_height);
  if (layerHeight !== undefined && !(layerHeight >= 0.04 && layerHeight <= Number(nozzle) * 0.8)) throw new ToolError(`layer_height must be between 0.04 and ${(Number(nozzle) * 0.8).toFixed(2)} mm for a ${nozzle} mm nozzle`);
  if (a.infill !== undefined && !(Number(a.infill) >= 0 && Number(a.infill) <= 100)) throw new ToolError("infill must be a percentage from 0 to 100");
  const copies = a.copies === undefined ? 1 : Number(a.copies);
  if (!Number.isInteger(copies) || copies < 1 || copies > 50) throw new ToolError("copies must be a whole number from 1 to 50");
  for (const [key, map] of [["supports", SUPPORTS], ["brim", BRIMS], ["bed_type", BED_TYPES]]) {
    if (a[key] !== undefined && !(a[key] in map)) throw new ToolError(`${key} must be one of ${Object.keys(map).join(", ")}`);
  }

  const profiles = await loadProfiles(signal);
  const model = resolveModel(a.printer_model || env.BAMBU_PRINTER_MODEL || DEFAULT_MODEL, profiles);
  const machineName = `Bambu Lab ${model} ${nozzle} nozzle`;
  if (!profiles.machine.has(machineName)) throw new ToolError(`OrcaSlicer has no profile ${machineName}; nozzles: ${NOZZLES.filter((n) => profiles.machine.has(`Bambu Lab ${model} ${n} nozzle`)).join(", ")}`);

  const run = newRun();
  try {
    const machineFile = run.preset("machine", "workmux machine", machineName);
    const machine = await exportSettings(run, machineFile, signal);
    const processName = pickProcess(machine, layerHeight, profiles);
    const filamentName = pickFilament(machine, a.filament, profiles);

    const overrides = {};
    if (layerHeight !== undefined) overrides.layer_height = String(layerHeight);
    if (a.infill !== undefined) overrides.sparse_infill_density = `${Number(a.infill)}%`;
    if (a.supports !== undefined) {
      overrides.enable_support = SUPPORTS[a.supports] ? "1" : "0";
      if (SUPPORTS[a.supports]) overrides.support_type = SUPPORTS[a.supports];
    }
    if (a.brim !== undefined) overrides.brim_type = BRIMS[a.brim];
    const processFile = run.preset("process", "workmux process", processName, overrides);
    const filamentFile = run.preset("filament", "workmux filament", filamentName);
    const presets = ["--datadir", run.data, "--load-settings", `${machineFile};${processFile}`, "--load-filaments", filamentFile];
    const what = `Slicing ${path.basename(input)}`;

    // Orca's CLI takes the build plate (and so the bed temperature) only from a project 3MF, never from a preset:
    // place the copies into a project first, set its plate type, then slice that project.
    const project = path.join(run.dir, "project.3mf");
    const placed = await runOrca([...presets, "--arrange", "1", ...(a.auto_orient === false ? [] : ["--orient", "1"]), "--export-3mf", project, ...Array(copies).fill(input)], { cwd: run.dir, timeoutS: SLICE_TIMEOUT_S, signal });
    if (placed.code !== 0 || !fs.existsSync(project)) throw new ToolError(orcaFailure(placed, run.dir, what, SLICE_TIMEOUT_S));
    setBedType(project, BED_TYPES[a.bed_type || "textured_pei"]);

    fs.rmSync(output, { force: true });
    const r = await runOrca([...presets, "--slice", "0", "--export-3mf", output, project], { cwd: run.dir, timeoutS: SLICE_TIMEOUT_S, signal });
    if (r.code !== 0 || !fs.existsSync(output)) {
      const corners = [].concat(machine.printable_area || []).map((p) => p.split("x").map(Number));
      const volume = corners.length ? `\nBuild volume of the ${model}: ${Math.max(...corners.map((c) => c[0]))} × ${Math.max(...corners.map((c) => c[1]))} × ${machine.printable_height} mm.` : "";
      throw new ToolError(orcaFailure(r, run.dir, what, SLICE_TIMEOUT_S) + volume);
    }

    const { names, entries } = open3mf(output);
    const info = entries["Metadata/slice_info.config"];
    const plates = info ? parseSliceInfo(Buffer.from(info).toString("utf8")) : [];
    if (!plates.length) throw new ToolError(`OrcaSlicer wrote ${output} without slice information (Metadata/slice_info.config).`);
    const warnings = [];
    for (const p of plates) {
      p.gcode = `Metadata/plate_${p.plate}.gcode`;
      if (!names.includes(p.gcode)) throw new ToolError(`OrcaSlicer wrote ${output} without ${p.gcode}; the plate was not sliced.`);
      const png = entries[`Metadata/plate_${p.plate}.png`];
      p.preview = null;
      if (png) {
        p.preview = `${stripExt(output)}.plate_${p.plate}.png`;
        fs.writeFileSync(p.preview, png);
      } else warnings.push(`No preview of plate ${p.plate}: OrcaSlicer rendered no thumbnail.`);
    }
    const total = plates.reduce((s, p) => s + p.estimated_time_s, 0);
    const result = {
      output,
      preview: plates[0].preview,
      printer_profile: machineName,
      process_profile: processName,
      filament_profile: filamentName,
      plates,
      estimated_time_s: total,
      estimated_time: hhmm(total),
      filament_g: Math.round(plates.reduce((s, p) => s + p.filament_g, 0) * 100) / 100,
      filament_m: Math.round(plates.reduce((s, p) => s + p.filament_m, 0) * 100) / 100,
      note: "Show the preview, time and grams to the user; download the file with plugin_download_file. print sends it to the printer.",
    };
    if (plates.length > 1) warnings.push(`The models did not fit on one plate: ${plates.length} plates. print starts one plate at a time (plate argument).`);
    if (warnings.length) result.warnings = warnings;
    return result;
  } finally {
    run.remove();
  }
}

// ---------------------------------------------------------------------------------------------
// Printer connection

const SETUP_TEXT = [
  "Set it up once:",
  "1. On the printer's screen turn on LAN Only mode and Developer Mode (firmware from 2025 lets third-party tools control the printer only with both on). X1/P1/H2 series: Settings → Network / WLAN; A1 series: Settings → LAN Only.",
  "2. Note the IP address (network settings), the serial number (Settings → Device) and the access code (shown next to LAN Only; it changes when LAN Only is switched).",
  "3. In WorkMux set the secrets BAMBU_PRINTER_IP, BAMBU_SERIAL and BAMBU_ACCESS_CODE (Project settings → Plugins → Bambu Lab) and, optionally, BAMBU_PRINTER_MODEL.",
  "4. The plugin must run on a Docker host in the same network as the printer: pin the plugin to that host in the project's plugin settings. A DHCP reservation keeps the printer's IP from changing.",
].join("\n");

function printerConfig() {
  const missing = ["BAMBU_PRINTER_IP", "BAMBU_SERIAL", "BAMBU_ACCESS_CODE"].filter((k) => !env[k]?.trim());
  if (missing.length) throw new ToolError(`The printer is not configured: ${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not set. Slicing works without it.\n${SETUP_TEXT}`);
  return { ip: env.BAMBU_PRINTER_IP.trim(), serial: env.BAMBU_SERIAL.trim().toUpperCase(), code: env.BAMBU_ACCESS_CODE.trim() };
}

function scrub(text, cfg) {
  return cfg?.code && cfg.code.length >= 4 ? String(text).split(cfg.code).join("[access code]") : String(text);
}

const DEV_MODE_TEXT =
  "Check on the printer's screen that LAN Only mode and Developer Mode are both on: firmware from 2025 accepts commands from third-party tools only then (it may still send status without them).";

const ACCESS_CODE_TEXT = (cfg, via) =>
  `The printer at ${cfg.ip} refused the access code (${via}). Read the current access code on the printer's screen (next to LAN Only; it changes whenever LAN Only is switched) and update the secret BAMBU_ACCESS_CODE in WorkMux. ${DEV_MODE_TEXT}`;

function unreachableText(cfg, port, reason) {
  return [
    `Cannot reach the printer at ${cfg.ip}:${port} (${reason}).`,
    "Check that:",
    "- the printer is switched on and connected to the network,",
    `- ${cfg.ip} is still its IP address (Settings → Network / WLAN on the printer; a DHCP reservation keeps it fixed),`,
    "- this plugin runs on a Docker host in the same network as the printer (pin the plugin to that host in the project's plugin settings),",
    "- LAN Only mode and Developer Mode are on (port 8883 = MQTT, 990 = FTPS file upload).",
  ].join("\n");
}

// A quick TCP check so an unreachable printer fails within seconds, not after a library timeout.
function probe(cfg, port, signal) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: cfg.ip, port, timeout: PROBE_TIMEOUT_MS });
    const fail = (reason) => {
      socket.destroy();
      signal?.removeEventListener("abort", onAbort);
      reject(new ToolError(unreachableText(cfg, port, reason)));
    };
    const onAbort = () => fail("cancelled");
    signal?.addEventListener("abort", onAbort);
    socket.once("connect", () => {
      socket.destroy();
      signal?.removeEventListener("abort", onAbort);
      resolve();
    });
    socket.once("timeout", () => fail(`no answer within ${PROBE_TIMEOUT_MS / 1000} s`));
    socket.once("error", (err) => fail({ ECONNREFUSED: "connection refused", EHOSTUNREACH: "host unreachable", ENETUNREACH: "network unreachable", ENOTFOUND: "unknown host" }[err.code] || err.code || err.message));
  });
}

const openClients = new Set();

class PrinterSession {
  constructor(cfg, client) {
    this.cfg = cfg;
    this.client = client;
    this.print = {};
    this.info = null;
    this.waiters = new Set();
    this.closed = false;
    client.on("message", (_topic, payload) => {
      let msg;
      try {
        msg = JSON.parse(payload.toString("utf8"));
      } catch {
        return;
      }
      if (msg.print?.command === "push_status") Object.assign(this.print, msg.print);
      if (msg.info?.command === "get_version") this.info = msg.info;
      for (const w of this.waiters) w(msg);
    });
    client.on("close", () => {
      this.closed = true;
      for (const w of this.waiters) w(null);
    });
  }

  send(payload) {
    this.client.publish(`device/${this.cfg.serial}/request`, JSON.stringify(payload));
  }

  // Resolves with the first value `test` returns for an incoming message (or for the merged state), null on timeout.
  waitFor(test, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      const done = (value, err) => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(value);
      };
      const waiter = (msg) => {
        if (msg === null) return done(undefined, new ToolError(`The printer at ${this.cfg.ip} closed the MQTT connection. Check that BAMBU_SERIAL is the serial number of this printer (Settings → Device); a wrong one makes the printer drop the connection. ${DEV_MODE_TEXT}`));
        const value = test(msg);
        if (value) done(value);
      };
      const onAbort = () => done(undefined, new ToolError("cancelled"));
      const timer = setTimeout(() => done(null), timeoutMs);
      if (this.closed) return waiter(null);
      signal?.addEventListener("abort", onAbort);
      this.waiters.add(waiter);
    });
  }

  async status(signal) {
    const seq = String(Date.now());
    this.send({ pushing: { sequence_id: seq, command: "pushall" } });
    this.send({ info: { sequence_id: seq, command: "get_version" } });
    const report = await this.waitFor((m) => m.print?.command === "push_status" && m.print.gcode_state !== undefined, REPORT_TIMEOUT_MS, signal);
    if (!report)
      throw new ToolError(
        `Connected to the printer at ${this.cfg.ip}, but it sent no status report within ${REPORT_TIMEOUT_MS / 1000} s. Check that BAMBU_SERIAL is this printer's serial number (Settings → Device). ${DEV_MODE_TEXT}`,
      );
    if (!this.info) await this.waitFor((m) => m.info?.command === "get_version", 1500, signal);
    return this.print;
  }

  // Sends a print command and waits for its echo (result) or for the state it should lead to.
  async command(payload, expectStates, signal) {
    const seq = String(Date.now());
    payload.print.sequence_id = seq;
    this.send(payload);
    const outcome = await this.waitFor(
      (m) => {
        if (m.print?.command === payload.print.command && String(m.print.sequence_id) === seq && m.print.result) return { result: String(m.print.result).toLowerCase(), reason: m.print.reason || m.print.err_code };
        if (expectStates.includes(this.print.gcode_state)) return { result: "success" };
        return null;
      },
      COMMAND_TIMEOUT_MS,
      signal,
    );
    if (!outcome) throw new ToolError(`The printer did not confirm "${payload.print.command}" within ${COMMAND_TIMEOUT_MS / 1000} s (state ${this.print.gcode_state || "unknown"}). ${DEV_MODE_TEXT}`);
    if (outcome.result !== "success") throw new ToolError(`The printer rejected "${payload.print.command}" (result ${outcome.result}${outcome.reason ? `, reason ${outcome.reason}` : ""}). ${DEV_MODE_TEXT}`);
  }
}

// One MQTT connection per tool call: connect, subscribe to the report topic, run fn, disconnect.
async function withPrinter(fn, signal) {
  const cfg = printerConfig();
  await probe(cfg, MQTT_PORT, signal);
  const client = mqtt.connect({
    host: cfg.ip,
    port: MQTT_PORT,
    protocol: "mqtts",
    protocolVersion: 4,
    username: "bblp",
    password: cfg.code,
    clientId: `workmux-${randomUUID().slice(0, 8)}`,
    // The printer's certificate is self-signed by Bambu Lab; only this connection skips verification.
    rejectUnauthorized: false,
    connectTimeout: REPORT_TIMEOUT_MS,
    reconnectPeriod: 0,
  });
  openClients.add(client);
  try {
    await new Promise((resolve, reject) => {
      const onAbort = () => reject(new ToolError("cancelled"));
      signal?.addEventListener("abort", onAbort, { once: true });
      client.once("connect", resolve);
      // `on`, not `once`: a later error without a listener would crash the process.
      client.on("error", (err) => {
        if (err.code === 4 || err.code === 5) reject(new ToolError(ACCESS_CODE_TEXT(cfg, `MQTT: ${err.message}`)));
        else reject(new ToolError(scrub(`MQTT connection to ${cfg.ip}:${MQTT_PORT} failed: ${err.message}. ${DEV_MODE_TEXT}`, cfg)));
      });
      client.once("close", () => reject(new ToolError(`The printer at ${cfg.ip}:${MQTT_PORT} closed the MQTT connection during login. ${DEV_MODE_TEXT}`)));
    });
    const session = new PrinterSession(cfg, client);
    await client.subscribeAsync(`device/${cfg.serial}/report`);
    return await fn(session, cfg);
  } finally {
    openClients.delete(client);
    client.end(true);
  }
}

// Upload over FTPS with implicit TLS; the printer's FTP server needs TLS session reuse on the data channel (basic-ftp does it).
async function upload(cfg, file, remote, signal) {
  await probe(cfg, FTPS_PORT, signal);
  const ftp = new FtpClient(FTP_TIMEOUT_MS);
  openClients.add(ftp);
  const onAbort = () => ftp.close();
  signal?.addEventListener("abort", onAbort);
  try {
    await ftp.access({ host: cfg.ip, port: FTPS_PORT, user: "bblp", password: cfg.code, secure: "implicit", secureOptions: { rejectUnauthorized: false } });
    await ftp.uploadFrom(file, remote);
  } catch (err) {
    if (err.code === 530) throw new ToolError(ACCESS_CODE_TEXT(cfg, `FTPS: ${err.message}`));
    if (err.code === 550 || err.code === 552 || err.code === 553) throw new ToolError(scrub(`The printer refused to store ${remote} (${err.message}). Check that a storage card is inserted, not full and not write-protected.`, cfg));
    throw new ToolError(scrub(`Upload to ${cfg.ip}:${FTPS_PORT} failed: ${err.message}. ${DEV_MODE_TEXT}`, cfg));
  } finally {
    signal?.removeEventListener("abort", onAbort);
    openClients.delete(ftp);
    ftp.close();
  }
}

// The printer reads the uploaded file from its storage card; one place to change if a model needs another URL.
const projectUrl = (remote) => `file:///sdcard/${remote}`;

// ---------------------------------------------------------------------------------------------
// Printer reports

let hmsTables = null;
function hmsText(ecode, kind, serial) {
  if (!hmsTables) {
    hmsTables = [];
    const dir = path.join(ORCA_DIR, "resources", "hms");
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^hms_en_\w+\.json$/.test(n)) : []) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).data;
        hmsTables.push({ device: f.slice(7, -5), hms: new Map(data.device_hms.en.map((e) => [e.ecode, e.intro])), error: new Map(data.device_error.en.map((e) => [e.ecode, e.intro])) });
      } catch (err) {
        log(`cannot read ${f}: ${err.message}`);
      }
    }
  }
  // The tables are per printer family (first three characters of the serial); others fall back to any table.
  const ordered = [...hmsTables].sort((a, b) => (b.device === serial.slice(0, 3)) - (a.device === serial.slice(0, 3)));
  for (const t of ordered) {
    const text = t[kind].get(ecode);
    if (text) return text;
  }
  return null;
}

const hex8 = (n) => (Number(n) >>> 0).toString(16).toUpperCase().padStart(8, "0");

function hmsList(print, cfg) {
  return (print.hms || []).map((h) => {
    const ecode = hex8(h.attr) + hex8(h.code);
    const code = ecode.match(/.{4}/g).join("_");
    return { code: `HMS_${code}`, text: hmsText(ecode, "hms", cfg.serial) || "Unknown HMS code, see the wiki link.", url: `https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/${code}` };
  });
}

function printError(print, cfg) {
  if (!print.print_error) return null;
  const ecode = hex8(print.print_error);
  return { code: `${ecode.slice(0, 4)}_${ecode.slice(4)}`, text: hmsText(ecode, "error", cfg.serial) || "Unknown error code, see the printer's screen." };
}

const temp = (v, target) => (v === undefined ? undefined : target === undefined ? v : { current: v, target });

function job(print) {
  return {
    name: print.subtask_name || null,
    file: print.gcode_file || null,
    percent: print.mc_percent ?? null,
    remaining_min: print.mc_remaining_time ?? null,
    layer: print.layer_num ?? null,
    total_layers: print.total_layer_num ?? null,
  };
}

function tray(t) {
  if (!t || !t.tray_type) return { slot: Number(t?.id), empty: true };
  return { slot: Number(t.id), type: t.tray_type, name: t.tray_sub_brands || undefined, color: t.tray_color ? `#${t.tray_color.slice(0, 6)}` : undefined, remain_percent: t.remain >= 0 ? t.remain : undefined };
}

function amsList(print) {
  return (print.ams?.ams || []).map((u) => ({
    ams: Number(u.id),
    humidity: u.humidity ?? undefined,
    temperature: u.temp ?? undefined,
    // ams_mapping of print uses the global tray index: AMS unit * 4 + slot.
    trays: (u.tray || []).map((t) => ({ ...tray(t), ams_mapping_index: Number(u.id) * 4 + Number(t.id) })),
  }));
}

function printerStatus(print, info, cfg) {
  const firmware = info?.module?.find((m) => m.name === "ota")?.sw_ver;
  return {
    printer: cfg.ip,
    state: print.gcode_state,
    job: job(print),
    temperatures: {
      nozzle: temp(print.nozzle_temper, print.nozzle_target_temper),
      bed: temp(print.bed_temper, print.bed_target_temper),
      chamber: temp(print.chamber_temper),
    },
    ams: amsList(print),
    external_spool: print.vt_tray ? tray(print.vt_tray) : undefined,
    nozzle: print.nozzle_diameter ? { diameter: print.nozzle_diameter, type: print.nozzle_type } : undefined,
    wifi_signal: print.wifi_signal,
    firmware,
    error: printError(print, cfg),
    hms: hmsList(print, cfg),
  };
}

// ---------------------------------------------------------------------------------------------
// Printer tools

const CONFIRM_TEXT =
  "Not started: ask the user first. Printing uses filament and moves the machine; the build plate must be empty. Tell the user the file, plate, time, grams and AMS slot, and call print again with confirm: true only after they agree.";

async function startPrint(a, signal) {
  if (a.confirm !== true) throw new ToolError(CONFIRM_TEXT);
  const file = existingFile(a.path, "path");
  if (!file.toLowerCase().endsWith(".3mf")) throw new ToolError("path must be a .gcode.3mf from slice");
  const plate = a.plate === undefined ? 1 : Number(a.plate);
  if (!Number.isInteger(plate) || plate < 1) throw new ToolError("plate must be a whole number from 1");
  const { names } = open3mf(file);
  const gcode = `Metadata/plate_${plate}.gcode`;
  if (!names.includes(gcode)) {
    const sliced = names.filter((n) => /^Metadata\/plate_\d+\.gcode$/.test(n));
    throw new ToolError(sliced.length ? `${path.basename(file)} has no ${gcode}; sliced plates: ${sliced.map((n) => n.match(/\d+/)[0]).join(", ")}` : `${path.basename(file)} contains no G-code; slice the model first (slice) and print its .gcode.3mf.`);
  }
  const amsMapping = a.ams_mapping ?? [0];
  if (!Array.isArray(amsMapping) || amsMapping.some((n) => !Number.isInteger(n) || n < -1 || n > 254)) throw new ToolError("ams_mapping must be a list of tray indexes (AMS unit * 4 + slot, e.g. [0]; 254 = external spool)");

  const remote = path.basename(file).replace(/[^A-Za-z0-9._-]+/g, "_");
  const subtask = remote.replace(/(\.gcode)?\.3mf$/i, "");
  return withPrinter(async (session, cfg) => {
    const before = await session.status(signal);
    if (["RUNNING", "PREPARE", "PAUSE", "SLICING"].includes(before.gcode_state)) throw new ToolError(`The printer is busy (state ${before.gcode_state}, job ${before.subtask_name || "unknown"}). Wait for it to finish or stop it with print_control first.`);
    await upload(cfg, file, remote, signal);
    const useAms = a.use_ams !== false;
    const bedLeveling = a.bed_leveling !== false;
    await session.command(
      {
        print: {
          command: "project_file",
          param: gcode,
          project_id: "0",
          profile_id: "0",
          task_id: "0",
          subtask_id: "0",
          subtask_name: subtask,
          file: remote,
          url: projectUrl(remote),
          md5: "",
          bed_type: "auto",
          timelapse: a.timelapse === true,
          // Firmware versions differ in the spelling; the printer ignores the key it does not know.
          bed_leveling: bedLeveling,
          bed_levelling: bedLeveling,
          flow_cali: a.flow_cali === true,
          vibration_cali: true,
          layer_inspect: false,
          use_ams: useAms,
          ams_mapping: useAms ? amsMapping : [],
        },
      },
      ["PREPARE", "RUNNING", "SLICING"],
      signal,
    );
    return { started: true, printer: cfg.ip, file: remote, plate, use_ams: useAms, ams_mapping: useAms ? amsMapping : [], note: "Follow the progress with print_status." };
  }, signal);
}

const CONTROL = {
  pause: { from: ["RUNNING", "PREPARE"], to: ["PAUSE"] },
  resume: { from: ["PAUSE"], to: ["RUNNING", "PREPARE"] },
  stop: { from: ["RUNNING", "PREPARE", "PAUSE", "SLICING"], to: ["FINISH", "FAILED", "IDLE"] },
};

async function printControl(a, signal) {
  const action = a.action;
  if (!(action in CONTROL)) throw new ToolError(`action must be one of ${Object.keys(CONTROL).join(", ")}`);
  if (action === "stop" && a.confirm !== true) throw new ToolError("Not stopped: stopping ends the print for good. Ask the user and call again with confirm: true.");
  return withPrinter(async (session, cfg) => {
    const before = await session.status(signal);
    if (!CONTROL[action].from.includes(before.gcode_state)) throw new ToolError(`Cannot ${action}: the printer is in state ${before.gcode_state}${before.subtask_name ? ` (job ${before.subtask_name})` : ""}.`);
    await session.command({ print: { command: action, param: "" } }, CONTROL[action].to, signal);
    const state = (await session.waitFor(() => CONTROL[action].to.includes(session.print.gcode_state) && session.print.gcode_state, COMMAND_TIMEOUT_MS, signal)) || session.print.gcode_state;
    return { action, printer: cfg.ip, state, job: job(session.print) };
  }, signal);
}

// ---------------------------------------------------------------------------------------------
// MCP tools

const INSTRUCTIONS = [
  "Bambu Lab 3D printing: slice models with OrcaSlicer and print them on a Bambu Lab printer in the local network.",
  `Models are files in ${WORK_DIR} (STL, 3MF, STEP, OBJ): bring them in with plugin_upload_file; hand the .gcode.3mf and the preview PNG over with plugin_download_file.`,
  "slice works without a printer. printer_status, print, print_control and print_status need the secrets BAMBU_PRINTER_IP, BAMBU_SERIAL and BAMBU_ACCESS_CODE and the printer in LAN Only mode with Developer Mode on.",
  "Always ask the user before print (it uses filament and moves the machine; the plate must be empty) and pass confirm: true only after they agree.",
].join("\n");

const TOOLS = [
  {
    name: "slice",
    title: "Slice a model for a Bambu Lab printer",
    description:
      "Slice an STL/3MF/STEP/OBJ in /work with OrcaSlicer and Bambu Lab system profiles into a .gcode.3mf the printer can print. " +
      "Returns {output, preview (PNG of plate 1 or null), printer_profile, process_profile, filament_profile, plates, estimated_time_s, estimated_time (h:mm), filament_g, filament_m}. " +
      "The model is auto-oriented and arranged on the plate; copies are placed next to each other.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "Model file in /work (.stl, .3mf, .step/.stp, .obj)" },
        output: { type: "string", description: "Output .gcode.3mf in /work (default: next to the model, <name>.gcode.3mf)" },
        printer_model: { type: "string", description: "Printer model, e.g. X1C, X1E, P1S, P1P, P2S, A1, A1 mini, H2D, H2S (default: the BAMBU_PRINTER_MODEL secret, else X1C)" },
        nozzle: { type: "number", enum: [0.2, 0.4, 0.6, 0.8], description: "Nozzle diameter in mm (default 0.4)" },
        filament: { type: "string", description: 'Filament profile name without the printer suffix, e.g. "Bambu PLA Basic", "Bambu PETG HF", "Generic PLA" (default: the printer\'s default PLA)' },
        layer_height: { type: "number", minimum: 0.04, maximum: 0.64, description: "Layer height in mm (default from the profile, 0.2 for a 0.4 nozzle)" },
        infill: { type: "number", minimum: 0, maximum: 100, description: "Sparse infill density in % (default from the profile, 15)" },
        supports: { type: "string", enum: Object.keys(SUPPORTS), description: "Supports (default none)" },
        brim: { type: "string", enum: Object.keys(BRIMS), description: "Brim (default auto)" },
        bed_type: { type: "string", enum: Object.keys(BED_TYPES), description: "Build plate on the printer; sets the bed temperature (default textured_pei)" },
        copies: { type: "integer", minimum: 1, maximum: 50, description: "Number of copies on the plate (default 1)" },
        auto_orient: { type: "boolean", description: "Rotate the model to its best printing orientation (default true)" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "printer_status",
    title: "Printer status",
    description: "State of the Bambu Lab printer over MQTT: gcode_state, temperatures, AMS trays (type, color, remaining %, ams_mapping_index for print), external spool, the running job and %, Wi-Fi signal, firmware, errors.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "print",
    title: "Send a sliced file to the printer and start it",
    description:
      "Upload a .gcode.3mf from slice to the printer (FTPS) and start the print (MQTT). Needs confirm: true; ask the user before every print. " +
      "ams_mapping maps the file's filaments to AMS trays (ams_mapping_index from printer_status; [0] = AMS 1 slot 1, 254 = external spool).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: ".gcode.3mf in /work (the output of slice)" },
        confirm: { type: "boolean", description: "true only after the user agreed to start this print" },
        plate: { type: "integer", minimum: 1, description: "Plate to print (default 1)" },
        use_ams: { type: "boolean", description: "Feed filament from the AMS (default true; false = external spool)" },
        ams_mapping: { type: "array", items: { type: "integer" }, description: "Tray index per filament of the file, in filament order (default [0])" },
        bed_leveling: { type: "boolean", description: "Auto bed leveling before the print (default true)" },
        timelapse: { type: "boolean", description: "Record a timelapse (default false)" },
        flow_cali: { type: "boolean", description: "Flow calibration before the print (default false)" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "print_control",
    title: "Pause, resume or stop the print",
    description: "Pause, resume or stop the running print. stop needs confirm: true (it cannot be undone). Returns the new state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: Object.keys(CONTROL), description: "pause, resume or stop" },
        confirm: { type: "boolean", description: "Required as true for stop, after the user agreed" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "print_status",
    title: "Print progress",
    description: "Progress of the current print: state, %, remaining minutes, layer, the print error and HMS messages translated to text with a link to the Bambu Lab wiki.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

const errorResult = (text) => ({ content: [{ type: "text", text }], isError: true });
const jsonResult = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });

async function callTool(name, a, extra) {
  const args = a || {};
  const signal = extra.signal;
  if (name === "slice") return jsonResult(await slice(args, signal));
  if (name === "print") return jsonResult(await startPrint(args, signal));
  if (name === "print_control") return jsonResult(await printControl(args, signal));
  if (name === "printer_status") return jsonResult(await withPrinter(async (s, cfg) => printerStatus(await s.status(signal), s.info, cfg), signal));
  if (name === "print_status") {
    return jsonResult(
      await withPrinter(async (s, cfg) => {
        const print = await s.status(signal);
        return { state: print.gcode_state, ...job(print), error: printError(print, cfg), hms: hmsList(print, cfg) };
      }, signal),
    );
  }
  return errorResult(`Unknown tool ${name}`);
}

function createMcpServer() {
  const server = new Server({ name: "bambulab", version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    try {
      return await callTool(req.params.name, req.params.arguments, extra);
    } catch (err) {
      if (err instanceof ToolError) return errorResult(err.message);
      const cfg = { code: env.BAMBU_ACCESS_CODE?.trim() };
      log(`tool ${req.params.name} failed:`, scrub(err?.message, cfg));
      return errorResult(`Internal error: ${scrub(err?.message, cfg)}`);
    }
  });
  return server;
}

// ---------------------------------------------------------------------------------------------
// Sessions and HTTP

const sessions = new Map(); // id -> { transport, server, lastSeen }
let shuttingDown = false;

async function closeSession(id, reason) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  log(`session ${id} closed (${reason})`);
  await Promise.allSettled([s.transport.close(), s.server.close()]);
}

async function newSession(req, res, body) {
  if (sessions.size >= MAX_SESSIONS) {
    const [oldest] = [...sessions.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    if (oldest) await closeSession(oldest[0], "too many sessions");
  }
  const s = { lastSeen: Date.now() };
  s.transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      s.id = id;
      sessions.set(id, s);
      log(`session ${id} started`);
    },
  });
  s.transport.onclose = () => s.id && closeSession(s.id, "transport closed");
  s.server = createMcpServer();
  await s.server.connect(s.transport);
  await s.transport.handleRequest(req, res, body);
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!size) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("invalid JSON"), { status: 400, rpcCode: -32700 }));
      }
    });
    req.on("error", reject);
  });
}

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  try {
    if (url.pathname === "/healthz") return sendJson(res, shuttingDown ? 503 : 200, { ok: !shuttingDown, sessions: sessions.size });
    if (url.pathname !== MCP_PATH) return sendJson(res, 404, { error: "not found" });
    if (shuttingDown) return sendJson(res, 503, { jsonrpc: "2.0", error: { code: -32000, message: "server is shutting down" }, id: null });

    const body = req.method === "POST" ? await readBody(req) : undefined;
    const sid = req.headers["mcp-session-id"];
    if (sid) {
      const s = sessions.get(Array.isArray(sid) ? sid[0] : sid);
      if (!s) return sendJson(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
      s.lastSeen = Date.now();
      return await s.transport.handleRequest(req, res, body);
    }
    if (req.method === "POST" && body && !Array.isArray(body) && isInitializeRequest(body)) return await newSession(req, res, body);
    return sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: no valid Mcp-Session-Id header (send initialize first)" }, id: null });
  } catch (err) {
    log("request failed:", err?.message);
    sendJson(res, err.status || 500, { jsonrpc: "2.0", error: { code: err.rpcCode || -32603, message: err.message }, id: null });
  }
});

const idleTimer = setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.lastSeen > SESSION_IDLE_MS) closeSession(id, "idle");
}, 60_000);
idleTimer.unref();

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal}: shutting down`);
  setTimeout(() => process.exit(0), 4_000).unref();
  for (const kill of running) kill();
  for (const client of openClients) client instanceof FtpClient ? client.close() : client.end(true);
  httpServer.close();
  httpServer.closeAllConnections?.();
  await Promise.allSettled([...sessions.keys()].map((id) => closeSession(id, signal)));
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// ---------------------------------------------------------------------------------------------
// Start

fs.mkdirSync(WORK_DIR, { recursive: true });
httpServer.listen(PORT, HOST, () => log(`bambulab MCP on http://${HOST}:${PORT}${MCP_PATH}, files in ${WORK_DIR}, OrcaSlicer ${ORCA_BIN}`));
