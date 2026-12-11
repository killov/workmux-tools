// Pure helpers of server.mjs, kept apart so the tests can import them without starting the server.
import fs from "node:fs";
import path from "node:path";

export class ToolError extends Error {}

export function isInside(dir, p) {
  const rel = path.relative(dir, p);
  return rel === "" || !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
}

// Absolute path in workDir; also refuses a path that leaves workDir through a symlink of an existing parent.
export function resolveInWork(workDir, value, what) {
  if (typeof value !== "string" || value.trim() === "") throw new ToolError(`${what} needs a path inside ${workDir}`);
  const abs = path.resolve(workDir, value);
  if (!isInside(workDir, abs)) throw new ToolError(`${what} ${JSON.stringify(value)} is outside ${workDir}; files must be in ${workDir} (upload them there first, download results from there)`);
  let probe = abs;
  while (!fs.existsSync(probe) && probe !== workDir) probe = path.dirname(probe);
  let real = probe;
  try {
    real = fs.realpathSync(probe);
  } catch {}
  if (!isInside(fs.realpathSync(workDir), real)) throw new ToolError(`${what} ${JSON.stringify(value)} leads outside ${workDir} through a symlink`);
  return abs;
}

export const extOf = (p) => path.extname(p).toLowerCase();

export const EXPORT_FORMATS = { glb: [".glb"], fbx: [".fbx"], obj: [".obj"], stl: [".stl"], usd: [".usd", ".usdc", ".usda", ".usdz"] };
export const IMPORT_EXTENSIONS = [".glb", ".gltf", ".fbx", ".obj", ".stl"];
// Set by the tool itself: the output path, and GLB as the glTF variant (a .gltf would leave .bin files next to it).
const RESERVED_OPTIONS = ["filepath", "directory", "filename", "files", "export_format"];

export function checkExportPath(format, file) {
  const exts = EXPORT_FORMATS[format];
  if (!exts) throw new ToolError(`Unknown format ${JSON.stringify(format)}; use one of ${Object.keys(EXPORT_FORMATS).join(", ")}`);
  if (!exts.includes(extOf(file))) throw new ToolError(`path ${file} does not match format ${format}; use the extension ${exts.join(" or ")}`);
}

export function checkExportOptions(options) {
  if (options === undefined) return {};
  if (options === null || typeof options !== "object" || Array.isArray(options)) throw new ToolError("options must be an object of exporter arguments, e.g. {\"use_selection\": true}");
  const reserved = Object.keys(options).filter((k) => RESERVED_OPTIONS.includes(k));
  if (reserved.length) throw new ToolError(`options cannot set ${reserved.join(", ")}: the tool sets it from path and format`);
  return options;
}

// The end of a long output, which holds the error; the cut is marked so it is not mistaken for the whole output.
export function tail(text, limit) {
  if (typeof text !== "string" || text.length <= limit) return text;
  return `[... ${text.length - limit} characters cut ...]\n${text.slice(-limit)}`;
}
