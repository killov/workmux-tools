// Stands in for the proxy of WorkMux before ui.port: it adds the token and the role, and serves the page under a prefix.
//   http://127.0.0.1:<port>/control/…   a person who may work in the window
//   http://127.0.0.1:<port>/view/…      one who only watches
//   http://127.0.0.1:<port>/framed/<name>/   the same page in an iframe, as WorkMux shows it, with its Permissions-Policy
// By hand, e.g. against a container: node test/proxy.mjs http://niimbot:8081 <token> [port]

import http from "node:http";
import { fileURLToPath } from "node:url";

// What app.workmux.com sent on 2026-12-27, as far as it matters here.
const WORKMUX_POLICY = "usb=(), serial=(), clipboard-read=(self), clipboard-write=(self), fullscreen=(self)";

export async function startProxy(target, token, port = 0) {
  const route = (url) => {
    const [, role, rest] = url.match(/^\/(control|view)(\/.*)$/) ?? [];
    return role && { path: rest, headers: { "x-workmux-ui-token": token, "x-workmux-ui-role": role } };
  };
  const forward = (req, { path, headers }) => http.request(new URL(path, target), { method: req.method, headers: { ...req.headers, ...headers } });

  const server = http.createServer((req, res) => {
    const [, framed] = req.url.match(/^\/framed\/(control|view)\/$/) ?? [];
    if (framed) return res.writeHead(200, { "content-type": "text/html", "permissions-policy": WORKMUX_POLICY }).end(`<!doctype html><style>body,iframe{margin:0;border:0;width:100%;height:98vh}</style><iframe src="/${framed}/" allow="clipboard-read; clipboard-write; fullscreen"></iframe>`);
    const to = route(req.url);
    if (!to) return res.writeHead(404).end();
    const out = forward(req, to).on("error", () => res.destroy());
    out.on("response", (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    req.pipe(out);
  });
  server.on("upgrade", (req, socket, head) => {
    const to = route(req.url);
    if (!to) return socket.destroy();
    const out = forward(req, to);
    socket.on("error", () => out.destroy());
    out.on("error", () => socket.destroy());
    out.on("response", () => socket.destroy());
    out.on("upgrade", (answer, upstream, rest) => {
      upstream.on("error", () => socket.destroy()).on("close", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
      const lines = Object.entries(answer.headers).map(([name, value]) => `${name}: ${value}`);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`);
      socket.write(rest);
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    out.end();
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [target, token, port] = process.argv.slice(2);
  console.log(`${(await startProxy(target, token, Number(port ?? 0))).url}control/`);
}
