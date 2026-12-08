// Mock Bambu Lab printer in LAN mode for npm test: MQTT over TLS (aedes) and an implicit-TLS FTP server that
// accepts STOR. Both use a throwaway self-signed certificate, like the printer.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

import { Aedes } from "aedes";

function selfSigned() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-printer-"));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=mock-printer"], { stdio: "ignore" });
  const pair = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  fs.rmSync(dir, { recursive: true, force: true });
  return pair;
}

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

// options.rejectCommands: answer every print command with result "failed" (Developer Mode off).
export async function startMockPrinter({ serial, accessCode, rejectCommands = false }) {
  const creds = selfSigned();
  const state = {
    gcode_state: "IDLE",
    mc_percent: 0,
    mc_remaining_time: 0,
    layer_num: 0,
    total_layer_num: 0,
    subtask_name: "",
    nozzle_temper: 24.5,
    nozzle_target_temper: 0,
    bed_temper: 23,
    bed_target_temper: 0,
    chamber_temper: 22,
    wifi_signal: "-45dBm",
    print_error: 0,
    hms: [],
    ams: { ams: [{ id: "0", humidity: "4", temp: "24.1", tray: [{ id: "0", tray_type: "PLA", tray_sub_brands: "PLA Basic", tray_color: "F2754EFF", remain: 80 }, { id: "1" }] }] },
    vt_tray: { id: "254", tray_type: "PETG", tray_color: "000000FF", remain: -1 },
  };
  const requests = [];
  const uploads = new Map();
  const connections = { mqtt: 0, ftp: 0 };

  const broker = await Aedes.createBroker();
  broker.authenticate = (client, username, password, done) => {
    if (username === "bblp" && password?.toString() === accessCode) return done(null, true);
    done(Object.assign(new Error("Not authorized"), { returnCode: 5 }), false);
  };
  const report = (print) => broker.publish({ topic: `device/${serial}/report`, payload: Buffer.from(JSON.stringify({ print })), qos: 0, retain: false }, () => {});
  broker.on("publish", (packet, client) => {
    if (!client || packet.topic !== `device/${serial}/request`) return;
    const msg = JSON.parse(packet.payload.toString());
    requests.push(msg);
    if (msg.pushing?.command === "pushall") return report({ command: "push_status", ...state });
    if (msg.info?.command === "get_version") {
      return broker.publish({ topic: `device/${serial}/report`, payload: Buffer.from(JSON.stringify({ info: { command: "get_version", sequence_id: msg.info.sequence_id, module: [{ name: "ota", sw_ver: "01.09.00.00" }] } })), qos: 0, retain: false }, () => {});
    }
    const cmd = msg.print?.command;
    if (!cmd) return;
    if (rejectCommands) return report({ command: cmd, sequence_id: msg.print.sequence_id, result: "failed", reason: "mqtt message verify failed" });
    const next = { project_file: "RUNNING", pause: "PAUSE", resume: "RUNNING", stop: "FINISH" }[cmd];
    if (cmd === "project_file") Object.assign(state, { subtask_name: msg.print.subtask_name, gcode_file: msg.print.file, mc_percent: 0, total_layer_num: 100 });
    if (next) state.gcode_state = next;
    report({ command: cmd, sequence_id: msg.print.sequence_id, result: "success" });
    report({ command: "push_status", gcode_state: state.gcode_state });
  });
  const mqttServer = tls.createServer(creds, (socket) => {
    connections.mqtt++;
    broker.handle(socket);
  });

  const ftpServer = tls.createServer(creds, (socket) => {
    connections.ftp++;
    let user = null;
    let authed = false;
    let dataServer = null;
    let dataSocket = null;
    const reply = (line) => socket.write(`${line}\r\n`);
    reply("220 mock printer FTPS ready");
    let buf = "";
    socket.on("data", async (chunk) => {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [cmd, ...rest] = line.split(" ");
        const arg = rest.join(" ");
        switch (cmd.toUpperCase()) {
          case "USER":
            user = arg;
            reply("331 password required");
            break;
          case "PASS":
            authed = user === "bblp" && arg === accessCode;
            reply(authed ? "230 logged in" : "530 Login incorrect.");
            break;
          case "PASV": {
            dataServer = tls.createServer(creds, (s) => (dataSocket = s));
            const port = await listen(dataServer);
            reply(`227 Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})`);
            break;
          }
          case "STOR": {
            if (!authed) {
              reply("530 not logged in");
              break;
            }
            reply("150 opening data connection");
            const waitSocket = async () => {
              while (!dataSocket) await new Promise((r) => setTimeout(r, 10));
              return dataSocket;
            };
            const ds = await waitSocket();
            const parts = [];
            ds.on("data", (c) => parts.push(c));
            ds.on("end", () => {
              uploads.set(arg, Buffer.concat(parts));
              dataSocket = null;
              dataServer.close();
              reply("226 transfer complete");
            });
            break;
          }
          case "QUIT":
            reply("221 bye");
            socket.end();
            break;
          case "TYPE":
          case "STRU":
          case "PBSZ":
          case "PROT":
          case "OPTS":
            reply("200 ok");
            break;
          default:
            reply("502 not implemented");
        }
      }
    });
    socket.on("error", () => {});
  });

  const mqttPort = await listen(mqttServer);
  const ftpPort = await listen(ftpServer);
  return {
    mqttPort,
    ftpPort,
    state,
    requests,
    uploads,
    connections,
    close: async () => {
      mqttServer.close();
      ftpServer.close();
      await new Promise((r) => broker.close(r));
    },
  };
}
