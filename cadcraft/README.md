# CADCraft — WorkMux plugin

[CADCraft](https://getartcraft.com/apps/cadcraft) is an open-source 2D CAD drafting app written in Rust, with an
AutoCAD-style command line, one of the [ArtCraft](https://getartcraft.com/apps) applications
([source](https://github.com/storytold/cadcraft)). This plugin runs its headless engine (`cadcraft-cli mcp`) in a
container and exposes it to WorkMux bots as a streamable HTTP MCP server. Bots see the tools as `cadcraft__<tool>`.

CADCraft is 2D drafting (floor plans, technical drawings, DXF/DWG); for 3D parametric parts use
[`solidcraft`](../solidcraft/).

The plugin is built from the shared Craft base in [`craft-common/`](../craft-common/): `server.mjs`, `meminfo.c`,
`package.json`, `package-lock.json`, `Dockerfile` and `gui/` here are generated — edit `craft.json` or `craft-common/` and run
`node craft-common/sync.mjs` instead.

## What a bot can do

Open DXF and DWG drawings or start a new one, draw lines, polylines, rectangles, arcs, circles, hatches, text,
dimensions and leaders, work with layers, blocks and layouts through 450+ commands of the desktop app (typed as at
the AutoCAD command line, as `.scr` scripts or as JSON), save DXF and DWG (2018), render PNG previews and export PDF
and SVG. Text renders with the fonts built into the engine, so no system fonts are needed. All files live in `/work`,
the container's working directory; results are handed to the user with `plugin_download_file`.

Tools (from `cadcraft-cli mcp`):

| Tool | What it does |
| --- | --- |
| `new_drawing`, `open`, `save` | new drawing (`metric`: mm), open DXF/DWG from `/work`, save DXF/DWG or export PDF/SVG/PNG by the extension |
| `command_line` | one line at the command line: command names and aliases, points, distances, keywords (spaces act as Enter) |
| `script` | several lines at once, like an AutoCAD `.scr` file |
| `cancel` | abort the command waiting for input |
| `list_commands` | find engine commands by `filter`, with their parameter docs |
| `execute` | run one command with JSON params (`layer.new`, `plot`, `hatch`, …), no prompts |
| `inspect_drawing` | entity counts, extents, layers, styles, blocks, layouts, undo history |
| `query_entities`, `find_text` | entities by type, layer or window; text by content |
| `render` | PNG of the drawing or a window of it, saved into `/work` (the path is returned) |

Typical session ("draw a floor plan of a 4 × 5 m room with dimensions, return DXF and PDF"):

1. `cadcraft__new_drawing {"metric": true}` (units are millimetres).
2. `cadcraft__script {"text": "dimscale 50\nrectang 0,0 4000,5000\ndimlinear 0,0 4000,0 2000,-600\ndimlinear 4000,0 4000,5000 4600,2500\nzoom e\n"}`
   — `dimscale 50` makes the dimension text and arrows readable at the room's size.
3. `cadcraft__inspect_drawing {}` → `"counts": {"Dimension": 2, "Polyline": 1}`.
4. `cadcraft__render {"background": "white"}` → `/work/render-<time>.png`.
5. `cadcraft__save {"path": "/work/room.dxf"}` and `cadcraft__save {"path": "/work/room.pdf"}`, then
   `plugin_download_file`.

Saving over an existing DXF or DWG leaves the previous version next to it as `<name>.bak`.

## How it works

`server.mjs` (Node 22, `@modelcontextprotocol/sdk`) listens on `0.0.0.0:8080/mcp`:

- **One CADCraft process per MCP session.** `initialize` starts `cadcraft-cli mcp` (cwd `/work`) over stdio; the
  session's `Mcp-Session-Id` maps to it. Closing the session (`DELETE`, idle timeout, SIGTERM) kills the process. An
  unknown session id gets HTTP 404 so the client re-initializes. A new session has an empty drawing only — the
  instructions tell the bot to save `.dxf` or `.dwg` files and reopen them.
- **The window** replaces that process by one connected to the app in the window while it is open, see
  [The window](#the-window).
- **tools/list, tools/call and resources are forwarded** to CADCraft (its own tool list and server instructions,
  with a WorkMux note on top). The headless server lists no desktop-only tools, so none are hidden.
- **Paths stay in `/work`.** CADCraft has no automation roots of its own (`"engineRoots": false` in `craft.json`), so
  the bridge checks the JSON arguments: top-level `path` arguments are resolved against `/work`, file keys inside
  `execute` params (`path`, `file`, `template`, …) are refused outside `/work` also when relative, and any other
  value that looks like a path (absolute, or going up with `..`) is checked as well; symlinks out of `/work` are
  refused too. Text typed through `command_line` and `script` goes to the engine as it is: its typed file prompts
  (`script`, `-insert`, `-xref`, …) and AutoLISP can open files by name, so for that text the container is the
  boundary. The plugin declares no secrets, and the container and `/work` are deleted after the conversation is idle.
- **No inline files.** The PNG of `render` is saved into `/work` and replaced by its path; so is the base64 `data` of
  `plot`, `exportpdf`, `publish` and `export` (PDF, SVG, PNG, DXF) without a `path` (`"base64Keys": ["data"]` in
  `craft.json`); a DWG `export` without a `path` is refused. `document.bytes` answers its `data` without a `format`,
  so the bridge cannot tell it from plain data and passes it on; the instructions never use it.
- **Timeouts.** Each call is limited to `CRAFT_CALL_TIMEOUT_MS` (default from `craft.json`, 300 s); startup to
  `CRAFT_START_TIMEOUT_MS` (default 30 s).
- `GET /healthz` returns 200; SIGTERM closes all sessions and exits within a few seconds.

Rendering and plotting run on the CPU, so no GPU is needed. The preloaded `meminfo.c` shim caps `MemTotal` in
`/proc/meminfo` by the container's memory limit ([details](../craft-common/README.md#working-memory-in-a-container)).

## The window

People can open CADCraft from WorkMux while the bot works. Both work on the same drawing: the person sees the bot's
steps live, the bot is told when the person changed something, and after closing the bot continues without a window. The
window has two versions, switched at its top at any time; the drawing moves along, the undo history does not. How it
works is in [`craft-common/`](../craft-common/README.md#the-window).

| | In the browser (default) | Cloud |
| --- | --- | --- |
| Runs | CADCraft's web version, on the person's device (WebGPU, or WebGL2) | the desktop app on the machine, streamed as a picture |
| Desktop app and X server on the machine | not running | running while the window is open |
| Bot's tools | the same; its edits run in the open page, renders, exports and commands that name files on the machine | the same; everything runs in the desktop app |
| Page closed, phone asleep, connection lost | the bot goes on on the machine, every step happens once; the page loads the current state on return | the bot goes on in the desktop app |
| Person's changes | written into the drawing's file within about a second; without a file into a draft `/work/<name>-window-<time>.dxf` | saved by the person in the app |
| Files from the person's device | "Add files", the app's Open or drag and drop: they go to `/work` first | upload in WorkMux |
| Export | "Export" at the top writes a PDF on the machine into `/work`; the app's own exports are uploaded there too | the app's own export and plot |

Somebody whose role only allows watching sees everything and changes nothing: in the browser version nothing their page
sends is taken, in the Cloud version their input is dropped on the server.

### Bot and person at once

- **The command line.** Text that the bot types would become input of a command the person is in the middle of, so such a
  call is refused with a message. `execute` takes whole commands and always works. The other way round each command line
  is its own: the bot's unfinished command does not wait in the person's page.
- **A command split over several calls** (`command_line "line 0,0"`, then `"1000,0"`) runs on the machine, so that it
  cannot end with the page; every point counts once. The page loads the drawing again after each of these calls.
- **After such a call**, and after any other that runs on the machine and changes the drawing (`script` with file names,
  AutoLISP, linetypes, references, the Block Editor, `open`, …), the page loads the drawing again: the person
  loses the undo history and a command they were in. View, layout and selection stay.
- **Undo** by the bot reaches the steps of the side that made the last change: the page, or the machine.
- An open dialog and the Block Editor of the person refuse the bot's calls until they are finished.
- **Tabs.** The bot works in the drawing in front. When the person goes to another tab, unsaved work of the bot in the one
  before is saved as `/work/<name>-window-<time>.dxf`. Opening, closing and switching the version moves the drawing
  in front; unsaved ones in other tabs become such files, saved ones stay in theirs. Tabs of the web version stay
  only as long as its page is loaded.
- An unnamed drawing without changes counts as empty and does not move.

### Limits of the version in the browser

- **DWG.** The web version reads DWG but cannot write it. The page shows such a drawing as `plan.dwg.dxf`; the machine
  converts every change and writes `plan.dwg` (DWG 2018). What CADCraft does not know in a DWG is lost as with every save
  of it.
- **Backup.** The first change of the person keeps the original as `plan.bak`, that of a DXF as `plan.dxf.bak`; their later
  changes leave it, also after the window was closed or switched. A save by the bot or in the Cloud version replaces it by the
  version before that save, as CADCraft always does.
- Images, external references, plot style tables, custom hatch patterns and fonts beside the drawing are "Not Found"
  in the page. They stay in the drawing, in renders and exports; the Cloud version shows them.
- AutoLISP, linetype files, data extraction, drawing comparison and the like work only for the bot or in the Cloud version.
  AutoLISP definitions, settings of the app and its clipboard are not shared between the page and the machine. A command
  the bot defined itself is called as `(c:name)`.
- Text that the bot types is searched for file commands word by word: input that reads like one (`close` as an option of
  `pline`, say) makes the call run on the machine, with the same result.
- A page closed without warning (a crash, a killed browser) loses up to about a second of the person's last changes, and work in the
  Block Editor that was not saved into the block.
- One page works at a time, others watch and can take control. Changes made while disconnected are taken over when the
  drawing did not change meanwhile; otherwise they are kept in a `-window-` file and both sides are told.
- A browser with neither WebGPU nor WebGL2 gets a message and the button "Use the Cloud version".

On a phone (tried at 390×844 with touch in Chromium's emulation):

- The app has no layout for narrow screens. In the browser version it is laid out 1000 px wide and scaled down: the drawing is under half
  of the width, the tool buttons are small, but a line can be drawn with taps. "Zoom" enlarges the page, and while it is on, a finger
  moves the picture instead of working in the app.
- In the Cloud version the app is shown 1:1 and cut off at the right: palettes take more than half of the width, the
  drawing needs them collapsed (« at their top). Drawing with taps works.
- **Not verified:** a real phone, iOS Safari and a phone that was locked for long. The tests stand in for sleep and
  hidden pages.

### Good to know

- Opening, closing and switching keeps the drawing, its path and unsaved changes, and does not write the drawing's file. The
  **undo history is lost**, a command that waits for input ends (the bot is told).
- When the app crashes, the bot continues with a copy at most about 10 s old. Other tabs come back from the app's own
  autosave, which is at most a minute old, as `-window-` files.
- Into a folder created by an upload the app cannot write; save the drawing directly in `/work`.
- WorkMux marks the files a person changed in the window. In the Cloud version a drawing the person saves while a tool
  call of the bot runs is not marked.
- CADCraft in the window cannot reach `api.github.com` and `github.com`, so it neither offers nor installs updates.
- In the Cloud version clipboard and sound also need the browser's permission.

Measured on 2026-12-27 on amd64 in the built image, no GPU, one viewer at 1400×850, a shared machine under load:

| | Version 1.0.2 | Window closed | In the browser | Cloud |
| --- | --- | --- | --- | --- |
| Files in the image | 320 MB | 1257 MB | | |
| Memory of the container, small drawing | | 30–72 MB | 42–88 MB | 145–189 MB |
| Memory, 400 more lines and constant zooming | | | | 169–211 MB |
| CPU, idle | | under 0.01 cores | under 0.02 cores | 0.01–0.02 cores |
| CPU, constant zooming | | | | 2.6 cores with a limit of 4; the whole core with a limit of 1 |
| Page ready | | | 1.5 s | |

- The image grew by the desktop app (93 MB), the web version (11 MB, compressed), Mesa with LLVM for software Vulkan and
  the libraries of `zenity`, which shows the file dialogs.
- The CPU limit in the manifest went from 1 to 2 for the Cloud version: with one core zooming showed about two thirds of
  the pictures it showed with four. The memory limit stays.
- **Not verified:** arm64 (the checksums exist, nothing was run) and a GPU.

## Version

CADCraft **0.20.1**, pinned in `craft.json` with the SHA-256 of the release `.deb` (amd64 and arm64); the generated
`Dockerfile` carries them as `ARG` defaults. `cadcraft-cli`, the desktop app `cadcraft` and the licence files are
extracted from the package. To update, change `version` and both
checksums in `craft.json` from the release's `SHA256SUMS.txt` (no `-rc` releases) and run `node craft-common/sync.mjs`.
The web version (`cadcraft-web-<version>.zip`, `gui.web.sha256`) is of the same release.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `WORK_DIR` | `/work` | the only directory tools may read and write |
| `CRAFT_CLI` | `cadcraft-cli` | the CADCraft CLI |
| `CRAFT_CALL_TIMEOUT_MS` | `300000` | per tool call |
| `CRAFT_START_TIMEOUT_MS` | `30000` | start of a CADCraft process |
| `SESSION_IDLE_MINUTES` | `30` | close an MCP session after this much inactivity (the manifest's `idleMinutes`) |
| `MAX_SESSIONS` | `4` | CADCraft processes at once; the least recently used is closed beyond it (logged; its client gets a 404 that says so) |
| `CRAFT_GUI_PORT` | `8081` | HTTP port of the window (`gui.port` in `craft.json`) |
| `CRAFT_GUI_DIR` | `~/.craft-window` | working files of the window, outside `/work` |
| `CRAFT_WEB_DIR` | `/usr/share/craft-web` | the web version |
| `WORKMUX_UI_TOKEN` | — | secret that WorkMux sends with every request of the window; without it the window stays closed ([contract](../craft-common/README.md#the-contract-with-workmux)) |
| `CADCRAFT_*` | — | passed to `cadcraft-cli` (e.g. `CADCRAFT_FONTALT`, the font that replaces a missing one) |

## Run locally

```sh
docker build -t workmux-plugin-cadcraft cadcraft
docker run --rm -p 8080:8080 workmux-plugin-cadcraft
curl http://localhost:8080/healthz
```

Then point any MCP client with streamable HTTP at `http://localhost:8080/mcp`.

## License

This wrapper is MIT (see the repository's `LICENSE`). CADCraft itself is MIT/Apache-2.0; its licence files, and
those of the bundled fonts, are in the image under `/usr/share/doc/cadcraft` and `/usr/share/doc/cadcraft-web`. The window's
page uses noVNC (MPL-2.0), unmodified, installed from npm.
