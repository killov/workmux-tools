# DesignCraft — WorkMux plugin

[DesignCraft](https://getartcraft.com/apps/designcraft) is an open-source page layout and publishing application
written in Rust, one of the [ArtCraft](https://getartcraft.com/apps) applications
([source](https://github.com/storytold/designcraft)). This plugin runs its headless engine (`designcraft-cli mcp`) in
a container and exposes it to WorkMux bots as a streamable HTTP MCP server. Bots see the tools as
`designcraft__<tool>`.

The plugin is built from the shared Craft base in [`craft-common/`](../craft-common/): `server.mjs`, `meminfo.c`,
`package.json`, `package-lock.json`, `Dockerfile` and `gui/` here are generated — edit `craft.json` or `craft-common/` and run
`node craft-common/sync.mjs` instead.

## What a bot can do

Create documents from page presets (A4, Letter, …) or open DesignCraft projects, IDML and InDesign `.indd`/`.indt`
files (converted to IDML); lay out text frames with columns, character and paragraph styles and threading; place
images (PNG, JPEG, WebP, GIF, TIFF), PDF pages, Word/RTF/Markdown/plain text and Excel tables; every action of the
desktop app is an engine command. Pages render to PNG previews and export as print PDF (PDF/X-4, PDF/X-1a), PNG or JPEG pages, IDML and EPUB.
All files live in `/work`, the container's working directory; results are handed to the user with
`plugin_download_file`.

Tools (from `designcraft-cli mcp`):

| Tool | What it does |
| --- | --- |
| `new_document` | new active document from a `preset` (`A4`, `Letter`, …) or `width`/`height` in points, with columns, margins, bleed |
| `open_document`, `save_document` | open a `.designcraft`, IDML or InDesign `.indd`/`.indt` file (converted to IDML); save the document as `.designcraft` |
| `inspect_document` | pages, frames (bounds, columns), stories (overset), styles, swatches, selection |
| `get_story`, `set_story_text` | read and replace the text of a story |
| `place_image` | place an image from `/work` into a frame or a new frame at `x`, `y`, `width` |
| `list_commands` | find engine commands by `filter` (`frame.create`, `type.char`, `object.textFrameOptions`, `file.exportPdf`, …), with their parameter docs |
| `execute`, `batch` | run one or several engine commands (`batch` passes results on with `"$0.id"`) |
| `render_page` | PNG of a page, saved into `/work` (the path is returned) |
| `export_png` | write a page as PNG or JPEG |
| `select_tool`, `pointer`, `key`, `type_text`, `ime` | drive the tools, pointer and keyboard like a user |

The desktop-only tools (`screenshot`, `click`, `drag`, `menu_list`, `ui_*`, `dialog_*`) only return an error in the
headless engine and are not listed.

Typical session ("lay out an A4 flyer with a headline, an image and two columns of text, return PDF"):

1. Upload `photo.png` to `/work`; `designcraft__new_document {"preset": "A4"}` (595.28 × 841.89 pt, margins 36 pt).
2. `designcraft__execute {"command": "frame.create", "params": {"rect": [36, 36, 559, 100], "content": "text",
   "text": "Summer Fair 2026"}}` → `{"id": 8, "story": 9}`.
3. `designcraft__place_image {"path": "/work/photo.png", "x": 36, "y": 120, "width": 523}`.
4. `designcraft__execute {"command": "frame.create", "params": {"rect": [36, 470, 559, 806], "content": "text",
   "text": "…"}}`, then `designcraft__execute {"command": "object.textFrameOptions", "params": {"columns": 2,
   "gutter": 12}}` (the caret is still in the new frame).
5. `designcraft__inspect_document {}` → three items, the text frame with `"columns": 2`; `designcraft__render_page
   {"page": 0}` → `/work/render_page-<time>.png`.
6. `designcraft__execute {"command": "file.exportPdf", "params": {"path": "/work/flyer.pdf"}}`, then
   `plugin_download_file`.

## How it works

`server.mjs` (Node 22, `@modelcontextprotocol/sdk`) listens on `0.0.0.0:8080/mcp`:

- **One DesignCraft process per MCP session.** `initialize` starts `designcraft-cli mcp --automation-read-root /work
  --automation-write-root /work` (cwd `/work`) over stdio; the session's `Mcp-Session-Id` maps to it. Closing the
  session (`DELETE`, idle timeout, SIGTERM) kills the process. An unknown session id gets HTTP 404 so the client
  re-initializes. The open document lives in the process only, so a new session starts empty — the instructions tell
  the bot to save into `/work`.
- **tools/list, tools/call and resources are forwarded** to DesignCraft (its own tool list and server instructions,
  with a WorkMux note on top), without the desktop-only tools.
- **Paths stay in `/work`.** The engine itself refuses files outside its read and write roots (`/work`); on top of
  that the bridge resolves top-level `path`-like arguments against `/work` and refuses them outside it (symlinks
  included); file paths inside `execute` params and `batch` steps are checked too. The check is by shape: any string
  argument that starts with `/` or `../` counts as a path, so a text such as `/etc` in `set_story_text` is refused.
- **No inline files.** DesignCraft accepts and returns file bytes as `base64` (`place_image`, `file.place`, and
  `file.exportPdf`/`file.exportIdml`/`file.exportEpub` without a `path`). The bridge removes `base64` from the tools'
  input schemas and refuses it in arguments, also inside `execute` params, `batch` steps and a `batch` `script`
  (`"argBase64Keys"` and `"jsonTextKeys"` in `craft.json`). `file.exportPdf` without a `path` answers a file in
  `/work`: the PDF is saved as `.pdf` and its `path` returned (`"base64Formats"`); `file.exportIdml` and
  `file.exportEpub` without a `path` fail without returning the bytes, so export them with a `path`. A `base64`
  that holds no file bytes (`list_commands` describes the parameter as `"base64": "string"`) passes unchanged, and a
  text such as `{"base64": "x"}` in `set_story_text` is not refused. The PNG of `render_page` is saved into `/work`
  and replaced by its path (`"previewTools"`).
- **Timeouts.** Each call is limited to `CRAFT_CALL_TIMEOUT_MS` (default from `craft.json`, 300 s, for long documents
  and PDF/X exports); startup to `CRAFT_START_TIMEOUT_MS` (default 30 s).
- `GET /healthz` returns 200; SIGTERM closes all sessions and exits within a few seconds.

Layout and rendering run on the CPU, so no GPU is needed; the fonts ship inside the engine. The preloaded
`meminfo.c` shim caps `MemTotal` in `/proc/meminfo` by the container's memory limit
([details](../craft-common/README.md#working-memory-in-a-container)).

## The window

People can open DesignCraft from WorkMux while the bot works: the desktop app runs on the machine and the page shows its
picture. Both work on the same document. The person sees the bot's steps live, the bot is told when the person changed
something, and after closing the bot goes on without a window. How it works is in
[`craft-common/`](../craft-common/README.md#the-window).

**There is no version in the person's browser.** DesignCraft has a web build, but a page around it can neither send it a
command nor read the document, so the bot and the person could not share one. Checked on 2026-12-27: the build of 0.21.1 in
a frame with `?host=parent` sends no message to the page around it and offers nothing but the start of its WebAssembly
module, and the sources up to 0.23.0 and `main` have no such interface.

- **Documents and exports are files in `/work`.** The file dialogs of the app start there. An export runs on the machine.
- **Closing the page or losing the connection** stops nothing: the app goes on, every step of the bot happens once, and
  the page shows the current state on return.
- **Opening and closing** keep the document, its path, unsaved changes, layer, selection and text cursor, and do not write
  the document's file. The undo history, the shown page and the zoom are lost in both directions; the first two undo steps
  after it are "Lock Column Guides" and change nothing.
- **Exports of the bot** (`export_png`, `file.exportPdf`, `file.exportIdml`, `file.package`, …) run beside the window in an
  engine of their own, on a copy of the document, so both can work on meanwhile. In a `batch` together with other steps an
  export runs in the window, which answers a call for about 70 s at most.
- **A role that only allows watching** sees everything; its mouse, keys and clipboard are dropped on the server. Without
  the token of WorkMux the port answers 401.

### Limits

- **Tabs.** The bot works in the tab that is shown. When a person goes to another one, the bot is told. The other tabs do
  not outlive the window: unsaved ones are saved as `/work/<name>-window-<time>.designcraft`, and the bot is told.
- **An unsaved document larger than 3 MB that has no file yet** becomes such a `-window-` file when the window opens or
  closes, because it does not fit into a message to the engine. One that has a file keeps it.
- **Shared selection.** Selection, text cursor and layer belong to the document, so a click of the person moves them for the
  bot too.
- **Paths.** The app in the window can read and write outside `/work` as the container's user, the headless engine cannot. The bridge
  therefore also checks the paths in a `batch` `script` and in `script.run` while the window is open. Files that a document links to are not checked.
- While a file dialog or a dialog of the app is open, the bot's calls are refused with a message.
- Commands that would discard a person's unsaved work are refused, in scripts too.
- When the app crashes or the person quits it, the bot goes on with a copy at most about 10 s old; a newer state that the
  app saved itself becomes a `-window-` file in `/work`.
- After a document with large linked files was opened, the bot's first call waits until the app has read them, at most 15 s.
- An uploaded file can be read-only for the app; save such a document under a new name.
- The app draws about 10 times a second without a GPU. A very quick drag can be missed.
- The app cannot reach `api.github.com` and `github.com`: the check for updates fails and the pinned version stays.
- The clipboard needs the browser's permission, see the buttons at the top.
- **On a phone** (tried at 390×844 with touch in Chromium's emulation): the whole app is visible, scaled down from a desktop
  1000 px wide, so its panels are tiny. "Zoom" enlarges the picture; while it is on, a finger moves it and two fingers zoom.
  Turn it off to work: choosing a tool, a double tap into a text and dragging a frame work. A real phone was **not verified**.

### Measured

On 2026-12-27 on amd64 in a container with 2 CPUs and 4 GB, no GPU, on a shared machine; a one-page flyer, viewer open:

| | Version 1.0.1 | 1.1.0, window closed | 1.1.0, window open |
| --- | --- | --- | --- |
| Files in the image | 372 MB | 1358 MB | |
| Memory of the container | | 77–102 MB | 290 MB |
| CPU, idle | | 0.0 cores | 0.4–0.7 cores, up to 0.9 with a blinking text cursor |
| Call of the bot | | a few ms | 1.3–2.0 s |
| Export to PDF | | | 1.6–2.1 s |

- The app draws all the time, also when nobody watches: a window left open costs its CPU until it is closed.
- Opening took 3–4 s. With four pictures of 7 MB each (a document of 28 MB) it took 8 s, the container had 0.5 GB, a call of the bot
  took 2.3–2.9 s and the export to PDF 3.6 s.
- The image grew by the desktop app (161 MB), Mesa with LLVM for drawing without a GPU and the libraries of `zenity`, which
  shows the file dialogs.
- **Not verified:** arm64 (only the checksum of the package) and a GPU.

## Version

DesignCraft **0.21.1**, pinned in `craft.json` with the SHA-256 of the release `.deb` (amd64 and arm64); the
generated `Dockerfile` carries them as `ARG` defaults. `designcraft-cli`, the desktop app
`designcraft` and the licence files are extracted from the package. To update, change `version` and both
checksums in `craft.json` from the release's `SHA256SUMS.txt` (no `-rc` releases) and run `node craft-common/sync.mjs`.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `WORK_DIR` | `/work` | the only directory tools may read and write |
| `CRAFT_CLI` | `designcraft-cli` | the DesignCraft CLI |
| `CRAFT_CALL_TIMEOUT_MS` | `300000` | per tool call |
| `CRAFT_START_TIMEOUT_MS` | `30000` | start of a DesignCraft process |
| `SESSION_IDLE_MINUTES` | `30` | close an MCP session after this much inactivity |
| `MAX_SESSIONS` | `4` | DesignCraft processes at once; the least recently used is closed beyond it |
| `CRAFT_GUI_PORT` | `8081` | HTTP port of the window (`gui.port` in `craft.json`) |
| `CRAFT_GUI_DIR` | `~/.craft-window` | working files of the window, outside `/work` |
| `WORKMUX_UI_TOKEN` | — | secret that WorkMux sends with every request of the window; without it the window stays closed ([contract](../craft-common/README.md#the-contract-with-workmux)) |
| `DESIGNCRAFT_*` | — | passed to the headless `designcraft-cli` |

## Run locally

```sh
docker build -t workmux-plugin-designcraft designcraft
docker run --rm -p 8080:8080 workmux-plugin-designcraft
curl http://localhost:8080/healthz
```

Then point any MCP client with streamable HTTP at `http://localhost:8080/mcp`.

## License

This wrapper is MIT (see the repository's `LICENSE`). DesignCraft itself is MIT/Apache-2.0; its licence files are in
the image under `/usr/share/doc/designcraft`. The window's page uses noVNC (MPL-2.0), unmodified, installed from npm.
