// Tests of the Craft bridge (server.mjs) against fake-cli.mjs: path confinement, inline exports, encode_mp3, session
// cleanup.
//
//   npm ci --prefix craft-common && node --test craft-common/test/bridge.test.mjs

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { renderBlocks } from "../blocks.mjs";

const COMMON = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAKE_CLI = path.join(COMMON, "test", "fake-cli.mjs");
const FAKE_LAME = path.join(COMMON, "test", "fake-lame.mjs");
const ACCEPT = "application/json, text/event-stream";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitFor(check, what, ms = 5_000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

// A bridge in its own temp dir (server.mjs reads craft.json next to itself) with fake-cli.mjs as the engine.
async function startBridge({ engineRoots = true, relativePaths = false, encodeMp3 = false, mcpArgs, env = {}, craft = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fakecraft-"));
  // As in a plugin without a window; window.test.mjs covers the other variant.
  fs.writeFileSync(path.join(dir, "server.mjs"), renderBlocks(fs.readFileSync(path.join(COMMON, "server.mjs"), "utf8"), false));
  fs.symlinkSync(path.join(COMMON, "node_modules"), path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "craft.json"), JSON.stringify({ app: "fakecraft", name: "FakeCraft", hideTools: [], callTimeoutMs: 10_000, engineRoots, mcpArgs, relativePaths, encodeMp3, base64Formats: { png: "png" }, nonFileArgs: { set_property: ["path"] }, ...craft }));
  const work = path.join(dir, "work");
  const pidFile = path.join(dir, "cli.pid");
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(dir, "server.mjs")], {
    env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), WORK_DIR: work, CRAFT_CLI: FAKE_CLI, FAKECRAFT_PIDFILE: pidFile, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const url = `http://127.0.0.1:${port}`;
  await waitFor(() => fetch(`${url}/healthz`).then((r) => r.ok, () => false), "the bridge to listen");
  return {
    dir,
    work,
    pidFile,
    url,
    get stderr() {
      return stderr;
    },
    async stop() {
      child.kill("SIGTERM");
      const code = await Promise.race([exited, delay(5_000).then(() => "timeout")]);
      fs.rmSync(dir, { recursive: true, force: true });
      assert.notEqual(code, "timeout", "the bridge did not exit within 5 s of SIGTERM");
    },
  };
}

async function post(bridge, body, { sessionId, accept = ACCEPT } = {}) {
  const res = await fetch(`${bridge.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept, ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  // A request is answered as one SSE event, errors of the bridge itself as plain JSON.
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  const json = data ? JSON.parse(data.slice(6)) : text ? JSON.parse(text) : undefined;
  return { status: res.status, sessionId: res.headers.get("mcp-session-id"), json };
}

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } };

async function openSession(bridge) {
  const res = await post(bridge, initialize);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  await post(bridge, { jsonrpc: "2.0", method: "notifications/initialized" }, { sessionId: res.sessionId });
  let id = 1;
  return {
    id: res.sessionId,
    async list() {
      const r = await post(bridge, { jsonrpc: "2.0", id: ++id, method: "tools/list" }, { sessionId: res.sessionId });
      return r.json.result.tools.map((t) => t.name);
    },
    async call(name, args) {
      const r = await post(bridge, { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }, { sessionId: res.sessionId });
      assert.equal(r.status, 200);
      assert.ok(r.json.result, JSON.stringify(r.json));
      return { ...r.json.result, text: r.json.result.content.map((c) => c.text).join("\n") };
    },
  };
}

const health = (bridge) => fetch(`${bridge.url}/healthz`).then((r) => r.json());

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

for (const engineRoots of [true, false]) {
  describe(`paths (engineRoots ${engineRoots})`, () => {
    let bridge;
    let sess;
    before(async () => {
      bridge = await startBridge({ engineRoots });
      sess = await openSession(bridge);
    });
    after(() => bridge.stop());

    test("an absolute path under an unknown nested key is refused", async () => {
      const r = await sess.call("echo", { params: { src: "/etc/passwd" } });
      assert.equal(r.isError, true);
      assert.match(r.text, /outside/);
    });

    test("a relative file path in a nested step is refused outside /work", async () => {
      const r = await sess.call("echo", { params: { steps: [{ params: { file: "../x" } }] } });
      assert.equal(r.isError, true);
      assert.match(r.text, /echo\.params\.steps\[0\]\.params\.file .*outside/);
    });

    test("an unknown top-level key going up out of /work is refused", async () => {
      const r = await sess.call("echo", { target: "../../etc" });
      assert.equal(r.isError, true);
      assert.match(r.text, /echo\.target \(looks like a path\) .*outside/);
    });

    test("/work/..foo is inside /work", async () => {
      fs.writeFileSync(path.join(bridge.work, "..foo"), "x");
      const abs = await sess.call("echo", { path: `${bridge.work}/..foo` });
      assert.equal(abs.isError, undefined, abs.text);
      assert.equal(JSON.parse(abs.text).path, path.join(bridge.work, "..foo"));
      const rel = await sess.call("echo", { path: "..foo", params: { file: "..foo" } });
      assert.equal(rel.isError, undefined, rel.text);
      assert.deepEqual(JSON.parse(rel.text), { path: path.join(bridge.work, "..foo"), params: { file: "..foo" } });
    });

    test("a nested file path through a symlink out of /work is refused", async () => {
      fs.rmSync(path.join(bridge.work, "link"), { force: true });
      fs.symlinkSync("/etc", path.join(bridge.work, "link"));
      const r = await sess.call("echo", { params: { file: "link/x" } });
      assert.equal(r.isError, true);
      assert.match(r.text, /symlink/);
    });

    test("plain values pass unchanged: SVG path data, object ids, names", async () => {
      const args = { d: "M236 180 C226 160 246 150 236 130", params: { path: "path-3", name: "Layer 1", file: "", steps: [{ text: "a/b" }] } };
      const r = await sess.call("echo", args);
      assert.equal(r.isError, undefined, r.text);
      assert.deepEqual(JSON.parse(r.text), args);
    });

    test("a nonFileArgs key passes unchanged, only in its tool, and is still checked", async () => {
      const prop = await sess.call("set_property", { path: "transform/opacity" });
      assert.equal(prop.isError, undefined, prop.text);
      assert.deepEqual(JSON.parse(prop.text), { path: "transform/opacity" });
      const file = await sess.call("echo", { path: "transform/opacity" });
      assert.deepEqual(JSON.parse(file.text), { path: path.join(bridge.work, "transform/opacity") });
      for (const p of ["/etc/x", "../x"]) {
        const r = await sess.call("set_property", { path: p });
        assert.equal(r.isError, true);
        assert.match(r.text, /set_property\.path \(looks like a path\) .*outside/);
      }
    });

    test("a nonFileArgs key is not described as a file path", async () => {
      const r = await post(bridge, { jsonrpc: "2.0", id: 99, method: "tools/list" }, { sessionId: sess.id });
      const { description } = r.json.result.tools.find((t) => t.name === "set_property").inputSchema.properties.path;
      assert.equal(description, "Property path");
    });
  });
}

describe("relativePaths", () => {
  let bridge;
  let sess;
  before(async () => {
    bridge = await startBridge({ relativePaths: true });
    sess = await openSession(bridge);
  });
  after(() => bridge.stop());

  test("top-level file paths reach the engine relative to /work, /work itself as .", async () => {
    const r = await sess.call("echo", { path: `${bridge.work}/x.glb`, file: "./sub/../sub/x.glb", dir: bridge.work, out: "." });
    assert.equal(r.isError, undefined, r.text);
    assert.deepEqual(JSON.parse(r.text), { path: "x.glb", file: "sub/x.glb", dir: ".", out: "." });
  });

  test("nested file paths are rewritten the same way, other values pass unchanged", async () => {
    const args = { id: "file.exportMesh", params: { path: `${bridge.work}/out/x.glb`, steps: [{ params: { dir: "./tex/" } }], name: "Layer 1", file: "" } };
    const r = await sess.call("echo", args);
    assert.equal(r.isError, undefined, r.text);
    assert.deepEqual(JSON.parse(r.text), { id: "file.exportMesh", params: { path: "out/x.glb", steps: [{ params: { dir: "tex" } }], name: "Layer 1", file: "" } });
  });

  test("paths outside /work are still refused", async () => {
    for (const args of [{ path: "../x" }, { path: "/etc/x" }, { params: { path: "/etc/x" } }, { params: { file: "../x" } }]) {
      const r = await sess.call("echo", args);
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.text, /outside/);
    }
  });
});

describe("inline exports", () => {
  let bridge;
  let sess;
  before(async () => {
    bridge = await startBridge();
    sess = await openSession(bridge);
  });
  after(() => bridge.stop());

  const exports = () => fs.readdirSync(bridge.work).filter((f) => f.startsWith("export_"));

  test("file data that does not parse is dropped, never passed inline", async () => {
    const r = await sess.call("export_bad", {});
    assert.equal(r.isError, true);
    assert.doesNotMatch(r.text, /aGVsbG8gd29ybGQ|dataBase64/);
    assert.deepEqual(exports(), []);
  });

  test("a known format becomes a file in /work", async () => {
    const r = await sess.call("export_fmt", { format: "PNG" });
    assert.equal(r.isError, undefined, r.text);
    const out = JSON.parse(r.text);
    assert.equal(out.dataBase64, undefined);
    assert.match(out.path, /\.png$/);
    assert.equal(path.dirname(out.path), bridge.work);
    assert.equal(fs.readFileSync(out.path, "utf8"), "hi");
  });

  test("an unknown format is refused and writes no file", async () => {
    const before = exports();
    const r = await sess.call("export_fmt", { format: "exe" });
    assert.equal(r.isError, true);
    assert.equal(JSON.parse(r.text).dataBase64, undefined);
    assert.match(r.text, /unsupported export format \\"exe\\"/);
    assert.deepEqual(exports(), before);
  });

  test("a base64Formats key becomes a file also without a format", async () => {
    const r = await sess.call("export_png", {});
    assert.equal(r.isError, undefined, r.text);
    const out = JSON.parse(r.text);
    assert.equal(out.png, undefined);
    assert.equal(out.width, 2);
    assert.match(out.path, /\.png$/);
    assert.equal(fs.readFileSync(out.path, "latin1"), "\x89PNG\r\n\x1a\nhi");
  });

  test("base64Formats bytes that are not of the format are refused and write no file", async () => {
    const r = await sess.call("echo", { png: "aGk=" });
    assert.equal(r.isError, true);
    assert.doesNotMatch(r.text, /aGk=/);
    assert.match(r.text, /inline file data is not png/);
    assert.deepEqual(fs.readdirSync(bridge.work).filter((f) => f.startsWith("echo-")), []);
  });
});

describe("argBase64Keys", () => {
  let bridge;
  let sess;
  before(async () => {
    bridge = await startBridge({ craft: { base64Formats: { base64: "pdf" }, argBase64Keys: ["base64"], jsonTextKeys: ["script"], previewTools: ["place"] } });
    sess = await openSession(bridge);
  });
  after(() => bridge.stop());

  const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(64)]);

  test("file bytes in arguments are refused at any level and in JSON text, without echoing them", async () => {
    for (const [args, where] of [
      [{ base64: "/9j/4AAQ" }, "place\\.base64"],
      [{ command: "file.place", params: { base64: "iVBORw0KGgo=" } }, "place\\.params\\.base64"],
      [{ commands: [{ command: "file.place", params: { base64: "iVBORw0KGgo=" } }] }, "place\\.commands\\[0\\]\\.params\\.base64"],
      [{ script: 'file.place {"base64": "iVBORw0KGgo="}' }, "place\\.script"],
    ]) {
      const r = await sess.call("place", args);
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.text, new RegExp(`^${where}: inline file content is not accepted`));
      assert.doesNotMatch(r.text, /iVBOR|9j/);
    }
  });

  test("a text outside jsonTextKeys may show the key", async () => {
    const args = { command: "text.insert", params: { text: 'Send {"base64": "x"} to the API.' } };
    const r = await sess.call("place", args);
    assert.equal(r.isError, undefined, r.text);
    assert.deepEqual(JSON.parse(r.text), args);
  });

  test("the key is not offered in the input schemas, previewTools describe the saved PNG", async () => {
    const res = await post(bridge, { jsonrpc: "2.0", id: 50, method: "tools/list" }, { sessionId: sess.id });
    const tools = res.json.result.tools;
    const place = tools.find((t) => t.name === "place");
    assert.deepEqual(Object.keys(place.inputSchema.properties), ["path"]);
    assert.deepEqual(place.inputSchema.required, []);
    assert.match(place.description, /PNG is saved into/);
    assert.doesNotMatch(tools.find((t) => t.name === "echo").description, /PNG is saved into/);
  });

  test("command docs naming the key pass unchanged, as JSON and as text", async () => {
    const json = await sess.call("describe", {});
    assert.equal(json.isError, undefined, json.text);
    assert.deepEqual(JSON.parse(json.text), { params: { path: "string", base64: "string" } });
    const text = await sess.call("describe", { text: true });
    assert.equal(text.isError, undefined, text.text);
    assert.equal(text.text, 'file.place {"path": "string", "base64": "string"}');
  });

  test("file bytes under the key become a file, bytes of another format are refused", async () => {
    const r = await sess.call("export_raw", { hex: pdf.toString("hex") });
    assert.equal(r.isError, undefined, r.text);
    const out = JSON.parse(r.text);
    assert.equal(out.base64, undefined);
    assert.match(out.path, /\.pdf$/);
    assert.deepEqual(fs.readFileSync(out.path), pdf);
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)]);
    const bad = await sess.call("export_raw", { hex: zip.toString("hex") });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /inline file data is not pdf/);
    assert.ok(!bad.text.includes(zip.toString("base64")), bad.text);
  });

  test("without argBase64Keys arguments pass and command docs naming a base64Formats key fail as before", async () => {
    const plain = await startBridge({ craft: { base64Formats: { base64: "pdf" } } });
    try {
      const s = await openSession(plain);
      // The argument reaches the engine; its echo is short bytes that are no PDF.
      assert.match((await s.call("echo", { base64: "aGk=" })).text, /inline file data is not pdf/);
      for (const args of [{}, { text: true }]) assert.equal((await s.call("describe", args)).isError, true, JSON.stringify(args));
      const place = (await post(plain, { jsonrpc: "2.0", id: 50, method: "tools/list" }, { sessionId: s.id })).json.result.tools.find((t) => t.name === "place");
      assert.deepEqual(place.inputSchema.required, ["base64"]);
      assert.doesNotMatch(place.description, /PNG is saved into/);
    } finally {
      await plain.stop();
    }
  });
});

describe("encode_mp3", () => {
  let bridge;
  let sess;
  before(async () => {
    bridge = await startBridge({ encodeMp3: true, env: { CRAFT_LAME_BIN: FAKE_LAME } });
    sess = await openSession(bridge);
    fs.writeFileSync(path.join(bridge.work, "mix.wav"), "RIFF");
  });
  after(() => bridge.stop());

  test("is listed only with encodeMp3 in craft.json", async () => {
    assert.ok((await sess.list()).includes("encode_mp3"));
    const plain = await startBridge();
    try {
      assert.ok(!(await (await openSession(plain)).list()).includes("encode_mp3"));
    } finally {
      await plain.stop();
    }
  });

  test("writes <name>.mp3 next to the source by default", async () => {
    const r = await sess.call("encode_mp3", { path: "mix.wav" });
    assert.equal(r.isError, undefined, r.text);
    const out = path.join(bridge.work, "mix.mp3");
    assert.deepEqual(JSON.parse(r.text), { path: out, bytes: 11 });
    assert.equal(fs.readFileSync(out, "utf8"), "-b 192 RIFF");
  });

  test("passes the bit rate and an explicit out", async () => {
    const r = await sess.call("encode_mp3", { path: path.join(bridge.work, "mix.wav"), out: "sub/../x.MP3", bitrate_kbps: 320 });
    assert.equal(r.isError, undefined, r.text);
    assert.equal(fs.readFileSync(path.join(bridge.work, "x.MP3"), "utf8"), "-b 320 RIFF");
  });

  test("refuses paths outside /work, also through a symlink", async () => {
    fs.rmSync(path.join(bridge.work, "link"), { force: true });
    fs.symlinkSync(os.tmpdir(), path.join(bridge.work, "link"));
    for (const [args, re] of [
      [{ path: "/etc/passwd" }, /encode_mp3\.path .*outside/],
      [{ path: "mix.wav", out: "/tmp/x.mp3" }, /encode_mp3\.out .*outside/],
      [{ path: "mix.wav", out: "link/x.mp3" }, /encode_mp3\.out .*symlink/],
    ]) {
      const r = await sess.call("encode_mp3", args);
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.text, re);
    }
  });

  test("refuses a missing source, an out without .mp3 and a bad bit rate", async () => {
    for (const [args, re] of [
      [{ path: "none.wav" }, /path must be a WAV file/],
      [{ path: "mix.wav", out: "mix.wav" }, /must end with \.mp3/],
      [{ path: "mix.wav", bitrate_kbps: 1000 }, /bitrate_kbps/],
    ]) {
      const r = await sess.call("encode_mp3", args);
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.text, re);
    }
  });

  test("a failing lame leaves no partial MP3 and its message is returned", async () => {
    fs.writeFileSync(path.join(bridge.work, "bad.wav"), "FAIL");
    const r = await sess.call("encode_mp3", { path: "bad.wav" });
    assert.equal(r.isError, true);
    assert.match(r.text, /Unsupported data format/);
    assert.equal(fs.existsSync(path.join(bridge.work, "bad.mp3")), false);
  });
});

describe("mcpArgs", () => {
  for (const engineRoots of [true, false]) {
    test(`reach the child after mcp (engineRoots ${engineRoots})`, async () => {
      const bridge = await startBridge({ engineRoots, mcpArgs: ["--restricted", "--deep"] });
      try {
        const sess = await openSession(bridge);
        const argv = JSON.parse((await sess.call("argv", {})).text);
        const roots = engineRoots ? ["--automation-read-root", bridge.work, "--automation-write-root", bridge.work] : [];
        assert.deepEqual(argv, ["mcp", "--restricted", "--deep", ...roots]);
      } finally {
        await bridge.stop();
      }
    });
  }
});

test("a request line without a valid path is refused and the bridge goes on", async () => {
  const bridge = await startBridge();
  try {
    // fetch() would normalize the path.
    const status = await new Promise((resolve, reject) => {
      http.get(bridge.url, { path: "//" }, (res) => resolve(res.resume().statusCode)).on("error", reject);
    });
    assert.equal(status, 400);
    assert.equal((await fetch(`${bridge.url}/healthz`)).status, 200);
  } finally {
    await bridge.stop();
  }
});

describe("failed initialize", () => {
  test("a refused initialize leaves no child and no session behind", async () => {
    const bridge = await startBridge();
    try {
      const res = await post(bridge, initialize, { accept: "application/json" });
      assert.equal(res.status, 406);
      const pid = Number(fs.readFileSync(bridge.pidFile, "utf8"));
      await waitFor(() => !alive(pid), `fake cli pid ${pid} to exit`);
      assert.equal((await health(bridge)).sessions, 0);
      const sess = await openSession(bridge);
      assert.equal((await sess.call("echo", { a: 1 })).text, '{"a":1}');
      assert.equal((await health(bridge)).sessions, 1);
    } finally {
      await bridge.stop();
    }
  });

  test("an engine that exits at start answers 500 and opens no session", async () => {
    const bridge = await startBridge({ env: { FAKECRAFT_MODE: "exit" } });
    try {
      const res = await post(bridge, initialize);
      assert.equal(res.status, 500);
      assert.match(res.json.error.message, /Cannot start FakeCraft/);
      assert.equal((await health(bridge)).sessions, 0);
    } finally {
      await bridge.stop();
    }
  });
});

describe("MAX_SESSIONS", () => {
  test("the least recently used session is closed with a 404 that says why", async () => {
    const bridge = await startBridge({ env: { MAX_SESSIONS: "1" } });
    try {
      const first = await openSession(bridge);
      const second = await openSession(bridge);
      const gone = await post(bridge, { jsonrpc: "2.0", id: 9, method: "tools/list" }, { sessionId: first.id });
      assert.equal(gone.status, 404);
      assert.match(gone.json.error.message, /MAX_SESSIONS \(1\)/);
      assert.match(bridge.stderr, /unsaved document changes of this session are lost/);
      const unknown = await post(bridge, { jsonrpc: "2.0", id: 9, method: "tools/list" }, { sessionId: "nope" });
      assert.equal(unknown.status, 404);
      assert.equal(unknown.json.error.message, "Session not found");
      assert.equal((await second.call("echo", {})).text, "{}");
    } finally {
      await bridge.stop();
    }
  });
});
