# FilmCraft — WorkMux plugin

[FilmCraft](https://getartcraft.com/apps/filmcraft) is an open-source video editor written in Rust, one of the
[ArtCraft](https://getartcraft.com/apps) applications ([source](https://github.com/storytold/filmcraft)). This plugin
runs its headless engine (`filmcraft-cli mcp`) in a container and exposes it to WorkMux bots as a streamable HTTP
MCP server. Bots see the tools as `filmcraft__<tool>`.

The plugin is built from the shared Craft base in [`craft-common/`](../craft-common/): `server.mjs`, `meminfo.c`,
`package.json`, `package-lock.json`, `Dockerfile` and `gui/` here are generated — edit `craft.json` or `craft-common/` and run
`node craft-common/sync.mjs` instead.

## What a bot can do

Import video (MP4, MOV, WebM, MKV), audio (WAV, MP3, FLAC…) and stills (PNG, JPEG, GIF…), build sequences on a
multi-track timeline, place, cut, trim and move clips, add titles and shapes, transitions, effects, color grading,
audio mixing and captions — every menu action of the desktop app is an engine command — render PNG frames and export
H.264/AAC MP4, ProRes or DNxHR MOV, animated GIF, WAV and MP3. All files live in `/work`, the container's working
directory; results are handed to the user with `plugin_download_file`.

Tools (from `filmcraft-cli mcp`):

| Tool | What it does |
| --- | --- |
| `media_import` | import files from `/work` into the project; returns their item ids |
| `command_list` | find engine commands by `filter` (700+, e.g. `file.newSequence`, `timeline.place`, `graphics.newText`, `file.exportMedia`), with their parameter docs |
| `command_run`, `command_batch` | run one or several engine commands |
| `doc_inspect`, `project_inspect`, `sequence_inspect` | project items, bins, sequences, tracks and clips with their ids |
| `render_preview`, `render_frame` | PNG of a timeline frame, saved into `/work` (the path is returned) |

Typical session ("join these two clips, add a title for 3 s, return MP4"):

1. Upload `clip1.mp4` and `clip2.mp4` to `/work`;
   `filmcraft__media_import {"paths": ["/work/clip1.mp4", "/work/clip2.mp4"]}` → items `[1, 2]`.
2. `filmcraft__command_run {"id": "file.newSequence", "params": {"name": "cut", "fromItem": 1}}`.
3. `filmcraft__command_run {"id": "timeline.place", "params": {"items": [1, 2], "track": "V1", "seconds": 0, "insert": false}}`.
4. `filmcraft__command_run {"id": "graphics.newText", "params": {"text": "Hello FilmCraft", "seconds": 3, "time": 0, "track": "new", "size": 48}}`.
5. `filmcraft__render_preview {"seconds": 1}` → `/work/render_preview-<time>.png`.
6. `filmcraft__command_run {"id": "file.exportMedia", "params": {"path": "/work/out.mp4", "wait": true}}`, then
   `plugin_download_file`.

`file.exportMedia` returns at once without `"wait": true` (poll `jobs.list` then). The engine has no WebM, VP9 or
AV1 encoder (it decodes them), and HEVC export needs a hardware encoder the container does not have; a `.webm` path
is written as `<name>.webm.mp4`.

## How it works

`server.mjs` (Node 22, `@modelcontextprotocol/sdk`) listens on `0.0.0.0:8080/mcp`:

- **One FilmCraft process per MCP session.** `initialize` starts `filmcraft-cli mcp` (cwd `/work`) over stdio; the
  session's `Mcp-Session-Id` maps to it. Closing the session (`DELETE`, idle timeout, SIGTERM) kills the process.
  An unknown session id gets HTTP 404 so the client re-initializes. A new session has an empty project only — the
  instructions tell the bot to save `.fcproj` files (`file.saveAs`) and reopen them with `file.open`.
- **The window** replaces that process by one connected to the desktop app while it is open, see
  [The window](#the-window).
- **tools/list, tools/call and resources are forwarded** to FilmCraft (its own tool list and server instructions,
  with a WorkMux note on top). The `ui_*` tools, which drive the desktop app in bridge mode, are not listed.
- **Paths stay in `/work`.** FilmCraft has no automation roots of its own (`"engineRoots": false` in `craft.json`),
  so the bridge is the only fence: top-level `path`-like arguments are resolved against `/work`, file keys inside
  `command_run` params and `command_batch` steps (`path`, `dir`, `destination`, …) are refused outside `/work` also
  when relative, any other value that looks like a path (absolute, or going up with `..`) is checked as well, and
  lists of files (`media_import.paths`, `file.import.paths`, …) become absolute paths in `/work`; symlinks out of
  `/work` are refused too.
- **No inline files.** The PNG of `render_preview` and `render_frame` is saved into `/work` and replaced by its path;
  so is the `pngBase64` of `graphics.template.thumbnail` without a `path`.
- **Timeouts.** Each call is limited to `CRAFT_CALL_TIMEOUT_MS` (default from `craft.json`, 900 s, for long
  renders); startup to `CRAFT_START_TIMEOUT_MS` (default 30 s).
- `GET /healthz` returns 200; SIGTERM closes all sessions and exits within a few seconds.

Rendering and encoding run on the CPU, so no GPU is needed; give the plugin more CPUs for faster exports. The
preloaded `meminfo.c` shim caps `MemTotal` in `/proc/meminfo` by the container's memory limit
([details](../craft-common/README.md#working-memory-in-a-container)).

## The window

People can open FilmCraft from WorkMux while the bot works. Both work on the same project: the person sees the bot's
steps live, the bot is told when the person changed something, and after closing the bot continues without a window. The
window has two versions, switched at its top at any time; the project moves along, the undo history does not. How it
works is in [`craft-common/`](../craft-common/README.md#the-window).

| | In the browser (default) | Cloud |
| --- | --- | --- |
| Runs | FilmCraft's web version, on the person's device (WebGPU, or WebGL2) | the desktop app on the machine, streamed as a picture |
| Smoothness | depends on the device; nothing is streamed but the project and the media it reads | depends on the machine's CPU and the connection |
| Desktop app and X server on the machine | not running | running while the window is open |
| Bot's tools | the same; its edits run in the open page, exports, previews and commands that name files on the machine | the same; everything runs in the desktop app |
| Page closed, phone asleep, connection lost | the bot goes on on the machine, every step happens once; the page loads the current state on return | the bot goes on in the desktop app |
| Person's changes | written into the project file within about a second; without a file into a draft `/work/<name>-window-<time>.fcproj` | saved by the person in the app |
| Files from the person's device | "Add files", the app's import or drag and drop: they go to `/work` first | upload in WorkMux |
| Export | "Export" at the top renders the open sequence on the machine into `/work` | the app's own export |

Somebody whose role only allows watching sees everything and changes nothing: in the browser version nothing their page
sends is taken, in the Cloud version their input is dropped on the server.

### Limits of the version in the browser

- The app's own export does not work there, use the "Export" button (H.264 MP4) or ask the bot. Its Save As cannot offer
  folders: the project goes to a free name in `/work`, e.g. `qa (2).fcproj`.
- Proxies, pre-rendering, Project Manager, mask tracking, transcription, speech, templates and presets work only for the
  bot or in the Cloud version. Only fonts of the app are available to the page, a title with another font looks different
  than in the export.
- Relinking offline media adds the picked file to `/work` but does not relink it; use the Cloud version.
- Large MKV, WebM, audio and image files are read whole into the memory of the browser; from 192 MB the page suggests the
  Cloud version. MP4 and MOV are read piece by piece.
- A page closed without warning (a crash, a killed browser) loses up to about a second of the person's last changes.
- One page works at a time, others watch and can take control. Changes made while disconnected are taken over when the
  project did not change meanwhile; otherwise they are kept in a `-window-` file and both sides are told.
- A browser with neither WebGPU nor WebGL2 gets a message and the button "Use the Cloud version".

On a phone (tried at 390×844 with touch in Chromium's emulation):

- The app has no layout for narrow screens. Both versions lay it out at least 1000 px wide and scale it down; "Zoom" enlarges
  it, and while it is on, a finger moves the picture and two fingers zoom instead of working in the app. Panels stay small.
- Moving the playhead, selecting a clip, adding a file and switching versions work by touch. In the emulation the text
  field got the focus, which opens the on-screen keyboard, only with the second tap.
- **Not verified:** a real phone, iOS Safari and a phone that was locked for long. The tests stand in for sleep and
  hidden pages.

### Good to know

- Opening, closing and switching keeps the project, its path and unsaved changes, and does not write the project file. The **undo
  history is lost** in both directions.
- A running export finishes first; the page says so.
- WorkMux marks the files a person changed in the window. In the Cloud version a project the person saves while a tool
  call of the bot runs is not marked.
- Uploaded projects can be opened and saved over. Into a folder created by an upload the app cannot write: it reports
  "Permission denied", the page says it too, and the project has to be saved elsewhere in `/work`. Unsaved changes of
  such a project continue without a path after the window closes.
- When a person opens another project in the window, the bot is told the name and path of both. The project before is not
  saved by that: in the browser version the person's work stays in its file or draft, in the Cloud version only what was saved
  stays. FilmCraft opens its demo project without asking, from the Import page and from the button in the middle of the
  Timeline when no sequence is open.
- The Cloud version says "Connecting…" until the first picture is there and drops mouse and keys until then. With several
  people who control it the picture has the size of the page that opened or changed its size last; the others see it scaled.
  A page narrower than 1000 px, like a phone, does not change the size while a wider one is connected.
- While a person has a dialog open, the bot's calls are refused with a message. A file dialog stays above the app and cannot be minimized. Commands that would discard a person's
  unsaved work are refused as well.
- `render_preview` and `render_frame` return a screenshot of the Program panel while the Cloud version is open and move
  the playhead; `file.exportFrame` renders the clean frame. In the browser version they render the clean frame.
- FilmCraft has one project open at a time, so the window shows one session; the others go on headless.
- When the app crashes or the person quits it, the bot continues with a copy at most about 10 s old. The copies show up
  as "Copy of the project saved to …" in the app's status bar.
- The app cannot reach `api.github.com` and `github.com`, so it neither offers nor installs updates; the pinned version
  stays. Speech and voice models come from other hosts and are not blocked.
- Its periodic auto-save into `/work/Auto-Save` is off.
- In the Cloud version clipboard and sound also need the browser's permission: where direct clipboard access is refused,
  the Clipboard button has a text field; sound starts with a click on "Turn sound on".

Measured on 2026-12-26 on amd64 in a container with this manifest's limits (4 CPUs, 4 GB), no GPU, one viewer at
1600×924:

| | Version 1.0.1 | Window closed | Window open |
| --- | --- | --- | --- |
| Files in the image | 348 MB | 1296 MB | |
| Server ready after start (medians of two runs of 8) | 181 / 235 ms | 222 / 225 ms | |
| `initialize` (medians of two runs of 8) | 30 / 45 ms | 36 / 39 ms | |
| Memory of server and engine, new session | 47–49 MB | 45–48 MB | |
| Export of 12 s 1080p30 H.264 with a title (medians of two runs of 5) ¹ | 15.4 / 13.5 s | 15.4 / 14.5 s | |
| `project_inspect` call (medians of two runs of 5 × 200) ¹ | 3.5 / 2.9 ms | 3.8 / 2.8 ms | |
| Memory of the container, small project | | 106–124 MB | 239–251 MB |
| CPU, idle | | 0.0 cores | 0.3 cores, also without a viewer |
| Memory / CPU, playing 1080p30 H.264 | | | up to 1.4 GB / 2.1–3.6 cores |

¹ Outside the container, both versions in turn on the same 4 cores of a shared machine, the first run next to other load.
Single exports took 11–22 s with both, more than the medians differ.

- After playback the load returned to idle within a second in three of three tries (0.3 cores, measured for a minute
  each, outside the container). One earlier measurement had 2.2 cores after stopping; it did not come back.
- Opening took 1.2–1.8 s and closing 0.4–0.6 s with a project of a few clips.
- Cloud version, from loading the page to a picture the person can work in, with a proxy that adds 60 ms each way, on a shared
  machine under load: one person 0.9–1.7 s in version 1.2.0 and 1.0–1.5 s in 1.2.1, after ten quick reloads once 8.6 s in 1.2.0 (Xvnc
  had blacklisted everybody) and 1.0–1.4 s in 1.2.1. A second person with another window size next to the
  first one: 2.4, 2.5, 5.3, 14.1, 15.7 and 27.5 s and twice not within 30 s in 1.2.0 (the two pages resized the desktop in
  turns and Xvnc closed 83 connections), 1.1–2.0 s in 25 tries in 1.2.1 (none closed).
- Playing 1080p on the CPU is not smooth: the test clip ran at about 8 frames per second. Use proxies or a lower
  playback resolution. The memory and CPU limits of the manifest did not have to change.
- **Playback in both versions** (1080p30 H.264, resolution 1/2, window 1600×924, `perf.stats` after 8 s, container with 4
  CPUs, **no GPU on either side**, the browser drawing in software): Cloud 65 frames shown and 112 dropped, about 8 per
  second; in the browser 5 shown and 236 dropped, under 1 per second. In a small window (1010×640) the browser reached
  about 14 per second, so it is the drawing that is slow, not the decoding. The version in the browser needs a device with a GPU;
  its smoothness there is **not verified**. On a device without a GPU take the Cloud version.
- The web version adds 16 MB to the image (compressed wasm and scripts, from 1296 to 1312 MB; the second number is the
  first plus the size of the added files). The page was ready in about 1 s next to the machine; it downloads 15 MB the first
  time.
- The image grew by the desktop app (115 MB), Mesa with LLVM for software Vulkan and the libraries of `zenity`, which
  shows the file dialogs (it depends on WebKitGTK).
- **Not verified:** arm64 (the checksum of the arm64 package and the Debian packages exist, nothing was run) and a GPU.

## Version

FilmCraft **0.20.1**, pinned in `craft.json` with the SHA-256 of the release `.deb` (amd64 and arm64); the generated
`Dockerfile` carries them as `ARG` defaults. `filmcraft-cli`, the desktop app `filmcraft` and the licence files are
extracted from the package. To update, change `version` and both
checksums in `craft.json` from the release's `SHA256SUMS.txt` (no `-rc` releases) and run `node craft-common/sync.mjs`.
The web version (`filmcraft-web-<version>.zip`, `gui.web.sha256`) is of the same release, so that both read the same
project files.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `WORK_DIR` | `/work` | the only directory tools may read and write |
| `CRAFT_CLI` | `filmcraft-cli` | the FilmCraft CLI |
| `CRAFT_CALL_TIMEOUT_MS` | `900000` | per tool call |
| `CRAFT_START_TIMEOUT_MS` | `30000` | start of a FilmCraft process |
| `SESSION_IDLE_MINUTES` | `30` | close an MCP session after this much inactivity (the manifest's `idleMinutes`) |
| `MAX_SESSIONS` | `4` | FilmCraft processes at once; the least recently used is closed beyond it (logged; its client gets a 404 that says so) |
| `CRAFT_GUI_PORT` | `8081` | HTTP port of the window (`gui.port` in `craft.json`) |
| `CRAFT_GUI_DIR` | `~/.craft-window` | working files of the window, outside `/work` |
| `CRAFT_WEB_DIR` | `/usr/share/craft-web` | the web version of the app |
| `WORKMUX_UI_TOKEN` | — | secret that WorkMux sends with every request of the window; without it the window stays closed ([contract](../craft-common/README.md#the-contract-with-workmux)) |
| `FILMCRAFT_*` | — | passed to the headless `filmcraft-cli` |

## Run locally

```sh
docker build -t workmux-plugin-filmcraft filmcraft
docker run --rm -p 8080:8080 workmux-plugin-filmcraft
curl http://localhost:8080/healthz
```

Then point any MCP client with streamable HTTP at `http://localhost:8080/mcp`.

## License

This wrapper is MIT (see the repository's `LICENSE`). FilmCraft itself is MIT/Apache-2.0; its licence files are in
the image under `/usr/share/doc/filmcraft` and `/usr/share/doc/filmcraft-web`. The window's page uses noVNC (MPL-2.0), unmodified, installed from npm.
