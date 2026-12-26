// WorkMux plugin: Wake on LAN and entity states through the Home Assistant REST API behind a streamable
// HTTP MCP endpoint.
//
// Tools:
//   ha_status        connection and token check, Home Assistant version, is wake_on_lan available
//   wol_targets      Wake on LAN buttons and switches in Home Assistant and the defaults from the access
//   wake_machine     send the magic packet through an entity or wake_on_lan.send_magic_packet
//   ha_entity_state  state of one entity, to check that the computer came up
//
// There is deliberately no generic service call: Home Assistant also opens locks and garages. wake_machine only
// touches entities of the wake_on_lan integration and the one the owner put into HA_WOL_ENTITY.
// HA_TOKEN is never logged or returned.

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

import { isEntityId, isWakeEntityId, normalizeBaseUrl, normalizeMac } from "./lib.mjs";

// ---------------------------------------------------------------------------------------------
// Configuration

const env = process.env;
const HOST = env.HOST || "0.0.0.0";
const PORT = Number(env.PORT || 8080);
const MCP_PATH = env.MCP_PATH || "/mcp";
const VERSION = "1.0.0";
const HA_TIMEOUT_MS = Number(env.HA_TIMEOUT_MS || 10_000);
const HA_MESSAGE_LIMIT = 300;
const SESSION_IDLE_MS = Number(env.SESSION_IDLE_MINUTES || 60) * 60_000;
const MAX_SESSIONS = Number(env.MAX_SESSIONS || 16);
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const log = (...args) => console.error(new Date().toISOString(), ...args);

function scrub(text) {
  const token = env.HA_TOKEN?.trim();
  return token ? String(text).split(token).join("[token]") : String(text);
}

// ---------------------------------------------------------------------------------------------
// Home Assistant REST API

const TOKEN_STEPS = "in Home Assistant open your profile (bottom left) → Security → Long-lived access tokens → Create token";

const SETUP_TEXT = [
  "Set it up once:",
  `1. Create a token: ${TOKEN_STEPS}. Use an administrator account, so wol_targets can list the Wake on LAN entities.`,
  "2. In WorkMux fill in the Home Assistant access (Project settings → Plugins → Home Assistant): the address HA_URL (e.g. http://192.168.1.10:8123 or https://xxx.ui.nabu.casa), the token HA_TOKEN and, optionally, HA_WOL_ENTITY or HA_WOL_MAC of the computer to wake by default.",
  "3. The plugin's Docker host must reach that address: pin the plugin to a Docker host in the same network as Home Assistant, or use a public HTTPS URL.",
].join("\n");

const ENABLE_WOL_TEXT =
  "The Wake on LAN integration is not loaded in Home Assistant. Turn it on: Settings → Devices & services → Add integration → Wake on LAN, and enter the MAC address of the computer; or add the line `wake_on_lan:` to configuration.yaml and restart Home Assistant.";

class ToolError extends Error {}

class HaError extends ToolError {
  // maybeSent: the request may have been carried out although no valid answer came back.
  constructor(message, { status, maybeSent = false } = {}) {
    super(message);
    this.status = status;
    this.maybeSent = maybeSent;
  }
}

class PermissionError extends HaError {}

function haConfig() {
  const missing = ["HA_URL", "HA_TOKEN"].filter((k) => !env[k]?.trim());
  if (missing.length) throw new ToolError(`Home Assistant is not configured: ${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not set.\n${SETUP_TEXT}`);
  // The value is not repeated: it may hold a password or a token pasted into the wrong field.
  const url = normalizeBaseUrl(env.HA_URL.trim());
  if (!url) throw new ToolError("HA_URL is not a valid address. Use http:// or https:// with the host and port and no user name or password, e.g. http://192.168.1.10:8123.");
  const token = env.HA_TOKEN.trim();
  if (!/^[\x21-\x7e]+$/.test(token)) throw new ToolError(`HA_TOKEN contains characters a token cannot have. Copy the token again, or create a new one: ${TOKEN_STEPS}.`);
  return { url, token };
}

function networkError(cfg, err) {
  const code = err?.cause?.code || err?.code || "";
  const { hostname } = new URL(cfg.url);
  if (["ENOTFOUND", "EAI_AGAIN"].includes(code)) {
    const mdns = hostname.endsWith(".local") ? " .local names are mDNS and usually do not resolve inside a container: use the IP address of Home Assistant in HA_URL." : " Check the host name in HA_URL, or use the IP address.";
    return new HaError(`Cannot resolve the name ${hostname} (${code}).${mdns}`);
  }
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO|EPROTO/.test(code)) {
    return new HaError(`The TLS connection to ${cfg.url} failed (${code}). Check that HA_URL uses the right scheme (http or https) and that the certificate is valid for ${hostname} and issued by a public authority; certificate checks cannot be turned off.`);
  }
  const timedOut = err?.name === "TimeoutError" || ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(code);
  const neverConnected = ["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(code);
  return new HaError(
    [
      `Cannot reach Home Assistant at ${cfg.url} (${timedOut ? "no answer in time" : code || err?.cause?.message || err?.message}).`,
      "Check that:",
      "- Home Assistant is running and HA_URL has the right address and port (8123 by default),",
      "- the plugin runs on a Docker host that reaches this address (pin it to a Docker host in the same network as Home Assistant), or HA_URL is a public HTTPS URL.",
    ].join("\n"),
    { maybeSent: !neverConnected },
  );
}

function haMessage(text) {
  try {
    const { message } = JSON.parse(text);
    return typeof message === "string" ? message.slice(0, HA_MESSAGE_LIMIT) : "";
  } catch {
    return "";
  }
}

// Any valid token may read these, so a 401 there is always the token.
const TOKEN_ONLY_PATHS = new Set(["/api/", "/api/config", "/api/services"]);

async function statusError(cfg, res, method, path, text, signal) {
  const { status } = res;
  const what = `${method} ${path}`;
  const message = haMessage(text);
  const detail = message ? `: ${message}` : "";
  if (status >= 300 && status < 400) {
    const target = URL.parse(res.headers.get("location") || "", cfg.url)?.origin;
    return new HaError(`${cfg.url} redirects${target ? ` to ${target}` : ""} (HTTP ${status}). Set HA_URL to the final address of Home Assistant; the plugin does not follow redirects with the token.`, { status });
  }
  if (status === 401) {
    if (TOKEN_ONLY_PATHS.has(path)) return new HaError(`Home Assistant refused the token (HTTP 401): HA_TOKEN is not valid. Create a new one (${TOKEN_STEPS}) and update HA_TOKEN in the plugin's Home Assistant access in WorkMux.`, { status: 401 });
    // Home Assistant answers 401 also to a valid token without the permission.
    await haRequest(cfg, "GET", "/api/", { signal });
    return new PermissionError(`The token is valid, but its user may not call ${what} (HTTP 401). Use a token of a Home Assistant administrator.`, { status });
  }
  if (status === 403) return new HaError(`Home Assistant refused the connection (HTTP 403). The IP address of the plugin may be banned after failed logins (ip_bans.yaml in the Home Assistant configuration), or a proxy in front of it blocks the request.`, { status });
  if (status === 400) return new HaError(`Home Assistant rejected ${what} (HTTP 400)${detail || ". If HA_URL goes through a reverse proxy, check http.trusted_proxies in the Home Assistant configuration"}.`, { status });
  if (status === 404) return new HaError(`${what} was not found (HTTP 404)${detail}. Check that HA_URL is the address of Home Assistant itself.`, { status });
  return new HaError(`Home Assistant failed on ${what} (HTTP ${status})${detail}.`, { status, maybeSent: status >= 502 });
}

// No retries: repeated 401s can get the plugin's IP address banned by Home Assistant.
async function haRequest(cfg, method, path, { body, signal }) {
  let res;
  let text;
  try {
    res = await fetch(cfg.url + path, {
      method,
      headers: { authorization: `Bearer ${cfg.token}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(HA_TIMEOUT_MS)]),
    });
    text = await res.text();
  } catch (err) {
    throw networkError(cfg, err);
  }
  if (!res.ok) throw await statusError(cfg, res, method, path, text, signal);
  try {
    return JSON.parse(text);
  } catch {
    throw new HaError(`${cfg.url} did not answer ${method} ${path} like Home Assistant (no JSON). HA_URL may point to another service or to the login page of a proxy.`, { maybeSent: true });
  }
}

async function hasWolService(cfg, signal) {
  const domains = await haRequest(cfg, "GET", "/api/services", { signal });
  return Boolean(domains.find((d) => d.domain === "wake_on_lan")?.services.send_magic_packet);
}

// States do not say which integration an entity comes from; only a template does, and only for an administrator.
async function wolEntityIds(cfg, signal) {
  const ids = await haRequest(cfg, "POST", "/api/template", { body: { template: "{{ integration_entities('wake_on_lan') | to_json }}" }, signal });
  return ids.filter(isWakeEntityId);
}

async function entityState(cfg, entityId, signal) {
  try {
    return await haRequest(cfg, "GET", `/api/states/${entityId}`, { signal });
  } catch (err) {
    if (err instanceof HaError && err.status === 404 && err.message.includes("Entity not found")) throw new ToolError(`Home Assistant has no entity ${entityId}. Check the id in Settings → Devices & services → Entities.`);
    throw err;
  }
}

async function callService(cfg, domain, service, data, signal) {
  const path = `/api/services/${domain}/${service}`;
  try {
    await haRequest(cfg, "POST", path, { body: data, signal });
  } catch (err) {
    if (err instanceof HaError && err.maybeSent) err.message += "\nIt is not certain whether the magic packet was sent: check the computer before you try again.";
    throw err;
  }
  return { method: "POST", path, data };
}

// ---------------------------------------------------------------------------------------------
// Tools

function optionalString(args, key) {
  if (args[key] === undefined) return undefined;
  if (typeof args[key] !== "string" || !args[key].trim()) throw new ToolError(`${key} must be a non-empty string`);
  return args[key].trim();
}

function defaultEntity() {
  const entity = env.HA_WOL_ENTITY?.trim().toLowerCase();
  if (!entity) return null;
  if (!isWakeEntityId(entity)) throw new ToolError("HA_WOL_ENTITY is not a button.* or switch.* entity id, e.g. button.my_pc.");
  return entity;
}

function defaultMac() {
  const value = env.HA_WOL_MAC?.trim();
  if (!value) return null;
  const mac = normalizeMac(value);
  if (!mac) throw new ToolError("HA_WOL_MAC is not a MAC address, e.g. 00:11:22:33:44:55.");
  return mac;
}

async function haStatus(signal) {
  const cfg = haConfig();
  await haRequest(cfg, "GET", "/api/", { signal });
  const { version } = await haRequest(cfg, "GET", "/api/config", { signal });
  if (typeof version !== "string") throw new ToolError(`${cfg.url} answers, but not like Home Assistant (no version). Check HA_URL.`);
  const wolService = await hasWolService(cfg, signal);
  return { connected: true, version, wake_on_lan_service: wolService, ...(!wolService && { next_step: ENABLE_WOL_TEXT }) };
}

async function wolTargets(signal) {
  const cfg = haConfig();
  const warnings = [];
  const orWarning = (fn, fallback) => {
    try {
      return fn();
    } catch (err) {
      warnings.push(err.message);
      return fallback;
    }
  };
  const default_entity = orWarning(defaultEntity, null);
  const default_mac = orWarning(defaultMac, null);
  const wolService = await hasWolService(cfg, signal);
  if (!wolService) warnings.push(ENABLE_WOL_TEXT);
  let entities = [];
  try {
    const states = await Promise.all((await wolEntityIds(cfg, signal)).map((id) => entityState(cfg, id, signal)));
    entities = states.map((s) => ({ entity_id: s.entity_id, name: s.attributes.friendly_name, state: s.state, assumed_state: s.attributes.assumed_state }));
  } catch (err) {
    if (!(err instanceof PermissionError)) throw err;
    warnings.push(`The Wake on LAN entities cannot be listed. ${err.message} The default target works without it.`);
  }
  return { entities, default_entity, default_mac, wake_on_lan_service: wolService, warnings };
}

// Without this check the tool would switch any button or switch in the house.
async function assertWakeEntity(cfg, entity, signal) {
  if (entity === env.HA_WOL_ENTITY?.trim().toLowerCase()) return;
  let ids;
  try {
    ids = await wolEntityIds(cfg, signal);
  } catch (err) {
    if (!(err instanceof PermissionError)) throw err;
    throw new ToolError(`Not sent: cannot verify that ${entity} belongs to the Wake on LAN integration. ${err.message} Or set HA_WOL_ENTITY in the plugin's Home Assistant access to this entity.`);
  }
  if (!ids.includes(entity)) throw new ToolError(`Not sent: ${entity} does not belong to the Wake on LAN integration. Only its buttons and switches (see wol_targets) and the entity in HA_WOL_ENTITY can be used.`);
}

async function wakeByEntity(cfg, entity, signal) {
  // Home Assistant answers 200 to a service call on a missing or unavailable entity, so check it first.
  const { state } = await entityState(cfg, entity, signal);
  await assertWakeEntity(cfg, entity, signal);
  if (state === "unavailable") throw new ToolError(`Not sent: ${entity} is unavailable in Home Assistant. Check its integration in Settings → Devices & services.`);
  const [domain, service] = entity.startsWith("button.") ? ["button", "press"] : ["switch", "turn_on"];
  return callService(cfg, domain, service, { entity_id: entity }, signal);
}

async function wakeByMac(cfg, mac, broadcastAddress, signal) {
  if (!(await hasWolService(cfg, signal))) throw new ToolError(`Not sent. ${ENABLE_WOL_TEXT}`);
  return callService(cfg, "wake_on_lan", "send_magic_packet", { mac, ...(broadcastAddress && { broadcast_address: broadcastAddress }) }, signal);
}

async function wakeMachine(a, signal) {
  const cfg = haConfig();
  const entityArg = optionalString(a, "entity")?.toLowerCase();
  const macArg = optionalString(a, "mac");
  const broadcastAddress = optionalString(a, "broadcast_address");
  if (entityArg && macArg) throw new ToolError("Pass either entity or mac, not both.");
  if (entityArg && broadcastAddress) throw new ToolError("broadcast_address works only with a MAC address; an entity has its own broadcast address set in Home Assistant.");
  if (entityArg && !isWakeEntityId(entityArg)) throw new ToolError("entity must be a button.* or switch.* entity id, e.g. button.my_pc (see wol_targets).");
  if (broadcastAddress && !isIPv4(broadcastAddress)) throw new ToolError("broadcast_address must be an IPv4 address, e.g. 192.168.1.255.");
  const macFromArg = macArg && normalizeMac(macArg);
  if (macArg && !macFromArg) throw new ToolError(`${JSON.stringify(macArg)} is not a MAC address, e.g. 00:11:22:33:44:55.`);

  const fromArgument = Boolean(entityArg || macArg);
  const entity = entityArg || (macArg || broadcastAddress ? null : defaultEntity());
  const mac = entity ? null : macFromArg || defaultMac();
  if (!entity && !mac) {
    throw new ToolError(
      broadcastAddress
        ? "broadcast_address needs a MAC address: pass mac, or set HA_WOL_MAC in the plugin's Home Assistant access."
        : "No computer to wake: pass entity (see wol_targets) or mac, or set HA_WOL_ENTITY or HA_WOL_MAC in the plugin's Home Assistant access in WorkMux (Project settings → Plugins → Home Assistant).",
    );
  }
  const called = entity ? await wakeByEntity(cfg, entity, signal) : await wakeByMac(cfg, mac, broadcastAddress, signal);
  return {
    sent: true,
    called,
    source: fromArgument ? "argument" : "secret",
    note: "Home Assistant accepted the call. It does not mean the computer is running: give it a minute or two and check it with ha_entity_state (a ping binary_sensor) or its machine in WorkMux.",
  };
}

// Only these fields: attributes of other entities carry access tokens (camera) or a position (person).
async function haEntityState(a, signal) {
  const cfg = haConfig();
  const entityId = optionalString(a, "entity_id")?.toLowerCase();
  if (!entityId || !isEntityId(entityId)) throw new ToolError("entity_id is required as <domain>.<name>, e.g. binary_sensor.my_pc.");
  const s = await entityState(cfg, entityId, signal);
  const { friendly_name, device_class, assumed_state } = s.attributes;
  return { entity_id: s.entity_id, state: s.state, last_changed: s.last_changed, last_updated: s.last_updated, attributes: { friendly_name, device_class, assumed_state } };
}

// ---------------------------------------------------------------------------------------------
// MCP tools

const INSTRUCTIONS = [
  "Wake a computer through Home Assistant (Wake on LAN) and read the state of an entity.",
  "Call wake_machine only when the user asks for it. sent: true means Home Assistant accepted the call, not that the computer runs: check it with ha_entity_state or its machine in WorkMux before you say it is on.",
  "When a tool returns an error, pass its steps to the user; do not retry in a loop.",
].join("\n");

const TOOLS = [
  {
    name: "ha_status",
    title: "Home Assistant connection",
    description: "Check the connection and the token. Returns {connected, version, wake_on_lan_service}; when the Wake on LAN integration is not loaded, next_step says how to turn it on.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "wol_targets",
    title: "Computers that can be woken",
    description: "List the button.* and switch.* entities of the Wake on LAN integration (entity_id, name, state, assumed_state) and the defaults of wake_machine (default_entity, default_mac). Listing the entities needs an administrator's token; otherwise warnings say so.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "wake_machine",
    title: "Wake a computer",
    description:
      "Send a Wake on LAN magic packet through Home Assistant: by an entity of the Wake on LAN integration, or by a MAC address. Without entity and mac it uses HA_WOL_ENTITY of the plugin's access, else HA_WOL_MAC. " +
      "Returns {sent, called: {method, path, data}, source, note}; the packet has no answer, so check afterwards that the computer came up. Only when the user asks.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        entity: { type: "string", description: "button.* or switch.* entity from wol_targets, e.g. button.my_pc (not together with mac)" },
        mac: { type: "string", description: "MAC address of the computer, e.g. 00:11:22:33:44:55 (not together with entity)" },
        broadcast_address: { type: "string", description: "IPv4 broadcast address of the computer's network, e.g. 192.168.1.255; only with a MAC address (mac or HA_WOL_MAC). Default 255.255.255.255" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "ha_entity_state",
    title: "State of an entity",
    description: "State of one Home Assistant entity, e.g. the ping binary_sensor of the computer (on = it answers). Returns {entity_id, state, last_changed, last_updated, attributes: {friendly_name, device_class, assumed_state}}; assumed_state: true means Home Assistant only guesses the state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["entity_id"],
      properties: { entity_id: { type: "string", description: "Entity id, e.g. binary_sensor.my_pc" } },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

const errorResult = (text) => ({ content: [{ type: "text", text: scrub(text) }], isError: true });
const jsonResult = (obj) => ({ content: [{ type: "text", text: scrub(JSON.stringify(obj, null, 2)) }] });

async function callTool(name, a, extra) {
  const args = a || {};
  const signal = extra.signal;
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return errorResult(`Unknown tool ${name}`);
  // A misspelled argument (entity_id for entity) must not wake the default computer instead.
  const unknown = Object.keys(args).filter((k) => !Object.hasOwn(tool.inputSchema.properties, k));
  if (unknown.length) throw new ToolError(`Unknown argument ${unknown.join(", ")}; ${name} takes ${Object.keys(tool.inputSchema.properties).join(", ") || "no arguments"}.`);
  if (name === "ha_status") return jsonResult(await haStatus(signal));
  if (name === "wol_targets") return jsonResult(await wolTargets(signal));
  if (name === "wake_machine") return jsonResult(await wakeMachine(args, signal));
  return jsonResult(await haEntityState(args, signal));
}

function createMcpServer() {
  const server = new Server({ name: "homeassistant", version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    try {
      return await callTool(req.params.name, req.params.arguments, extra);
    } catch (err) {
      if (err instanceof ToolError) return errorResult(err.message);
      log(`tool ${req.params.name} failed:`, scrub(err?.message));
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
  httpServer.close();
  httpServer.closeAllConnections?.();
  await Promise.allSettled([...sessions.keys()].map((id) => closeSession(id, signal)));
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// ---------------------------------------------------------------------------------------------
// Start

httpServer.listen(PORT, HOST, () => log(`homeassistant MCP on http://${HOST}:${PORT}${MCP_PATH}`));
