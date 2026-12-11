// WorkMux plugin: headless Blender (blender -b) behind a streamable HTTP MCP endpoint.
//
// Tools:
//   blender_info     Blender version, render device (CPU or the NVIDIA GPU) and the GPUs Cycles sees
//   run_script       a bpy script over a new or an existing .blend in /work, optionally saved
//   render_preview   PNG previews (front, side, top, iso) of a .blend
//   export           .blend -> GLB / FBX / OBJ / STL / USD
//   import           GLB / glTF / FBX / OBJ / STL -> .blend
//   scene_info       objects, vertices and triangles, materials, UV layers, armatures, actions, size
//   decimate         reduce triangles of mesh objects
//   smart_uv_unwrap  Smart UV Project of mesh objects
//
// Every call runs its own Blender process through driver.py; the only state between calls is the .blend in /work.

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

import { EXPORT_FORMATS, IMPORT_EXTENSIONS, ToolError, checkExportOptions, checkExportPath, extOf, resolveInWork, tail } from "./lib.mjs";

// ---------------------------------------------------------------------------------------------
// Configuration

const env = process.env;
const WORK_DIR = path.resolve(env.WORK_DIR || "/work");
const BLENDER_BIN = env.BLENDER_BIN || "blender";
const DRIVER = fileURLToPath(new URL("./driver.py", import.meta.url));
const HOST = env.HOST || "0.0.0.0";
const PORT = Number(env.PORT || 8080);
const MCP_PATH = env.MCP_PATH || "/mcp";
const VERSION = "1.0.0";
const CALL_TIMEOUT_S = Number(env.BLENDER_CALL_TIMEOUT_SECONDS || 600);
const OUTPUT_LIMIT = 16 * 1024;
const SESSION_IDLE_MS = Number(env.SESSION_IDLE_MINUTES || 60) * 60_000;
const MAX_SESSIONS = Number(env.MAX_SESSIONS || 16);
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const VIEWS = ["front", "side", "top", "iso"];
const ENGINES = ["workbench", "eevee", "cycles"];

const log = (...args) => console.error(new Date().toISOString(), ...args);

// ---------------------------------------------------------------------------------------------
// Paths

const inWork = (value, what) => resolveInWork(WORK_DIR, value, what);

function existingFile(value, what) {
  const abs = inWork(value, what);
  if (!fs.existsSync(abs)) throw new ToolError(`${what} ${abs} does not exist; upload the file to ${WORK_DIR} first (plugin_upload_file)`);
  if (!fs.statSync(abs).isFile()) throw new ToolError(`${what} ${abs} is not a file`);
  return abs;
}

function blendPath(value, what) {
  const abs = inWork(value, what);
  if (extOf(abs) !== ".blend") throw new ToolError(`${what} ${abs} must be a .blend file`);
  return abs;
}

const existingBlend = (value, what = "blend") => existingFile(blendPath(value, what), what);

// save: true = into blend, a string = that .blend in /work, false = do not save.
function savePath(save, blend, fallback) {
  const value = save ?? fallback;
  if (value === false) return null;
  if (value === true) {
    if (!blend) throw new ToolError('save: true saves into blend; without blend pass save as a path, e.g. "/work/model.blend"');
    return blend;
  }
  return blendPath(value, "save");
}

function number(value, fallback, { min, max, integer = false }, what) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !(value >= min && value <= max) || (integer && !Number.isInteger(value))) throw new ToolError(`${what} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`);
  return value;
}

function objectNames(value) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || !value.length || value.some((n) => typeof n !== "string")) throw new ToolError("objects must be a list of object names");
  return value;
}

const stem = (p) => path.basename(p, path.extname(p));

// ---------------------------------------------------------------------------------------------
// Blender

const running = new Set(); // kill functions of the Blender runs in progress

// A Blender run that ended without a result although it was neither stopped nor killed: a crash.
class BlenderCrash extends ToolError {}

// Runs Blender in its own process group: the wrapper starts Xvfb next to it and a timeout has to end both.
function runBlender(args, { timeoutS, signal }) {
  return new Promise((resolve) => {
    const child = spawn(BLENDER_BIN, args, { cwd: WORK_DIR, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    let timedOut = false;
    let spawnError = null;
    const collect = (c) => {
      output += c.toString("utf8");
      if (output.length > OUTPUT_LIMIT * 4) output = output.slice(-OUTPUT_LIMIT * 2);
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

function blenderFailure(r, signal) {
  if (r.spawnError) return new ToolError(`Cannot start Blender (${BLENDER_BIN}): ${r.spawnError.message}`);
  if (signal?.aborted) return new ToolError("The call was cancelled; Blender was stopped.");
  if (r.timedOut) return new ToolError(`Blender did not finish within ${CALL_TIMEOUT_S} s and was stopped. Render at a lower resolution or with workbench, or split the script into smaller steps.`);
  // xvfb-run passes the exit status of the shell: 128 + 9 when the kernel killed Blender with SIGKILL.
  if (r.sig === "SIGKILL" || r.code === 137) return new ToolError("Blender was killed (exit signal SIGKILL), most likely out of memory: lower the polycount, the resolution or the number of objects.");
  const last = r.output
    .split("\n")
    .filter((l) => l.trim() && !/^(Blender \d|Read blend|Blender quit|xvfb-run)/.test(l))
    .slice(-20)
    .join("\n");
  return new BlenderCrash([`Blender exited with code ${r.code ?? r.sig} without a result.`, last && `Last output:\n${last}`].filter(Boolean).join("\n"));
}

// One Blender at a time: runs share the CPU and memory limit, and two calls on one .blend must not race.
let queue = Promise.resolve();
function exclusive(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

function blender(op, args, signal) {
  return exclusive(async () => {
    if (signal?.aborted) throw new ToolError("The call was cancelled.");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blender-"));
    const started = Date.now();
    try {
      const request = path.join(dir, "request.json");
      const result = path.join(dir, "result.json");
      fs.writeFileSync(request, JSON.stringify({ op, args }));
      const r = await runBlender(["-b", "--factory-startup", "-noaudio", "--python-exit-code", "1", "--python", DRIVER, "--", request, result], { timeoutS: CALL_TIMEOUT_S, signal });
      log(`${op} finished in ${((Date.now() - started) / 1000).toFixed(1)} s (exit ${r.code ?? r.sig})`);
      if (!fs.existsSync(result)) throw blenderFailure(r, signal);
      return JSON.parse(fs.readFileSync(result, "utf8"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// The device does not change while the container runs, so Blender is asked once (and not at start: initialize
// has to answer within a minute).
let infoPromise = null;
function blenderInfo() {
  infoPromise ??= blender("info", {});
  infoPromise.catch(() => (infoPromise = null));
  return infoPromise;
}

// ---------------------------------------------------------------------------------------------
// Tools

function runScript(a, signal) {
  if (typeof a.script !== "string" || !a.script.trim()) throw new ToolError("script needs the bpy Python code to run");
  const blend = a.blend === undefined ? null : existingBlend(a.blend);
  const save = savePath(a.save, blend, false);
  log(`run_script: ${a.script.length} characters${blend ? ` over ${blend}` : ""}`);
  return blender("run_script", { script: a.script, blend, save }, signal);
}

async function renderPreview(a, signal) {
  const blend = existingBlend(a.blend);
  const views = a.views ?? ["iso"];
  if (!Array.isArray(views) || !views.length || views.some((v) => !VIEWS.includes(v))) throw new ToolError(`views must be a list of ${VIEWS.join(", ")}`);
  const engine = a.engine ?? "workbench";
  if (!ENGINES.includes(engine)) throw new ToolError(`engine must be one of ${ENGINES.join(", ")}`);
  const outDir = a.out_dir === undefined ? path.dirname(blend) : inWork(a.out_dir, "out_dir");
  fs.mkdirSync(outDir, { recursive: true });
  const args = {
    blend,
    resolution: number(a.resolution, 512, { min: 64, max: 2048, integer: true }, "resolution"),
    views: [...new Set(views)].map((view) => ({ view, path: path.join(outDir, `${stem(blend)}-${view}.png`) })),
  };
  try {
    return await blender("render", { ...args, engine }, signal);
  } catch (err) {
    // Workbench and EEVEE need an OpenGL context; when Blender dies creating it, Cycles renders without one.
    if (!(err instanceof BlenderCrash) || engine === "cycles") throw err;
    log(`render: ${engine} crashed, retrying with cycles`);
    const result = await blender("render", { ...args, engine: "cycles" }, signal);
    return { ...result, note: [`${engine} crashed Blender (no OpenGL context?); rendered with cycles`, result.note].filter(Boolean).join("; ") };
  }
}

function exportModel(a, signal) {
  const blend = existingBlend(a.blend);
  const file = inWork(a.path, "path");
  checkExportPath(a.format, file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return blender("export", { blend, format: a.format, path: file, options: checkExportOptions(a.options) }, signal);
}

function importModel(a, signal) {
  const file = existingFile(a.path, "path");
  if (!IMPORT_EXTENSIONS.includes(extOf(file))) throw new ToolError(`path ${file}: import reads ${IMPORT_EXTENSIONS.join(", ")}`);
  let blend;
  if (a.blend === undefined) {
    blend = path.join(path.dirname(file), `${stem(file)}.blend`);
    if (fs.existsSync(blend)) throw new ToolError(`${blend} already exists; pass blend to import into it, or another .blend path for a new file`);
  } else blend = blendPath(a.blend, "blend");
  return blender("import", { path: file, open: fs.existsSync(blend) ? blend : null, save: blend }, signal);
}

function decimate(a, signal) {
  const blend = existingBlend(a.blend);
  if ((a.ratio === undefined) === (a.target_triangles === undefined)) throw new ToolError("Pass either ratio (0-1) or target_triangles");
  return blender(
    "decimate",
    {
      blend,
      objects: objectNames(a.objects),
      ratio: number(a.ratio, null, { min: 0.001, max: 1 }, "ratio"),
      target_triangles: number(a.target_triangles, null, { min: 1, max: Number.MAX_SAFE_INTEGER, integer: true }, "target_triangles"),
      save: savePath(a.save, blend, true),
    },
    signal,
  );
}

function smartUvUnwrap(a, signal) {
  const blend = existingBlend(a.blend);
  return blender(
    "smart_uv_unwrap",
    {
      blend,
      objects: objectNames(a.objects),
      angle_limit: number(a.angle_limit, 66, { min: 1, max: 89 }, "angle_limit"),
      island_margin: number(a.island_margin, 0.02, { min: 0, max: 1 }, "island_margin"),
      save: savePath(a.save, blend, true),
    },
    signal,
  );
}

// ---------------------------------------------------------------------------------------------
// MCP tools

const INSTRUCTIONS = [
  "Headless Blender for game 3D models: script with bpy (run_script), check scene_info, render_preview, export GLB/FBX/OBJ/STL/USD.",
  `Files are paths in ${WORK_DIR}: bring models in with plugin_upload_file, hand results over with plugin_download_file. Every call starts Blender anew, so save the .blend after each step (save: "/work/<name>.blend").`,
  "blender_info tells whether Cycles renders on the GPU or the CPU.",
].join("\n");

const blendArg = { type: "string", description: ".blend file in /work" };
const saveArg = (what) => ({ type: ["boolean", "string"], description: `true = save into blend, a .blend path in /work = save there, false = do not save (default ${what})` });
const objectsArg = { type: "array", items: { type: "string" }, description: "Names of the mesh objects (default: all mesh objects)" };

const TOOLS = [
  {
    name: "blender_info",
    title: "Blender version and render device",
    description: "Blender version and the Cycles render device: {version, render_device (GPU or CPU), compute_type (OPTIX, CUDA or NONE), devices, gpus, workmux_gpu, note}. note says why it renders on the CPU although a GPU was requested.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "run_script",
    title: "Run a bpy script",
    description:
      "Run Python with bpy in Blender over a new empty scene (no default cube, camera or light) or over blend. bpy, bmesh, mathutils, Vector and math are imported; the working directory is /work. " +
      "Returns {ok, stdout, stderr, saved, render_device}; a failing script returns the error and its traceback and is not saved. " +
      "Pass save to keep the result: the next call starts from the saved .blend.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["script"],
      properties: {
        script: { type: "string", description: "Python source run inside Blender" },
        blend: { type: "string", description: ".blend file in /work to open first (default: a new empty scene)" },
        save: saveArg("false"),
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "render_preview",
    title: "Render PNG previews",
    description:
      "Render the mesh objects of a .blend from front, side, top and/or iso with a temporary orthographic camera that frames them (and a sun and a world when the scene has none; nothing is saved into the .blend). " +
      "Writes <out_dir>/<name>-<view>.png and returns {images: [{view, path}], engine, device, note}. Workbench is the fast default; cycles renders on the GPU when there is one; eevee is slow without a GPU.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["blend"],
      properties: {
        blend: blendArg,
        views: { type: "array", items: { type: "string", enum: VIEWS }, description: 'Views to render (default ["iso"])' },
        resolution: { type: "integer", minimum: 64, maximum: 2048, description: "Width and height in pixels (default 512)" },
        engine: { type: "string", enum: ENGINES, description: "Render engine (default workbench)" },
        out_dir: { type: "string", description: "Directory in /work for the PNGs (default: next to the .blend)" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "export",
    title: "Export a model",
    description:
      "Export the scene of a .blend to GLB, FBX, OBJ, STL or USD with modifiers applied. options are extra arguments of the Blender exporter (e.g. {\"use_selection\": true}, FBX {\"add_leaf_bones\": false}, GLB {\"export_animations\": false}). Returns {path, format, bytes}.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["blend", "format", "path"],
      properties: {
        blend: blendArg,
        format: { type: "string", enum: Object.keys(EXPORT_FORMATS), description: "glb for engines and the web, fbx for Unity/Unreal with a rig, obj, stl, usd" },
        path: { type: "string", description: "Output file in /work with the format's extension (.glb, .fbx, .obj, .stl, .usd/.usdc/.usda/.usdz)" },
        options: { type: "object", description: "Extra keyword arguments of the Blender export operator" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "import",
    title: "Import a model into a .blend",
    description: "Import a GLB, glTF, FBX, OBJ or STL from /work into a .blend: into blend when it exists, else a new one (default <name>.blend next to the file). Returns {blend, imported objects, totals}.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "Model in /work (.glb, .gltf, .fbx, .obj, .stl)" },
        blend: { type: "string", description: ".blend in /work to import into or to create" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "scene_info",
    title: "Scene statistics",
    description:
      "Describe a .blend: per object type, vertices and triangles (with modifiers), dimensions, materials, UV layers, modifiers; totals; bounds; materials with base color and images; armatures with bones; actions with frame range and fcurves; frame range, fps and units.",
    inputSchema: { type: "object", additionalProperties: false, required: ["blend"], properties: { blend: blendArg } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "decimate",
    title: "Reduce triangles",
    description:
      "Reduce the triangles of mesh objects with a Decimate (collapse) modifier applied to the base mesh; the object's own modifiers stay. Pass ratio or target_triangles (for all picked objects together, approximate). Returns triangles before and after per object.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["blend"],
      properties: {
        blend: blendArg,
        objects: objectsArg,
        ratio: { type: "number", minimum: 0.001, maximum: 1, description: "Fraction of triangles to keep" },
        target_triangles: { type: "integer", minimum: 1, description: "Triangle budget of the picked objects together" },
        save: saveArg("true"),
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "smart_uv_unwrap",
    title: "Smart UV Project",
    description: "Unwrap mesh objects with Smart UV Project, each into the whole 0-1 UV space of its active UV layer (created when missing). Returns the UV layers per object.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["blend"],
      properties: {
        blend: blendArg,
        objects: objectsArg,
        angle_limit: { type: "number", minimum: 1, maximum: 89, description: "Angle limit in degrees (default 66)" },
        island_margin: { type: "number", minimum: 0, maximum: 1, description: "Margin between UV islands (default 0.02)" },
        save: saveArg("true"),
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
];

const HANDLERS = {
  blender_info: () => blenderInfo(),
  run_script: runScript,
  render_preview: renderPreview,
  export: exportModel,
  import: importModel,
  scene_info: (a, signal) => blender("scene_info", { blend: existingBlend(a.blend) }, signal),
  decimate,
  smart_uv_unwrap: smartUvUnwrap,
};

const textResult = (obj, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], ...(isError && { isError }) });
const errorResult = (text) => ({ content: [{ type: "text", text }], isError: true });

async function callTool(name, a, extra) {
  const handler = HANDLERS[name];
  if (!handler) return errorResult(`Unknown tool ${name}`);
  const result = await handler(a || {}, extra.signal);
  for (const key of ["stdout", "stderr", "traceback"]) if (key in result) result[key] = tail(result[key], OUTPUT_LIMIT);
  return textResult(result, Boolean(result.error));
}

function createMcpServer() {
  const server = new Server({ name: "blendercraft", version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    try {
      return await callTool(req.params.name, req.params.arguments, extra);
    } catch (err) {
      if (err instanceof ToolError) return errorResult(err.message);
      log(`tool ${req.params.name} failed:`, err?.message);
      return errorResult(`Internal error: ${err?.message}`);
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
httpServer.listen(PORT, HOST, () => log(`blendercraft MCP on http://${HOST}:${PORT}${MCP_PATH}, files in ${WORK_DIR}, Blender ${BLENDER_BIN}`));
