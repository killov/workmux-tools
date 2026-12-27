// GENERATED from craft-common/gui/control.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The control port of an application that runs in a browser: `<app>-cli mcp` in bridge mode connects here as it would to
// the desktop application, and every request goes on to the page (browser.mjs).
//
// One JSON object per line: {id, token, method, params} -> {id, ok, result | error}. The CLI sends a request again when the
// connection fails or no answer comes within 90 s, so a connection is never closed under a request and `handle` has to
// answer earlier than that, also when the page is gone.
//
// The CLI gets the token in its environment, or reads it from a file in XDG_RUNTIME_DIR (`gui.bridge.tokenFile`), which only
// the plugin's user can read and which ends with the port. A CLI that knows no token (`gui.bridge.token` is false) is let in
// without one, as the desktop application does it; the port is on loopback.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";

/** `handle(method, params)` resolves with {ok, result} or {ok: false, error} and never rejects. */
export async function startControl(handle, { bridge: { tokenFile, token: takesToken = true }, stateDir }) {
  const token = randomBytes(32).toString("hex");
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket)).on("error", () => {});
    createInterface({ input: socket }).on("line", async (line) => {
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        return socket.destroy(); // not the CLI
      }
      const answer = !takesToken || request.token === token ? await handle(request.method, request.params ?? {}) : { ok: false, error: "bad token" };
      if (socket.writable) socket.write(`${JSON.stringify({ id: request.id, ...answer })}\n`);
    });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const runDir = tokenFile && fs.mkdtempSync(path.join(stateDir, "control-"));
  if (runDir) fs.writeFileSync(path.join(runDir, tokenFile.replace("{port}", port)), token, { mode: 0o600 });
  return {
    port,
    token,
    env: runDir ? { XDG_RUNTIME_DIR: runDir } : {},
    close() {
      if (runDir) fs.rmSync(runDir, { recursive: true, force: true });
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
