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

People can open the FilmCraft desktop app from WorkMux while the bot works. Both work on the same project: the person
sees the bot's steps live, the bot is told when the person changed something, and after closing the bot continues
without a window. The person has mouse, keyboard with shortcuts and diacritics, the clipboard in both directions, the
app's file dialogs (they start in `/work`) and sound. Somebody whose role only allows watching sees and hears
everything, their input is dropped on the server. How it works is in
[`craft-common/`](../craft-common/README.md#the-window).

Good to know:

- Opening and closing keeps the project, its path and unsaved changes, and never writes the project file. The **undo
  history is lost** in both directions.
- A running export finishes first; the page says so.
- WorkMux marks the files a person changed in the window. A project the person saves while a tool call of the bot runs is
  not marked.
- Uploaded projects can be opened and saved over. Into a folder created by an upload the app cannot write: it reports
  "Permission denied", the page says it too, and the project has to be saved elsewhere in `/work`. Unsaved changes of
  such a project continue without a path after the window closes.
- While a person has a dialog open, the bot's calls are refused with a message. Commands that would discard a person's
  unsaved work are refused as well.
- `render_preview` and `render_frame` return a screenshot of the Program panel while the window is open and move the
  playhead; `file.exportFrame` renders the clean frame.
- FilmCraft has one project open at a time, so the window shows one session; the others go on headless.
- When the app crashes or the person quits it, the bot continues with a copy at most about 10 s old. The copies show up
  as "Copy of the project saved to …" in the app's status bar.
- The app cannot reach `api.github.com` and `github.com`, so it neither offers nor installs updates; the pinned version
  stays. Speech and voice models come from other hosts and are not blocked.
- Its periodic auto-save into `/work/Auto-Save` is off.
- Clipboard and sound also need the browser's permission: where direct clipboard access is refused, the Clipboard button
  has a text field; sound starts with a click on "Turn sound on".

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
- Playing 1080p on the CPU is not smooth: the test clip ran at about 8 frames per second. Use proxies or a lower
  playback resolution. The memory and CPU limits of the manifest did not have to change.
- The image grew by the desktop app (115 MB), Mesa with LLVM for software Vulkan and the libraries of `zenity`, which
  shows the file dialogs (it depends on WebKitGTK).
- **Not verified:** arm64 (the checksum of the arm64 package and the Debian packages exist, nothing was run) and a GPU.

## Version

FilmCraft **0.20.1**, pinned in `craft.json` with the SHA-256 of the release `.deb` (amd64 and arm64); the generated
`Dockerfile` carries them as `ARG` defaults. `filmcraft-cli`, the desktop app `filmcraft` and the licence files are
extracted from the package. To update, change `version` and both
checksums in `craft.json` from the release's `SHA256SUMS.txt` (no `-rc` releases) and run `node craft-common/sync.mjs`.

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
the image under `/usr/share/doc/filmcraft`. The window's page uses noVNC (MPL-2.0), unmodified, installed from npm.
