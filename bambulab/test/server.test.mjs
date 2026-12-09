// npm test: the printer tools of the MCP server against the mock printer (test/mock-printer.mjs).
// slice needs OrcaSlicer and runs in the Docker image; these tests cover the LAN protocol and the guards.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { zipSync } from "fflate";

import { startMockPrinter } from "./mock-printer.mjs";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const SERIAL = "01P00TEST000001";
const ACCESS_CODE = "73fa91c2";

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

function fixtures() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bambulab-test-"));
  const work = path.join(root, "work");
  const hms = path.join(root, "orca", "resources", "hms");
  fs.mkdirSync(work);
  fs.mkdirSync(hms, { recursive: true });
  fs.writeFileSync(
    path.join(hms, "hms_en_01P.json"),
    JSON.stringify({ data: { device_hms: { en: [{ ecode: "0700200000020001", intro: "AMS A Slot 1 filament has run out." }] }, device_error: { en: [{ ecode: "07008011", intro: "AMS A Slot 1 filament has run out." }] } } }),
  );
  const gcode = new TextEncoder().encode("; HEADER_BLOCK_START\nG28\nG1 X10 Y10 F3000\n");
  fs.writeFileSync(path.join(work, "cube20.gcode.3mf"), zipSync({ "Metadata/plate_1.gcode": gcode, "Metadata/slice_info.config": new TextEncoder().encode("<config/>") }));
  fs.writeFileSync(path.join(work, "empty.3mf"), zipSync({ "3D/3dmodel.model": new TextEncoder().encode("<model/>") }));
  return { root, work, orca: path.join(root, "orca") };
}

async function startPlugin(fx, extraEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, PORT: String(port), HOST: "127.0.0.1", WORK_DIR: fx.work, ORCA_DIR: fx.orca, ...extraEnv },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let logs = "";
  child.stderr.on("data", (c) => (logs += c));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  return { url: `http://127.0.0.1:${port}/mcp`, child, client, logs: () => logs };
}

async function stopPlugin(p) {
  await p?.client.close();
  p?.child.kill("SIGTERM");
}

const printerEnv = (mock, extra = {}) => ({
  BAMBU_PRINTER_IP: "127.0.0.1",
  BAMBU_SERIAL: SERIAL,
  BAMBU_ACCESS_CODE: ACCESS_CODE,
  BAMBU_MQTT_PORT: String(mock.mqttPort),
  BAMBU_FTPS_PORT: String(mock.ftpPort),
  ...extra,
});

const call = (p, name, args = {}) => p.client.callTool({ name, arguments: args });
const text = (r) => r.content[0].text;
const json = (r) => JSON.parse(text(r));

describe("bambulab plugin without a printer", () => {
  let fx;
  let plugin;
  before(async () => {
    fx = fixtures();
    plugin = await startPlugin(fx);
  });
  after(() => stopPlugin(plugin));

  test("lists the tools", async () => {
    const { tools } = await plugin.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["print", "print_control", "print_status", "printer_status", "slice"]);
  });

  test("unknown session answers 404", async () => {
    const res = await fetch(plugin.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": "nope" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 404);
  });

  test("printer tools name the missing secrets", async () => {
    for (const [name, args] of [["printer_status", {}], ["print_status", {}], ["print", { path: "cube20.gcode.3mf", confirm: true }], ["print_control", { action: "pause" }]]) {
      const r = await call(plugin, name, args);
      assert.ok(r.isError, name);
      assert.match(text(r), /BAMBU_PRINTER_IP, BAMBU_SERIAL, BAMBU_ACCESS_CODE are not set/);
      assert.match(text(r), /Developer Mode/);
    }
  });

  test("slice refuses paths outside /work and missing files", async () => {
    assert.match(text(await call(plugin, "slice", { path: "/etc/passwd" })), /outside/);
    assert.match(text(await call(plugin, "slice", { path: "../etc/passwd" })), /outside/);
    assert.match(text(await call(plugin, "slice", { path: "..foo.stl" })), /does not exist/);
    assert.match(text(await call(plugin, "slice", { path: "missing.stl" })), /does not exist/);
  });
});

describe("bambulab plugin with the mock printer", () => {
  let fx;
  let mock;
  let plugin;
  before(async () => {
    fx = fixtures();
    mock = await startMockPrinter({ serial: SERIAL, accessCode: ACCESS_CODE });
    plugin = await startPlugin(fx, printerEnv(mock));
  });
  after(async () => {
    await stopPlugin(plugin);
    await mock?.close();
  });

  test("print without confirm touches nothing", async () => {
    const r = await call(plugin, "print", { path: "cube20.gcode.3mf" });
    assert.ok(r.isError);
    assert.match(text(r), /ask the user first/);
    assert.deepEqual(mock.connections, { mqtt: 0, ftp: 0 });
  });

  test("print refuses a file without the plate's G-code", async () => {
    assert.match(text(await call(plugin, "print", { path: "empty.3mf", confirm: true })), /contains no G-code/);
    assert.match(text(await call(plugin, "print", { path: "cube20.gcode.3mf", confirm: true, plate: 2 })), /sliced plates: 1/);
  });

  test("printer_status reads the report", async () => {
    const r = await call(plugin, "printer_status");
    assert.ok(!r.isError, text(r));
    const s = json(r);
    assert.equal(s.state, "IDLE");
    assert.equal(s.firmware, "01.09.00.00");
    assert.deepEqual(s.temperatures.nozzle, { current: 24.5, target: 0 });
    assert.deepEqual(s.ams[0].trays[0], { slot: 0, type: "PLA", name: "PLA Basic", color: "#F2754E", remain_percent: 80, ams_mapping_index: 0 });
    assert.equal(s.ams[0].trays[1].empty, true);
    assert.equal(s.external_spool.type, "PETG");
    assert.ok(!text(r).includes(ACCESS_CODE));
  });

  test("print uploads the file and starts the plate", async () => {
    const r = await call(plugin, "print", { path: "cube20.gcode.3mf", confirm: true, ams_mapping: [0] });
    assert.ok(!r.isError, text(r));
    assert.equal(json(r).started, true);
    assert.deepEqual(mock.uploads.get("cube20.gcode.3mf"), fs.readFileSync(path.join(fx.work, "cube20.gcode.3mf")));
    const cmd = mock.requests.find((m) => m.print?.command === "project_file").print;
    assert.equal(cmd.param, "Metadata/plate_1.gcode");
    assert.equal(cmd.url, "file:///sdcard/cube20.gcode.3mf");
    assert.equal(cmd.subtask_name, "cube20");
    assert.deepEqual(cmd.ams_mapping, [0]);
    assert.equal(cmd.use_ams, true);
    assert.equal(cmd.bed_leveling, true);
    assert.equal(mock.state.gcode_state, "RUNNING");
  });

  test("print refuses a busy printer", async () => {
    assert.match(text(await call(plugin, "print", { path: "cube20.gcode.3mf", confirm: true })), /busy \(state RUNNING/);
  });

  test("print_status translates HMS codes", async () => {
    mock.state.mc_percent = 42;
    mock.state.mc_remaining_time = 17;
    mock.state.hms = [{ attr: 0x07002000, code: 0x00020001 }];
    mock.state.print_error = 0x07008011;
    const s = json(await call(plugin, "print_status"));
    assert.equal(s.state, "RUNNING");
    assert.equal(s.percent, 42);
    assert.equal(s.remaining_min, 17);
    assert.deepEqual(s.hms, [{ code: "HMS_0700_2000_0002_0001", text: "AMS A Slot 1 filament has run out.", url: "https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/0700_2000_0002_0001" }]);
    assert.deepEqual(s.error, { code: "0700_8011", text: "AMS A Slot 1 filament has run out." });
    mock.state.hms = [];
    mock.state.print_error = 0;
  });

  test("print_control pauses, resumes and stops only with confirm", async () => {
    assert.equal(json(await call(plugin, "print_control", { action: "pause" })).state, "PAUSE");
    assert.equal(json(await call(plugin, "print_control", { action: "resume" })).state, "RUNNING");
    const refused = await call(plugin, "print_control", { action: "stop" });
    assert.ok(refused.isError);
    assert.equal(mock.state.gcode_state, "RUNNING");
    assert.equal(json(await call(plugin, "print_control", { action: "stop", confirm: true })).state, "FINISH");
    assert.match(text(await call(plugin, "print_control", { action: "pause" })), /Cannot pause: the printer is in state FINISH/);
  });

  test("the access code never reaches the log", () => {
    assert.ok(!plugin.logs().includes(ACCESS_CODE));
  });
});

describe("bambulab plugin with a misconfigured printer", () => {
  let fx;
  let mock;
  before(async () => {
    fx = fixtures();
    mock = await startMockPrinter({ serial: SERIAL, accessCode: ACCESS_CODE, rejectCommands: true });
  });
  after(() => mock?.close());

  test("a wrong access code says so", async () => {
    const plugin = await startPlugin(fx, printerEnv(mock, { BAMBU_ACCESS_CODE: "00000000" }));
    try {
      const r = await call(plugin, "printer_status");
      assert.ok(r.isError);
      assert.match(text(r), /refused the access code/);
      assert.ok(!text(r).includes("00000000"));
    } finally {
      await stopPlugin(plugin);
    }
  });

  test("rejected commands point to Developer Mode", async () => {
    const plugin = await startPlugin(fx, printerEnv(mock));
    try {
      mock.state.gcode_state = "IDLE";
      const r = await call(plugin, "print", { path: "cube20.gcode.3mf", confirm: true });
      assert.ok(r.isError);
      assert.match(text(r), /rejected "project_file".*Developer Mode/s);
    } finally {
      await stopPlugin(plugin);
    }
  });

  test("an unreachable port fails fast with the address and a checklist", async () => {
    const closed = await freePort();
    const plugin = await startPlugin(fx, printerEnv(mock, { BAMBU_MQTT_PORT: String(closed) }));
    try {
      const started = Date.now();
      const r = await call(plugin, "printer_status");
      assert.ok(Date.now() - started < 6000);
      assert.match(text(r), new RegExp(`Cannot reach the printer at 127\\.0\\.0\\.1:${closed} \\(connection refused\\)`));
      assert.match(text(r), /same network/);
    } finally {
      await stopPlugin(plugin);
    }
  });
});
