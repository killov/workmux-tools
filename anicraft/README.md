# AniCraft — WorkMux plugin

[AniCraft](https://getartcraft.com/apps/anicraft) is an open-source 2D vector animation app in the style of
Flash/Animate, written in Rust, one of the [ArtCraft](https://getartcraft.com/apps) applications
([source](https://github.com/storytold/anicraft)). This plugin runs its headless engine (`anicraft-cli mcp`) in a
container and exposes it to WorkMux bots as a streamable HTTP MCP server. Bots see the tools as `anicraft__<tool>`.

The plugin is built from the shared Craft base in [`craft-common/`](../craft-common/): `server.mjs`, `meminfo.c`,
`package.json`, `package-lock.json`, `Dockerfile` and `gui/` here are generated — edit `craft.json` or `craft-common/` and run
`node craft-common/sync.mjs` instead.

## What a bot can do

Draw shapes and paths, build symbols, add keyframes, motion and shape tweens on a timeline with layers and scenes,
import SVG, PNG, JPEG and sound (WAV, OGG, MP3) — every menu action of the desktop app is an engine command — render
PNG frames and export animated GIF, PNG and WebP, MP4 and WebM, Lottie JSON, SVG and PNG frames, PNG sequences, sprite sheets and
HTML. All files live in `/work`, the container's working directory; results are handed to the user with
`plugin_download_file`.

Tools (from `anicraft-cli mcp`):

| Tool | What it does |
| --- | --- |
| `anicraft_commands` | find engine commands by `filter` (e.g. `draw.ellipse`, `timeline.create_motion_tween`, `motion.set_key`, `file.export_gif`), with their parameter docs |
| `anicraft_run` | run one engine command: `{"command": ..., "params": {...}}` |
| `anicraft_run_script` | run several commands in order: `{"steps": [{"command": ..., "params": {...}}, ...]}` |
| `anicraft_document` | the open document with its layers and frames |
| `anicraft_render` | PNG of a frame, saved into `/work` (the path is returned) |

Typical session ("animate a bouncing ball for 3 s, return a GIF"):

1. `anicraft__anicraft_run_script` with the steps
   `file.new {"width": 400, "height": 400, "fps": 24}`,
   `draw.ellipse {"x": 170, "y": 20, "w": 60, "h": 60, "fill": "#e53935"}`,
   `timeline.insert_frame {"frame": 71}` (72 frames = 3 s),
   `timeline.create_motion_tween {"frame": 0}` and
   `motion.set_key {"property": "y", "value": ..., "frame": ...}` for frames 0, 18, 36, 54 and 71.
2. `anicraft__anicraft_render {"frame": 18}` → `/work/anicraft_render-<time>.png`.
3. `anicraft__anicraft_run {"command": "file.export_gif", "params": {"path": "/work/ball.gif"}}` →
   `{"frames": 72, "written": "/work/ball.gif"}`; then `plugin_download_file`.

Frames in params are 0-based. A command that would overwrite a file or drop unsaved work is refused without
`"confirm": true`; the instructions tell the bot to use a new file name for every export. SVG is brought in with
`file.import` (into the open document); `file.open` reads `.anicraft` projects only. `file.export_svg` writes one
frame.

## How it works

`server.mjs` (Node 22, `@modelcontextprotocol/sdk`) listens on `0.0.0.0:8080/mcp`:

- **One AniCraft process per MCP session.** `initialize` starts `anicraft-cli mcp` (cwd `/work`) over stdio; the
  session's `Mcp-Session-Id` maps to it. Closing the session (`DELETE`, idle timeout, SIGTERM) kills the process.
  An unknown session id gets HTTP 404 so the client re-initializes. A new session has an empty document only — the
  instructions tell the bot to save `.anicraft` files (`file.save_as`) and reopen them with `file.open`.
- **tools/list, tools/call and resources are forwarded** to AniCraft (its own tool list and server instructions,
  with a WorkMux note on top).
- **Paths stay in `/work`.** The server refuses every path outside `/work`: file keys inside `anicraft_run` params and
  `anicraft_run_script` steps (`path`, `dir`, …), any other value that looks like a path (absolute, or going up with
  `..`), and symlinks out of `/work`. AniCraft itself gets `/work` as its automation read and write root (needed since
  0.3.0), headless as well as in the window.
- **No inline files.** The PNG of `anicraft_render` is saved into `/work` and replaced by its path.
- **Timeouts.** Each call is limited to `CRAFT_CALL_TIMEOUT_MS` (default from `craft.json`, 600 s, for long
  exports); startup to `CRAFT_START_TIMEOUT_MS` (default 30 s).
- `GET /healthz` returns 200; SIGTERM closes all sessions and exits within a few seconds.

`file.export_video` (MP4, WebM) encodes with `ffmpeg`, which the image installs from Debian (`aptPackages` in
`craft.json`). Rendering runs on the CPU, so no GPU is needed. The preloaded `meminfo.c` shim caps `MemTotal` in
`/proc/meminfo` by the container's memory limit ([details](../craft-common/README.md#working-memory-in-a-container)).

## The window

People can open AniCraft from WorkMux while the bot works: the desktop app runs on the machine and the page shows its
picture. Both work on the same project. The person sees the bot's steps live, the bot is told when the person changed
something, and after closing the bot goes on without a window. How it works is in
[`craft-common/`](../craft-common/README.md#the-window). There is no version in the person's browser: the releases of
AniCraft have no web build (checked up to 0.3.0 and the prerelease 0.4.0 on 2026-12-26).

- **Projects and exports are files in `/work`.** The file dialogs of the app start there. An export runs on the machine.
- **Closing the page or losing the connection** stops nothing: the app goes on, every step of the bot happens once, and
  the page shows the current state on return.
- **Opening and closing** keep the project, its path, unsaved changes, scene, frame, layer and selection, and do not
  write the project file. The undo history is lost in both directions, and a symbol open for editing is closed; the bot
  is told.
- **Exports of the bot** (`file.export_*` of whole movies and `file.publish`) run beside the window in an engine of their
  own, on a copy of the project, so both can work on meanwhile. In a script together with other steps an export runs in the
  window, which answers a call for about 70 s at most. `file.export_png`, `file.export_svg` and `anicraft_render` run in the
  window.
- **A role that only allows watching** sees everything; its mouse, keys and clipboard are dropped on the server. Without
  the token of WorkMux the port answers 401.

### Limits

- **Tabs.** The bot works in the tab that is shown. When a person goes to another one, the bot is told the name and path of
  both projects. The other tabs do not outlive the window: unsaved ones are saved as
  `/work/<name>-window-<time>.anicraft`, and the bot is told.
- **Shared position.** Scene, frame, layer and selection belong to the document, so a click of the person moves them for the
  bot too. Its instructions tell it to set them before it draws.
- **Object drawing** is switched on when the window opens, as in the headless engine: shapes stay separate objects. A person
  who switches it off (tool options) gets merged shapes, and so does the bot until the window opens again.
- While a file dialog is open, the bot's calls are refused with a message. **Dialogs inside the app** (document settings,
  "Save changes?") cannot be seen from outside: the bot's calls go on behind them. A "Don't Save" there also discards what
  the bot has done in that tab since the last save.
- A drag of the person that takes long holds the bot's call until it ends; the bot gets an error after 20 s.
- Commands that would discard a person's unsaved work are refused. A saved command that the bot runs from a file
  (`macro.run`) is not looked into.
- When the app crashes or the person quits it, the bot goes on with a copy at most about 10 s old; a newer state that the app
  saved itself becomes a `-window-` file in `/work`.
- **When the plugin itself is killed**, the unsaved tabs, as the app last saved them by itself, become `-window-` files the next time
  the window opens. The person reads their paths in the window, the bot gets them with its next result. Projects that cannot be
  saved into `/work` (a full disk, no right to write) wait in `~/.craft-window/unsaved` in the container; both are told, and
  opening the window again saves them. This works after a restart of the process or of the same container. A **new container
  starts empty**, as `/work` does: what was not downloaded is gone.
- The app cannot reach `api.github.com` and `github.com`: "Check for Updates" fails and the pinned version stays.
- Clipboard and sound need the browser's permission, see the buttons at the top.
- **On a phone** (tried at 390×844 and 844×390 with touch in Chromium's emulation): the app has no layout for narrow screens,
  so the desktop is at least 1000×600 and shown smaller. Upright the whole app is visible, with Properties, Library and the
  timeline, but tiny. "Zoom" enlarges it; while it is on, a finger moves the picture and two fingers zoom. Turn it off to work:
  choosing a tool and drawing with a finger hit the right place. On its side the app shows only the upper
  part of its tool column. A real phone was **not verified**.

### Measured

On 2026-12-26 on amd64 in a container with 2 CPUs and 2 GB, no GPU, on a shared machine; project of 2400 frames
1280×720 with one tween, viewer at 1600×924:

| | Version 1.0.2 | 1.1.0, window closed | 1.1.0, window open |
| --- | --- | --- | --- |
| Files in the image | 719 MB | 1224 MB | |
| Memory of the container | | 39–44 MB | 240 MB |
| CPU, idle | | 0.0 cores | 0.0 cores |
| Playing | | | 24 frames per second, 2.0 cores, 1.4 GB |
| Export to MP4 | | 32–34 s, up to 0.65 GB | 28 s, up to 2.0 GB after playing |
| `anicraft_run` with `draw.rect` | | | 0.35 s |

- The app keeps drawn frames in memory (up to about 1 GB after playing), and an export beside it needs its own. Together they
  reached the limit of 2 GB, so the manifest now asks for 4 GB.
- Opening took 1.7–2.1 s; with a project of 61 MB about 6 s, and each call of the bot about 0.5 s.
- An export of 9000 frames took 196 s with the window open and did not disturb it.
- The image grew by the desktop app (55 MB), Mesa with LLVM for drawing without a GPU and the libraries of `zenity`, which
  shows the file dialogs.
- **Not verified:** arm64 (only the checksum of the package) and a GPU.

## Version

AniCraft **0.3.0**, pinned in `craft.json` with the SHA-256 of the release `.deb` (amd64 and arm64); the generated
`Dockerfile` carries them as `ARG` defaults. `anicraft-cli`, the desktop app `anicraft` and the licence files are
extracted from the package. The window needs at least 0.3.0 (`--control` and `mcp --bridge`). To update, change `version` and both
checksums in `craft.json` from the release's `SHA256SUMS.txt` (no `-rc` releases) and run `node craft-common/sync.mjs`.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `WORK_DIR` | `/work` | the only directory tools may read and write |
| `CRAFT_CLI` | `anicraft-cli` | the AniCraft CLI |
| `CRAFT_CALL_TIMEOUT_MS` | `600000` | per tool call |
| `CRAFT_START_TIMEOUT_MS` | `30000` | start of an AniCraft process |
| `SESSION_IDLE_MINUTES` | `30` | close an MCP session after this much inactivity (the manifest's `idleMinutes`) |
| `MAX_SESSIONS` | `4` | AniCraft processes at once; the least recently used is closed beyond it (logged; its client gets a 404 that says so) |
| `CRAFT_GUI_PORT` | `8081` | HTTP port of the window (`gui.port` in `craft.json`) |
| `CRAFT_GUI_DIR` | `~/.craft-window` | working files of the window, outside `/work` |
| `WORKMUX_UI_TOKEN` | — | secret that WorkMux sends with every request of the window; without it the window stays closed ([contract](../craft-common/README.md#the-contract-with-workmux)) |
| `ANICRAFT_*` | — | passed to the headless `anicraft-cli` |

## Run locally

```sh
docker build -t workmux-plugin-anicraft anicraft
docker run --rm -p 8080:8080 workmux-plugin-anicraft
curl http://localhost:8080/healthz
```

Then point any MCP client with streamable HTTP at `http://localhost:8080/mcp`.

## License

This wrapper is MIT (see the repository's `LICENSE`). AniCraft itself is MIT/Apache-2.0; its licence files are in
the image under `/usr/share/doc/anicraft`. The window's page uses noVNC (MPL-2.0), unmodified, installed from npm.
