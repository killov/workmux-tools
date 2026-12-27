# EffectCraft — WorkMux plugin

[EffectCraft](https://getartcraft.com/apps/effectcraft) is an open-source motion graphics and VFX compositor in the
style of After Effects, written in Rust, one of the [ArtCraft](https://getartcraft.com/apps) applications
([source](https://github.com/storytold/effectcraft)). This plugin runs its headless engine (`effectcraft-cli mcp`) in
a container and exposes it to WorkMux bots as a streamable HTTP MCP server. Bots see the tools as
`effectcraft__<tool>`.

The plugin is built from the shared Craft base in [`craft-common/`](../craft-common/): `server.mjs`, `meminfo.c`,
`package.json`, `package-lock.json` and `Dockerfile` here are generated — edit `craft.json` or `craft-common/` and run
`node craft-common/sync.mjs` instead.

## What a bot can do

Build compositions with text, shape and solid layers, animate any property with keyframes and expressions, use 3D
layers, masks, track mattes and precompositions, apply effects (blur, glow, color correction…), import video (MP4,
MOV, WebM), images, After Effects projects (AEP) and Lottie — every menu action of the desktop app is an engine
command — render PNG frames and contact sheets and export H.264 MP4, ProRes MOV, WebM, GIF, PNG sequences and Lottie.
All files live in `/work`, the container's working directory; results are handed to the user with
`plugin_download_file`.

Tools (from `effectcraft-cli mcp`):

| Tool | What it does |
| --- | --- |
| `command_list`, `describe_command` | find engine commands by `filter` (e.g. `comp.new`, `layer.newText`, `file.import`, `renderQueue.add`), with their parameter docs |
| `command_run`, `command_batch`, `batch` | run one or several engine commands; `batch` is one undo step and can pass a step's result to a later one (`"$1.layer"`) |
| `doc_inspect`, `get_project`, `get_comp`, `get_layer`, `get_state` | project items, compositions, layers and their property trees with ids and property paths |
| `get_property`, `set_property`, `add_keyframe` | read a property, set its value or expression, add keyframes; `path` is a property path (`transform/opacity`), not a file |
| `add_effect`, `list_effects`, `list_fonts` | apply an effect with its parameters; the effect registry; the fonts text layers can use |
| `render_preview`, `render_frame` | PNG of a frame (or a contact sheet of several times), saved into `/work` (the path is returned) |
| `open_project`, `save_project` | open or save an `.ecproj` project in `/work` |
| `undo`, `redo`, `history` | the undo stack |

Typical session ("make a 5 s animated title 'WorkMux' and return MP4"):

1. `effectcraft__command_run {"id": "comp.new", "params": {"name": "Title", "width": 1280, "height": 720, "frameRate": 30, "duration": 5}}` → `{"comp": 1}`.
2. `effectcraft__command_run {"id": "layer.newText", "params": {"text": "WorkMux"}}` → `{"layer": 2}`.
3. `effectcraft__add_keyframe {"layer": 2, "path": "transform/opacity", "keys": [{"time": 0, "value": 0}, {"time": 1.5, "value": 100}]}`.
4. `effectcraft__render_preview {"time": 2}` → `/work/render_preview-<time>.png`.
5. `effectcraft__command_run {"id": "renderQueue.add", "params": {"comp": "Title", "format": "h264", "output": "/work/title.mp4"}}`.
6. `effectcraft__command_run {"id": "renderQueue.render", "params": {"wait": true}}` → `"failed": 0`, `"last_output": "/work/title.mp4"`;
   then `plugin_download_file`.

`renderQueue.add` takes `format` `h264` (MP4), `prores` (MOV), `webm`, `gif` or `png`; for `png` the `output` is a
template with `#` digits for the frame number: `/work/seq/title_[####].png` writes `title_0000.png`,
`title_0001.png`, … into `/work/seq` (one file per frame, downloaded one by one). Paths inside `command_run` params
must be absolute (`/work/...`): the engine refuses relative ones.

## How it works

`server.mjs` (Node 22, `@modelcontextprotocol/sdk`) listens on `0.0.0.0:8080/mcp`:

- **One EffectCraft process per MCP session.** `initialize` starts `effectcraft-cli mcp --automation-read-root /work
  --automation-write-root /work` (cwd `/work`) over stdio; the session's `Mcp-Session-Id` maps to it. Closing the
  session (`DELETE`, idle timeout, SIGTERM) kills the process. An unknown session id gets HTTP 404 so the client
  re-initializes. A new session has an empty project only — the instructions tell the bot to save `.ecproj` files.
- **tools/list, tools/call and resources are forwarded** to EffectCraft (its own tool list and server instructions,
  with a WorkMux note on top). Not listed: `ui_*` and `screenshot`, which drive the desktop app in bridge mode;
  `run_script` and `script_ui`, which the engine refuses with automation roots; `list_commands` and
  `execute_command`, duplicates of `command_list` and `command_run`; `control`, which the engine offers only next to the desktop app.
- **Paths stay in `/work`.** Top-level `path`/`dir`-like arguments of every tool are resolved against `/work` and
  refused outside it (symlinks included); file paths inside `command_run` params and `command_batch` steps (also
  relative ones) and any other value that looks like a path (absolute, or going up with `..`) are checked too. The
  `path` of `get_property`, `set_property` and `add_keyframe` is a property path, so it is passed on unchanged
  (`nonFileArgs` in `craft.json`). EffectCraft's own automation roots (`/work` only) stay on as a second fence.
- **No inline files.** The PNG of `render_preview` and `render_frame` is saved into `/work` and replaced by its path.
- **Timeouts.** Each call is limited to `CRAFT_CALL_TIMEOUT_MS` (default from `craft.json`, 900 s, for long
  renders); startup to `CRAFT_START_TIMEOUT_MS` (default 30 s).
- `GET /healthz` returns 200; SIGTERM closes all sessions and exits within a few seconds.

Rendering and encoding on the machine run on the CPU, so no GPU is needed; give the plugin more CPUs for faster renders. The
preloaded `meminfo.c` shim caps `MemTotal` in `/proc/meminfo` by the container's memory limit
([details](../craft-common/README.md#working-memory-in-a-container)).

## The window

People can open EffectCraft from WorkMux while the bot works. Both work on the same project: the person sees the bot's
steps live, the bot is told when the person changed something, and after closing the bot continues without a window. The
window has two versions, switched at its top at any time; the project moves along, the undo history does not. How it
works is in [`craft-common/`](../craft-common/README.md#the-window).

| | In the browser (default) | Cloud |
| --- | --- | --- |
| Runs | EffectCraft's web version, on the person's device (WebGPU, or WebGL2) | the desktop app on the machine, streamed as a picture |
| Desktop app and X server on the machine | not running | running while the window is open |
| Bot's tools | the same; its edits run in the open page, previews, renders, trackers and commands for files, fonts and settings on the machine | the same; renders run on a copy next to the desktop app, everything else in it |
| Page closed, phone asleep, connection lost | the bot goes on on the machine, every step of a batch happens once; the page loads the current state on return | the bot goes on in the desktop app |
| Person's changes | written into the project's file within about a second; without a file into a draft `/work/<name>-window-<time>.ecproj` | saved by the person in the app |
| Files from the person's device | "Add files", File > Import or drag and drop: they go to `/work` first, projects open, everything else is imported | upload in WorkMux |
| Export | "Export" at the top renders the composition in front on the machine into a new `/work/<name>.mp4` | the app's render queue |

Somebody whose role only allows watching sees everything and changes nothing: in the browser version nothing their page
sends is taken, in the Cloud version their input is dropped on the server.

### Bot and person at once

- **A step on the machine** (`open_project`, `save_project`, `file.*`, `renderQueue.*`, trackers, Roto Brush, presets, fonts, every
  command that names a file, and a batch that contains one of them) changes the project there and the page loads the
  result: the person loses the undo history. The composition, the playhead and the selected layers stay.
- **Rendering does not hold the person back**; the file has the project as it was at the start. An item that is done is
  not rendered again: in the browser version it is "Done" in the queue, in the Cloud version "Unqueued", because a copy
  rendered it. An item the person changes during its render, or whose project they replace by another one, stays as it is there.
  `renderQueue.stop` ends a render started with `"wait": false`. In the Cloud version `renderQueue.render` with `"wait": false` runs in the app instead, which gets slower meanwhile.
- **Undo** by the bot reaches the steps of the side that made the last change: the page, or the machine.
- Moving the playhead or selecting something is not told to the bot.
- An open dialog of the person refuses the bot's calls until it is closed. A dialog that a call of the bot opens
  (`app.settings`) is cancelled and the bot is told. Scripts and plug-ins stay forbidden with the window open.
- **A project without a file** cannot move: EffectCraft has no way to open one as new. On opening the Cloud version, on
  switching and on closing it is saved as `/work/Untitled-window-<time>.ecproj` and the bot is told. An empty project needs no file.

### Limits of the version in the browser

- **Fonts.** The web version has only the three font families built into EffectCraft. Text in a font of the machine is shown with a
  substitute; the file keeps the font, and previews, "Export" and the Cloud version show it.
- **Size.** EffectCraft does not count its changes, so the whole project is read with every call and after every pause of
  the person. With ordinary ones nobody notices; with 500 text layers (a file of 15 MB) a call of the bot takes 2 to 9 s in
  software rendering, and a page that is busy for longer than 6 s leaves the call to the machine and loads the result.
- **Media** are loaded into the page whole; above 192 MB the page suggests the Cloud version. Every frame of an image
  sequence is a file of its own, so a long one opens slowly. A proxy shows as missing in the page, the source is there.
- A file added from the device whose name another one in the project has gets a number in the Project panel (`logo (2).png`).
- **The person's own render in the page's Render Queue** cannot write MP4: the item ends as "Failed" and only its log appears in
  `/work`. "Export" at the top, or the bot, renders on the machine.
- Scripts, plug-ins and models that need the machine are not in the web version. The clipboard inside the app is not shared between
  the page and the machine.
- After "Save As" with a name that exists in `/work` the project continues in a new file with a number.
- A page closed without warning (a crash, a killed browser) loses up to about a second of the person's last changes.
- One page works at a time, others watch and can take control. Changes made while disconnected are taken over when the
  project did not change meanwhile; otherwise they are kept in a `-window-` file and both sides are told.
- A browser with neither WebGPU nor WebGL2 gets a message and the button "Use the Cloud version".

On a phone (tried at 390×844 with touch in Chromium's emulation):

- EffectCraft has no layout for narrow screens. Both versions lay it out 1000 px wide and scale it down: everything is
  there and a tap selects a layer, but the buttons are small. In the browser version "Zoom" enlarges the page; while it is on, a
  finger moves the picture instead of working in the app.
- **Not verified:** a real phone with its keyboard, iOS Safari and a phone that was locked for long.

### Good to know

- Opening, closing and switching keeps the project, its path and unsaved changes, and does not write its file.
- A call in the Cloud version ends after a minute with "timeout" while the app goes on, except for renders. Start other
  long ones with `"wait": false` and follow them with `jobs.list`. When such a job changes the project at its end, the bot is told that a
  person changed it.
- When the app crashes, the bot continues with a copy at most about 10 s old.
- Into a folder created by an upload the app cannot write; save directly in `/work`.
- WorkMux marks the files a person changed in the window. In the Cloud version a project the person saves while a
  tool call of the bot runs is not marked.
- EffectCraft in the window cannot reach `api.github.com` and `github.com`, so it neither offers nor installs updates.
- In the Cloud version clipboard and sound also need the browser's permission.

Measured on 2026-12-27 on amd64 in the built image with limits of 4 GB and 4 cores, no GPU, one viewer at 1400×850, a
project with a 3 s clip, two pictures and text:

| | Version 1.0.2 | Window closed | In the browser | Cloud |
| --- | --- | --- | --- | --- |
| Files in the image | 361 MB | 1327 MB | | |
| Memory of the container | | 82 MB | 93–102 MB | 425 MB |
| Memory during a render, 1280×720 | | | | 609 MB, up to 811 MB |
| Memory during a render, 1920×1080 | | | | up to 1114 MB |
| CPU, idle | | | under 0.01 cores | 0.02 cores |
| Page ready | | | 1 s with the start of the app in software rendering | 4 s to switch |

- The image grew by the desktop app (110 MB), the web version (24 MB, compressed), Mesa with LLVM for software Vulkan and
  the libraries of `zenity`, which shows the file dialogs.
- The limits in the manifest stay at 4 GB and 4 cores.
- **Not verified:** arm64 (the checksums exist, nothing was run) and a GPU.

## Version

EffectCraft **0.25.1**, pinned in `craft.json` with the SHA-256 of the release `.deb` (amd64 and arm64); the
generated `Dockerfile` carries them as `ARG` defaults. The image has `effectcraft-cli`, the desktop app and its licence files from the
package, and the web version (`gui.web.sha256`) from the same release. To update, change `version`
and the three checksums in `craft.json` from the release's `SHA256SUMS.txt` (no `-rc` releases), run
`node craft-common/sync.mjs` and check the assumptions about the version in `gui`: the commands in `machine`, the keys of
`prefs.json` and `adapt()` in `craft-common/gui/web/frame.js`.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `WORK_DIR` | `/work` | the only directory tools may read and write |
| `CRAFT_CLI` | `effectcraft-cli` | the EffectCraft CLI |
| `CRAFT_CALL_TIMEOUT_MS` | `900000` | per tool call |
| `CRAFT_START_TIMEOUT_MS` | `30000` | start of an EffectCraft process |
| `SESSION_IDLE_MINUTES` | `30` | close an MCP session after this much inactivity (the manifest's `idleMinutes`) |
| `MAX_SESSIONS` | `4` | EffectCraft processes at once; the least recently used is closed beyond it (logged; its client gets a 404 that says so) |
| `CRAFT_GUI_PORT` | `8081` | HTTP port of the window (`gui.port` in `craft.json`) |
| `WORKMUX_UI_TOKEN` | — | secret that WorkMux sends with every request of the window; without it the window stays closed ([contract](../craft-common/README.md#the-contract-with-workmux)) |
| `EFFECTCRAFT_*` | — | passed to `effectcraft-cli` |

## Run locally

```sh
docker build -t workmux-plugin-effectcraft effectcraft
docker run --rm -p 8080:8080 workmux-plugin-effectcraft
curl http://localhost:8080/healthz
```

Then point any MCP client with streamable HTTP at `http://localhost:8080/mcp`.

## License

This wrapper is MIT (see the repository's `LICENSE`). EffectCraft itself is MIT/Apache-2.0; its licence files are in
the image under `/usr/share/doc/effectcraft`.
