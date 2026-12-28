# Craft Anything — WorkMux plugin

[Craft Anything](https://getartcraft.com/apps/craft-anything) (early alpha) is an open-source workbench that studies
how software works and backs every claim with evidence, one of the [ArtCraft](https://getartcraft.com/apps)
applications ([source](https://github.com/storytold/craft-anything)). This plugin runs its headless engine
(`craft-anything-cli mcp`) in a container and exposes it to WorkMux bots as a streamable HTTP MCP server. Bots see the
tools as `craft-anything__<tool>`.

The plugin is built from the shared Craft base in [`craft-common/`](../craft-common/): `server.mjs`, `meminfo.c`,
`package.json`, `package-lock.json`, `Dockerfile` and `gui/` here are generated — edit `craft.json` or `craft-common/` and run
`node craft-common/sync.mjs` instead.

## What a bot can do

Open a program, app or file — ELF/PE/Mach-O programs and libraries, .NET assemblies, Java JAR/class, Android
APK/AAB/DEX, iOS IPA, Electron `app.asar` and JavaScript bundles, WebAssembly, firmware images, SQLite databases,
packet captures, Unity/Unreal game files — triage it, search functions and strings, read disassembly and pseudo-C,
follow cross-references and call paths, and write an investigation report (Markdown or self-contained HTML) whose
findings cite evidence ids. All files live in `/work`, the container's working directory; results are handed to the
user with `plugin_download_file`.

About 170 tools (from `craft-anything-cli mcp --restricted --deep --all-tools`), by group:

| Tools | What they do |
| --- | --- |
| `core_target_*`, `core_targets_list`, `core_session_show` | open (`core_target_open {path}`), triage, select and close targets |
| `core_overview_show`, `core_evidence_*`, `core_unknown*` | overview, the evidence ledger (browse, page, export/import a JSON bundle), open questions |
| `core_brief_write`, `core_plan_update`, `core_hypothesis_*`, `core_finding_*`, `core_handoff_write` | the investigation memory the report is built from |
| `core_report_write`, `core_report_save` | write the report as Markdown or HTML into `/work` |
| `native_*` | functions, strings, sections, bytes, cross-references, disassembly, pseudo-C, call graphs, PE resources, Go/Rust binaries |
| `managed_*`, `java_*`, `android_*`, `apple_*`, `harmony_*` | .NET assemblies, JAR/class files, APKs, Mach-O/IPA (Objective-C, Swift, plists, signatures) |
| `js_*`, `app_*` | Electron and web bundles (source maps, exports), app graphs, comparing builds |
| `formats_*`, `firmware_*`, `db_sqlite_show`, `packets_*`, `game_*`, `core_packed_files_*` | WebAssembly, bytecode, firmware regions, SQLite, captures, game archives, files packed inside a program |

Not listed:

- **Rebuilding a program** (`project_*`, `rebuild_*`, `build_*`) drives a local coding agent (Claude Code, Copilot)
  with its own login and network access, which the container does not have.
- **Desktop and setup** (`engines_*`, `settings_*`, `plugins_*`, `setup_*`, `ai_*`, `assets_*`): engine installs,
  settings, the AI layer and its keys.
- **Running or capturing things** (`web_*`, `runtime_*`, `frida_*`) and the approval/question tools
  (`core_person_ask`, `core_action_approve`) need a person at the desktop app.
- **External engines that are not in the image**: `native_objdump_run`, `native_rizin_*`, `native_gdb_*`,
  `managed_ilspy_decompile`, `java_vineflower_decompile`, `radio_*`.
- `core_archive_extract` unpacks into a temporary folder of the engine outside `/work`, whose paths the bot could not
  pass on (the tools that read archives take the `.zip`/`.apk`/`.asar` itself).

Typical session ("what does this program do? send me a report"):

1. The program is uploaded to `/work/sample.bin`; `craft-anything__core_target_open {"path": "/work/sample.bin"}` →
   `{"kind": "elf", "sha256": ..., "target_id": ...}`.
2. `craft-anything__core_target_triage {}` → x86_64 ELF, stripped, evidence id `ev_...`.
3. `craft-anything__core_overview_show {"detail": "summary"}`, then `native_strings_find {"pattern": "usage"}`,
   `native_function_pseudocode {"function": "0x..."}`.
4. `craft-anything__core_finding_record {"statement": "...", "evidence_ids": ["ev_..."]}`.
5. `craft-anything__core_report_write {"path": "/work/report.md"}` → `{"path": "/work/report.md", "format":
   "markdown"}`, then `plugin_download_file` of `/work/report.md`.

## How it works

`server.mjs` (Node 22, `@modelcontextprotocol/sdk`) listens on `0.0.0.0:8080/mcp`:

- **One Craft Anything process per MCP session.** `initialize` starts `craft-anything-cli mcp --restricted --deep
  --all-tools` (cwd `/work`) over stdio; the session's `Mcp-Session-Id` maps to it. Closing the session (`DELETE`,
  idle timeout, SIGTERM) kills the process. An unknown session id gets HTTP 404 so the client re-initializes. A new
  session starts with no open target and an empty investigation.
- **The switches come from `mcpArgs` in `craft.json`.** `--restricted` turns off every tool that runs code or changes
  a device; `--deep` lets the tools read the target's code and files (without it the engine is a clean room with no
  `core_target_open`); `--all-tools` lists every toolset at once, because the bridge lists tools once per session and
  `enable_toolset` would not reach the bot.
- **tools/list, tools/call and resources are forwarded** to Craft Anything (its own tool list and server
  instructions, with a WorkMux note on top), without the tools above.
- **Paths stay in `/work`.** The engine has no automation roots of its own (`"engineRoots": false`), so the bridge is
  the only fence: `path`/`folder`/`output`-like arguments are resolved against `/work` and refused outside it
  (symlinks included), and any other absolute path (`input_path`, `output_directory`, …) is checked too. `file` of
  the Unity/Unreal tools names a member inside a game archive, not a file in `/work` (`nonFileArgs`).
- **Timeouts.** Each call is limited to `CRAFT_CALL_TIMEOUT_MS` (default from `craft.json`, 600 s, for large
  binaries); startup to `CRAFT_START_TIMEOUT_MS` (default 30 s).
- `GET /healthz` returns 200; SIGTERM closes all sessions and exits within a few seconds.

Deep mode reads the target's code: use the plugin only for files the user may analyse (upstream: private use,
interoperability, security research).

## The window

People can open Craft Anything from WorkMux while the bot works: the desktop app runs on the machine and the page shows its
picture. Both work on the same investigation. The person sees the bot's steps live in the Agent panel, the bot is told when
the person changed something, and after closing the bot goes on without a window.

There is **no version in the person's browser**. The release has a web build, but it is a viewer that says what a file is:
it has neither the analysis tools nor an interface through which a page or a bot could drive it (checked in 0.6.1 and
0.7.0 on 2026-12-27).

The app has no control port either. Its own AI agent can call every tool, so the plugin stands in for the model of that
agent (`AI · WorkMux`) and hands it the bot's calls; see
[`craft-common/`](../craft-common/README.md#through-the-applications-agent). No AI service is involved, and "about $0.00" in
the title bar is true.

- **The investigation moves along** in both directions: open targets, evidence with its ids, open questions, brief, plan,
  hypotheses, findings, handoff, names, comments, bookmarks and the cursor.
- **What the bot gets** is the same as without a window, also where the app's agent shortens a long result: the headless
  engine of the session stays next to the window and does every call too, except the ones that write files.
- **Files are in `/work`.** The file dialogs of the app start there; reports and exports are written on the machine, once.
- **Closing the page or losing the connection** stops nothing: the app goes on, every step of the bot happens once, and the
  page shows the current state on return.
- **A person's change** is what they opened, recorded, renamed or closed. Browsing the lists in the side panel is none. The bot is told
  with its next call.
- **Writing to the bot.** Press Stop, type the message and send it: the bot gets it with its next call and answers in its
  chat. While the bot has nothing to do, the panel shows three moving dots.
- **A role that only allows watching** sees everything; its mouse, keys and clipboard are dropped on the server. Without the
  token of WorkMux the port answers 401.

### Limits

- **The bot works through the Agent panel.** After Stop its next call brings the panel to the front and starts the agent again;
  what the person had open in the Result tab is replaced by the session status. When the person chose another AI there, the
  call fails after about 15 s with a message and nothing is done.
- When Craft Anything asks again and lacks the result of a step, the bot is told that the outcome is not known. The step is
  not repeated.
- A look at the person's changes shows up in the Agent panel as a few steps of its own (session, notes, cursor, evidence).
  It comes only after input of the person: with the bot's next call, at most every 30 s otherwise, and at closing.
- **Names and bookmarks** a person gives (Ctrl+K, "Name an address") come to the bot with a call that shows them, or when the
  window closes. **Comments** a person writes through Ctrl+K cannot be listed by the app and are lost when the window closes.
- Changes a person makes to notes longer than 16 KB (all of brief, plan, hypotheses and findings together) stay in the
  window; the agent shortens them.
- The projects of the app ("Make my own version", rebuilding, capturing a website, Frida) need a coding agent, a browser or a
  device, which the container does not have. The plugin does not hide them.
- The settings of the app are written anew each time the window opens.
- When the app crashes or the person quits it, the bot goes on in the engine next to it with everything up to its last
  finished call; changes of the person from the last seconds can be missing.
- A window without a session that is closed with work in it leaves `/work/investigation-window-<time>.json`: an evidence
  bundle (`core_evidence_import`) with the notes under `workmux`.
- The app cannot reach `api.github.com` and `github.com`: the pinned version stays.
- **On a phone** (tried at 390×844 and 844×390 with touch in Chromium's emulation): opening a function with a finger works. The
  app has no layout for narrow screens, so the desktop is at least 1000 pixels wide and shown smaller: upright everything is
  visible but the text is tiny. "Zoom" makes it readable; while it is on, a finger moves the picture and two fingers zoom, turn
  it off to work in the app. A real phone was **not verified**.

### Measured

On 2026-12-27 on amd64, no GPU, on a busy shared machine, window 1600×900:

| | Version 1.0.1 | 1.1.0, window closed | 1.1.0, window open |
| --- | --- | --- | --- |
| Files in the image | 294 MB | 1227 MB | |
| Engine and app, program of 0.15 MB | | 0.03 GB | 0.3 GB |
| Engine and app, program of 35 MB | | 0.3 GB | 0.8 GB |
| CPU, idle | | 0.0 cores | 0.7 cores |
| A short call | | 0.01 s | 0.2–0.3 s |

- The window has an engine of its own, so the manifest asks for 4 GB instead of 2 GB.
- The app draws the moving dots all the time while the bot has nothing to do. That is the 0.7 cores; WorkMux closes a window
  nobody watches after 3 minutes.
- Opening took 1.4–4 s, closing up to 1 s.
- The image grew by the desktop app (104 MB), Mesa with LLVM for drawing without a GPU and the libraries of `zenity`, which
  shows the file dialogs.
- **Not verified:** arm64 (only the checksum of the package) and a GPU.

## Version

Craft Anything **0.6.1**, pinned in `craft.json` with the SHA-256 of the release `.deb` (amd64 and arm64); the
generated `Dockerfile` carries them as `ARG` defaults. `craft-anything-cli`, the desktop app for the window and the licence
files are extracted from the package. To update, change `version` and both checksums in `craft.json`
from the release's `SHA256SUMS.txt` (no `-rc` releases), run `node craft-common/sync.mjs` and check `tools/list` against
`hideTools`. Then open the window: the configuration files and the steps in `gui.agent` depend on the version.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `WORK_DIR` | `/work` | the only directory tools may read and write |
| `CRAFT_CLI` | `craft-anything-cli` | the Craft Anything CLI |
| `CRAFT_CALL_TIMEOUT_MS` | `600000` | per tool call |
| `CRAFT_START_TIMEOUT_MS` | `30000` | start of a Craft Anything process |
| `SESSION_IDLE_MINUTES` | `30` | close an MCP session after this much inactivity (the manifest's `idleMinutes`) |
| `MAX_SESSIONS` | `4` | Craft Anything processes at once; the least recently used is closed beyond it (logged; its client gets a 404 that says so) |
| `CRAFT_ANYTHING_*` | — | passed to `craft-anything-cli` |

## Run locally

```sh
docker build -t workmux-plugin-craft-anything craft-anything
docker run --rm -p 8080:8080 workmux-plugin-craft-anything
curl http://localhost:8080/healthz
```

Then point any MCP client with streamable HTTP at `http://localhost:8080/mcp`.

## License

This wrapper is MIT (see the repository's `LICENSE`). Craft Anything itself is MIT/Apache-2.0; its licence files are
in the image under `/usr/share/doc/craft-anything`.
