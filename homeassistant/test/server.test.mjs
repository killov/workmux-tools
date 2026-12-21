// npm test: the tools of the MCP server against the mock Home Assistant (test/mock-ha.mjs).
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { ADMIN_TOKEN, USER_TOKEN, startMock } from "./mock-ha.mjs";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const MAC = "00:11:22:33:44:55";

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function startPlugin(extraEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, PORT: String(port), HOST: "127.0.0.1", ...extraEnv },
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

const call = (p, name, args = {}) => p.client.callTool({ name, arguments: args });
const text = (r) => r.content[0].text;

async function ok(p, name, args) {
  const r = await call(p, name, args);
  assert.ok(!r.isError, text(r));
  return JSON.parse(text(r));
}

async function fails(p, name, args, pattern) {
  const r = await call(p, name, args);
  assert.ok(r.isError, text(r));
  assert.match(text(r), pattern);
  return text(r);
}

describe("homeassistant plugin without secrets", () => {
  let plugin;
  before(async () => (plugin = await startPlugin()));
  after(() => stopPlugin(plugin));

  test("lists the tools", async () => {
    const { tools } = await plugin.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["ha_entity_state", "ha_status", "wake_machine", "wol_targets"]);
  });

  test("unknown session answers 404", async () => {
    const res = await fetch(plugin.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": "nope" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 404);
  });

  test("tools name the missing secrets", async () => {
    for (const [name, args] of [["ha_status", {}], ["wol_targets", {}], ["wake_machine", { mac: MAC }], ["ha_entity_state", { entity_id: "binary_sensor.pc" }]]) {
      await fails(plugin, name, args, /HA_URL, HA_TOKEN are not set[\s\S]*Long-lived access tokens/);
    }
  });
});

describe("homeassistant plugin with the mock Home Assistant", () => {
  let mock;
  let plugin;
  const start = async (env = {}) => (plugin = await startPlugin({ HA_URL: `http://127.0.0.1:${mock.port}/`, HA_TOKEN: ADMIN_TOKEN, ...env }));
  const posts = () => mock.state.requests.filter((r) => r.path.startsWith("/api/services/") && r.method === "POST").map(({ path, body }) => ({ path, body }));

  beforeEach(async () => (mock = await startMock(0, "127.0.0.1")));
  afterEach(async () => {
    const logs = plugin.logs();
    await stopPlugin(plugin);
    mock.server.closeAllConnections();
    mock.server.close();
    assert.ok(!logs.includes(ADMIN_TOKEN) && !logs.includes(USER_TOKEN), "the token must not reach the log");
  });

  test("ha_status returns the version and the service, not the position", async () => {
    await start();
    assert.deepEqual(await ok(plugin, "ha_status"), { connected: true, version: "2026.12.3", wake_on_lan_service: true });
    assert.ok(mock.state.requests.every((r) => r.authorization === `Bearer ${ADMIN_TOKEN}`));
    mock.state.wolLoaded = false;
    const s = await ok(plugin, "ha_status");
    assert.equal(s.wake_on_lan_service, false);
    assert.match(s.next_step, /Add integration/);
  });

  test("wol_targets lists the entities and the defaults", async () => {
    await start({ HA_WOL_MAC: "00-11-22-33-44-55", HA_WOL_ENTITY: "button.pc" });
    assert.deepEqual(await ok(plugin, "wol_targets"), {
      entities: [
        { entity_id: "button.pc", name: "PC", state: "unknown" },
        { entity_id: "switch.pc", name: "PC switch", state: "off", assumed_state: true },
        { entity_id: "button.offline", name: "Offline", state: "unavailable" },
      ],
      default_entity: "button.pc",
      default_mac: MAC,
      wake_on_lan_service: true,
      warnings: [],
    });
  });

  test("wake_machine by MAC calls send_magic_packet", async () => {
    await start();
    const r = await ok(plugin, "wake_machine", { mac: "0011.2233.4455", broadcast_address: "192.168.1.255" });
    const data = { mac: MAC, broadcast_address: "192.168.1.255" };
    assert.equal(r.sent, true);
    assert.equal(r.source, "argument");
    assert.deepEqual(r.called, { method: "POST", path: "/api/services/wake_on_lan/send_magic_packet", data });
    assert.deepEqual(posts(), [{ path: "/api/services/wake_on_lan/send_magic_packet", body: data }]);
  });

  test("wake_machine by entity presses the button or turns on the switch", async () => {
    await start();
    await ok(plugin, "wake_machine", { entity: "button.pc" });
    await ok(plugin, "wake_machine", { entity: "Switch.PC" });
    assert.deepEqual(posts(), [
      { path: "/api/services/button/press", body: { entity_id: "button.pc" } },
      { path: "/api/services/switch/turn_on", body: { entity_id: "switch.pc" } },
    ]);
  });

  test("wake_machine without arguments prefers HA_WOL_ENTITY", async () => {
    await start({ HA_WOL_ENTITY: "switch.pc", HA_WOL_MAC: MAC });
    assert.equal((await ok(plugin, "wake_machine")).source, "secret");
    await ok(plugin, "wake_machine", { broadcast_address: "10.0.0.255" });
    assert.deepEqual(posts(), [
      { path: "/api/services/switch/turn_on", body: { entity_id: "switch.pc" } },
      { path: "/api/services/wake_on_lan/send_magic_packet", body: { mac: MAC, broadcast_address: "10.0.0.255" } },
    ]);
  });

  test("wake_machine without arguments falls back to HA_WOL_MAC", async () => {
    await start({ HA_WOL_MAC: MAC });
    await ok(plugin, "wake_machine");
    assert.deepEqual(posts(), [{ path: "/api/services/wake_on_lan/send_magic_packet", body: { mac: MAC } }]);
  });

  test("wake_machine refuses bad arguments without a request", async () => {
    await start();
    await fails(plugin, "wake_machine", {}, /No computer to wake/);
    await fails(plugin, "wake_machine", { broadcast_address: "10.0.0.255" }, /needs a MAC address/);
    await fails(plugin, "wake_machine", { entity: "button.pc", mac: MAC }, /not both/);
    await fails(plugin, "wake_machine", { entity: "button.pc", broadcast_address: "10.0.0.255" }, /only with a MAC/);
    await fails(plugin, "wake_machine", { mac: "00:11:22" }, /not a MAC address/);
    await fails(plugin, "wake_machine", { mac: MAC, broadcast_address: "10.0.0" }, /IPv4/);
    await fails(plugin, "wake_machine", { entity: "lock.door" }, /button\.\* or switch\.\*/);
    await fails(plugin, "wake_machine", { entity_id: "button.pc" }, /Unknown argument entity_id/);
    assert.deepEqual(mock.state.requests, []);
  });

  test("wake_machine touches only Wake on LAN entities that exist", async () => {
    await start();
    await fails(plugin, "wake_machine", { entity: "switch.heater" }, /does not belong to the Wake on LAN integration/);
    await fails(plugin, "wake_machine", { entity: "button.missing" }, /has no entity button\.missing/);
    await fails(plugin, "wake_machine", { entity: "button.offline" }, /unavailable/);
    assert.deepEqual(posts(), []);
  });

  test("HA_WOL_ENTITY may be an entity of another integration", async () => {
    await start({ HA_WOL_ENTITY: "switch.heater" });
    await ok(plugin, "wake_machine", { entity: "switch.heater" });
    assert.deepEqual(posts(), [{ path: "/api/services/switch/turn_on", body: { entity_id: "switch.heater" } }]);
  });

  test("a token of a plain user wakes only the default entity and MACs", async () => {
    await start({ HA_TOKEN: USER_TOKEN, HA_WOL_ENTITY: "button.pc" });
    const targets = await ok(plugin, "wol_targets");
    assert.deepEqual(targets.entities, []);
    assert.equal(targets.default_entity, "button.pc");
    assert.match(targets.warnings[0], /token is valid.*administrator/);
    await fails(plugin, "wake_machine", { entity: "switch.pc" }, /cannot verify.*HA_WOL_ENTITY/);
    assert.deepEqual(posts(), []);
    await ok(plugin, "wake_machine");
    await ok(plugin, "wake_machine", { mac: MAC });
    assert.equal(posts().length, 2);
  });

  test("a missing integration stops wake_machine by MAC", async () => {
    await start();
    mock.state.wolLoaded = false;
    await fails(plugin, "wake_machine", { mac: MAC }, /Not sent\. The Wake on LAN integration is not loaded/);
    assert.deepEqual(posts(), []);
  });

  test("ha_entity_state returns only safe attributes", async () => {
    await start();
    const time = "2026-12-18T10:00:00+00:00";
    assert.deepEqual(await ok(plugin, "ha_entity_state", { entity_id: "binary_sensor.pc" }), {
      entity_id: "binary_sensor.pc",
      state: "on",
      last_changed: time,
      last_updated: time,
      attributes: { friendly_name: "PC ping", device_class: "connectivity" },
    });
    assert.deepEqual((await ok(plugin, "ha_entity_state", { entity_id: "camera.door" })).attributes, { friendly_name: "Door" });
    await fails(plugin, "ha_entity_state", { entity_id: "sensor.missing" }, /has no entity/);
    await fails(plugin, "ha_entity_state", { entity_id: "../config" }, /<domain>\.<name>/);
    await fails(plugin, "ha_entity_state", {}, /entity_id is required/);
  });

  test("an invalid token says how to create a new one", async () => {
    await start({ HA_TOKEN: "wrong-token-value" });
    for (const [name, args] of [["ha_status", {}], ["wol_targets", {}], ["ha_entity_state", { entity_id: "button.pc" }]]) {
      const t = await fails(plugin, name, args, /HTTP 401.*not valid.*Security → Long-lived access tokens/);
      assert.ok(!t.includes("wrong-token-value"));
    }
    assert.ok(!plugin.logs().includes("wrong-token-value"));
  });

  test("redirects, bans, foreign pages and server errors have their own messages", async () => {
    await start();
    mock.state.override = () => ({ status: 301, headers: { location: "https://ha.example.com/api/?t=1" }, text: "" });
    await fails(plugin, "ha_status", {}, /redirects to https:\/\/ha\.example\.com \(HTTP 301\)/);
    assert.equal(mock.state.requests.length, 1);
    mock.state.override = () => ({ status: 403, text: "403: Forbidden" });
    await fails(plugin, "ha_status", {}, /banned/);
    mock.state.override = () => ({ status: 200, text: "<html>login</html>" });
    await fails(plugin, "ha_status", {}, /no JSON/);
    mock.state.override = (r) => (r.path.endsWith("send_magic_packet") ? { status: 500, text: JSON.stringify({ message: `Invalid MAC ${ADMIN_TOKEN}` }) } : undefined);
    const t = await fails(plugin, "wake_machine", { mac: MAC }, /HTTP 500\): Invalid MAC \[token\]/);
    assert.doesNotMatch(t, /not certain/);
  });

  test("a lost answer to the wake call is reported as uncertain and not repeated", async () => {
    await start({ HA_TIMEOUT_MS: "500" });
    for (const outcome of ["hang", "drop"]) {
      mock.state.requests.length = 0;
      mock.state.override = (r) => (r.path.endsWith("send_magic_packet") ? outcome : undefined);
      await fails(plugin, "wake_machine", { mac: MAC }, /Cannot reach Home Assistant[\s\S]*not certain whether the magic packet was sent/);
      assert.equal(posts().length, 1);
    }
  });

  test("an unreachable address and an invalid HA_URL say what to check", async () => {
    await start({ HA_URL: `http://127.0.0.1:${await freePort()}` });
    await fails(plugin, "ha_status", {}, /ECONNREFUSED[\s\S]*Docker host/);
    await stopPlugin(plugin);
    await start({ HA_URL: "http://user:hunter2@127.0.0.1" });
    assert.ok(!(await fails(plugin, "ha_status", {}, /HA_URL is not a valid address/)).includes("hunter2"));
  });
});
