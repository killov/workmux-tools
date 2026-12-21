// In-memory mock of the Home Assistant REST API the plugin calls, for tests and QA without Home Assistant.
//
//   node test/mock-ha.mjs [port]   -> serves http://0.0.0.0:<port>/api/ (default 8123)
//   GET /_state                    -> the recorded requests
//
// Tokens: "mock-admin" is an administrator, "mock-user" a plain user (401 on /api/template, as in Home Assistant),
// anything else is refused.

import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const ADMIN_TOKEN = "mock-admin";
export const USER_TOKEN = "mock-user";

const entity = (entity_id, state, attributes) => ({ entity_id, state, attributes, last_changed: "2026-12-18T10:00:00+00:00", last_updated: "2026-12-18T10:00:00+00:00", context: { id: "ctx" } });

const freshState = () => ({
  requests: [], // { method, path, body, authorization }
  wolLoaded: true,
  wolEntities: ["button.pc", "switch.pc", "button.offline"],
  entities: [
    entity("button.pc", "unknown", { friendly_name: "PC" }),
    entity("switch.pc", "off", { friendly_name: "PC switch", assumed_state: true }),
    entity("button.offline", "unavailable", { friendly_name: "Offline" }),
    entity("switch.heater", "off", { friendly_name: "Heater" }),
    entity("binary_sensor.pc", "on", { friendly_name: "PC ping", device_class: "connectivity", round_trip_time_avg: 1.2 }),
    entity("camera.door", "idle", { friendly_name: "Door", access_token: "camera-secret" }),
  ],
  // (request) => { status, headers?, text } | "hang" | "drop" | undefined; overrides the answer.
  override: null,
});

function answer(state, { method, path, body, authorization }) {
  const json = (value, status = 200) => ({ status, text: JSON.stringify(value) });
  const token = authorization?.replace(/^Bearer /, "");
  if (![ADMIN_TOKEN, USER_TOKEN].includes(token)) return { status: 401, text: "401: Unauthorized" };
  if (method === "GET" && path === "/api/") return json({ message: "API running." });
  if (method === "GET" && path === "/api/config") return json({ version: "2026.12.3", latitude: 50.1, longitude: 14.4 });
  if (method === "GET" && path === "/api/services") {
    return json([{ domain: "button", services: { press: {} } }, ...(state.wolLoaded ? [{ domain: "wake_on_lan", services: { send_magic_packet: {} } }] : [])]);
  }
  if (method === "GET" && path.startsWith("/api/states/")) {
    const found = state.entities.find((e) => e.entity_id === path.slice("/api/states/".length));
    return found ? json(found) : json({ message: "Entity not found." }, 404);
  }
  if (method === "POST" && path === "/api/template") {
    if (token !== ADMIN_TOKEN) return { status: 401, text: "401: Unauthorized" };
    return body.template === "{{ integration_entities('wake_on_lan') | to_json }}" ? json(state.wolEntities) : json({ message: "unexpected template" }, 400);
  }
  if (method === "POST" && path === "/api/services/wake_on_lan/send_magic_packet") return state.wolLoaded ? json([]) : { status: 400, text: "400: Bad Request" };
  if (method === "POST" && ["/api/services/button/press", "/api/services/switch/turn_on"].includes(path)) return json([]);
  return { status: 404, text: "404: Not Found" };
}

export function startMock(port = 0, host = "0.0.0.0") {
  const state = freshState();
  const server = createServer(async (req, res) => {
    if (req.url === "/_state") return res.end(JSON.stringify(state.requests));
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const request = { method: req.method, path: req.url, body: raw ? JSON.parse(raw) : undefined, authorization: req.headers.authorization };
    state.requests.push(request);
    const result = state.override?.(request) ?? answer(state, request);
    if (result === "hang") return;
    if (result === "drop") return req.socket.destroy();
    res.writeHead(result.status, result.headers);
    res.end(result.text);
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve({ server, state, port: server.address().port })));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { port } = await startMock(Number(process.argv[2] || 8123));
  console.log(`mock Home Assistant on http://0.0.0.0:${port}/api/ (requests: /_state)`);
}
