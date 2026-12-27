# DeckCraft — WorkMux plugin

[DeckCraft](https://getartcraft.com/apps/deckcraft) is an open-source presentation editor written in Rust, one of the
[ArtCraft](https://getartcraft.com/apps) applications ([source](https://github.com/storytold/deckcraft)). This plugin
runs its headless engine (`deckcraft-cli mcp`) in a container and exposes it to WorkMux bots as a streamable HTTP MCP
server. Bots see the tools as `deckcraft__<tool>`.

The plugin is built from the shared Craft base in [`craft-common/`](../craft-common/): `server.mjs`, `meminfo.c`,
`package.json`, `package-lock.json`, `Dockerfile` and `gui/` here are generated — edit `craft.json` or `craft-common/` and run
`node craft-common/sync.mjs` instead.

## What a bot can do

Build and edit slide decks: slides with layouts, text, shapes, pictures, tables, charts, SmartArt, themes, transitions,
animations and speaker notes; open PPTX (and DeckCraft's own `.deckcraft`); save PPTX, export PDF (slides, notes or
handouts) and PNG slides. The engine also exports JPEG, animated GIF and an RTF outline; those are not advertised in
the manifest. ODP is not supported by the engine. All files live in `/work`, the container's working directory;
results are handed to the user with `plugin_download_file`.

Tools (from `deckcraft-cli mcp`):

| Tool | What it does |
| --- | --- |
| `new_presentation`, `open_presentation`, `save_presentation` | start a deck with a `theme`, open a `.pptx` from `/work`, save it |
| `export` | PDF, PNG (`all` for every slide: `slide.png` → `slide1.png`, `slide2.png`, …), JPEG, GIF, outline, into `/work` |
| `inspect_document`, `inspect_slide` | the slides, layouts and fonts; one slide's shapes with their ids (slide indexes start at 0) |
| `add_slide`, `go_to_slide` | a slide with a `layout`, `title` and `body` (one bullet per line); move to a slide |
| `add_shape`, `add_text_box`, `set_text` | a preset shape or a text box on the current slide; replace the text of a shape by id |
| `insert_picture`, `insert_table`, `insert_chart` | a picture from `/work`, a table from `data`, a chart from `categories` and `series` |
| `select` | select shapes by id for the commands that act on the selection |
| `list_commands`, `run_command`, `batch` | find engine commands by `filter` (transition, animation, theme, notes, …) and run them |
| `render_slide` | PNG of a slide, saved into `/work` (the path is returned) |

Not listed: `screenshot` and `call_app` need the desktop app and answer for its user interface; `pointer`, `select_tool`, `key` and `type_text` emulate
mouse and keyboard input in the UI — `add_text_box`, `set_text` and `run_command` do the same directly.

Typical session ("make 5 slides about the product, return PPTX and PDF"):

1. `deckcraft__new_presentation {"theme": "Harbor"}` — one title slide.
2. `deckcraft__inspect_slide {"index": 0}` shows the title placeholder's id;
   `deckcraft__set_text {"id": 258, "text": "Acme Widget"}`.
3. Four times `deckcraft__add_slide {"layout": "titleAndContent", "title": "Pricing", "body": "Free tier\nPro\nTeam"}`.
4. `deckcraft__inspect_document {}` shows 5 slides; `deckcraft__render_slide {"slide": 1}` saves a preview PNG.
5. `deckcraft__save_presentation {"path": "/work/product.pptx"}`,
   `deckcraft__export {"format": "pdf", "path": "/work/product.pdf"}`, then `plugin_download_file` for both.

## How it works

`server.mjs` (Node 22, `@modelcontextprotocol/sdk`) listens on `0.0.0.0:8080/mcp`:

- **One DeckCraft process per MCP session.** `initialize` starts `deckcraft-cli mcp --automation-read-root /work
  --automation-write-root /work` (cwd `/work`) over stdio; the session's `Mcp-Session-Id` maps to it. Closing the
  session (`DELETE`, idle timeout, SIGTERM) kills the process. An unknown session id gets HTTP 404 so the client
  re-initializes. A new session has no open presentation and edits stay in memory until `save_presentation` — the
  instructions tell the bot to save after each stage.
- **The window** replaces that process by one connected to the app in the window while it is open, see
  [The window](#the-window).
- **tools/list, tools/call and resources are forwarded** to DeckCraft (its own tool list and server instructions,
  with a WorkMux note on top), without the tools listed above as not listed.
- **Paths stay in `/work`.** Top-level `path`-like arguments of every tool are resolved against `/work` and refused
  outside it (symlinks included); absolute file paths inside `run_command` params and `batch` steps are checked too.
  DeckCraft's own automation roots (`/work` only) stay on as a second fence. The check is by shape: any string
  argument that starts with `/` or `../` counts as a path, so text such as `/etc` in a slide title or `set_text` is
  refused — the instructions tell the bot to rephrase it.
- **No inline files.** The PNG of `render_slide` is saved into `/work` and replaced by its path. So are the file bytes
  that `file.render` (`{"png": ...}`) and `file.saveBytes` (`{"data": ...}`, a `.deckcraft` file) answer through
  `run_command` and `batch` (`base64Formats` in `craft.json`). `export` refuses to run without a `path`.
- **Timeouts.** Each call is limited to `CRAFT_CALL_TIMEOUT_MS` (default from `craft.json`, 300 s); startup to
  `CRAFT_START_TIMEOUT_MS` (default 30 s).
- `GET /healthz` returns 200; SIGTERM closes all sessions and exits within a few seconds.

Layout, rendering and PDF export run on the CPU with the fonts built into the engine, so neither a GPU nor system
fonts are needed. A PPTX that uses fonts the engine does not have (e.g. Arial or Calibri) is drawn with a substitute;
`open_presentation` lists them as `missingFonts`, and `list_commands {"filter": "font"}` finds `font.replace`. The
preloaded `meminfo.c` shim caps `MemTotal` in `/proc/meminfo` by the container's memory limit
([details](../craft-common/README.md#working-memory-in-a-container)).

## The window

People can open DeckCraft from WorkMux while the bot works. Both work on the same presentation: the person sees the bot's
steps live, the bot is told when the person changed something, and after closing the bot continues without a window. The
window has two versions, switched at its top at any time; the presentation moves along, the undo history does not. How it
works is in [`craft-common/`](../craft-common/README.md#the-window).

| | In the browser (default) | Cloud |
| --- | --- | --- |
| Runs | DeckCraft's web version, on the person's device (WebGPU, or WebGL2) | the desktop app on the machine, streamed as a picture |
| Desktop app and X server on the machine | not running | running while the window is open |
| Bot's tools | the same; its edits run in the open page, renders, exports and commands for files, fonts and spelling on the machine | the same; exports run on a copy next to the desktop app, everything else in it |
| Page closed, phone asleep, connection lost | the bot goes on on the machine, every step of a batch happens once; the page loads the current state on return | the bot goes on in the desktop app |
| Person's changes | written into the presentation's file within about a second; without a file into a draft `/work/<name>-window-<time>.deckcraft` | saved by the person in the app |
| Files from the person's device | "Add files", the app's Open or drag and drop: presentations go to `/work` and open, pictures picked in the app go into the slide | upload in WorkMux |
| Export | "Export" at the top writes a PDF on the machine into `/work`; the app's own exports are made in the page and uploaded there | the app's own export |

Somebody whose role only allows watching sees everything and changes nothing: in the browser version nothing their page
sends is taken, in the Cloud version their input is dropped on the server.

### Bot and person at once

- **A step on the machine** (`open_presentation`, `save_presentation`, `insert.dateTime`, spelling, comparing, fonts, every
  command that names a file, and a batch that contains one of them) changes the presentation there and the page loads the
  result: the person loses the undo history and the text cursor. The slide and the selection stay.
- **Undo** by the bot reaches the steps of the side that made the last change: the page, or the machine.
- An open dialog of the person refuses the bot's calls until it is closed. A dialog that a call of the bot opens
  (`shape.sizePosition` without parameters, or in the Cloud version `save_presentation` without a path) is cancelled and
  the bot is told.
- The bot's calls work also while the person runs the slide show.
- **Tabs.** The bot works in the presentation in front. When the person goes to another tab, unsaved work of the bot in
  the one before is saved as `/work/<name>-window-<time>.deckcraft`. Opening, closing and switching the version moves the
  presentation in front; unsaved ones in other tabs become such files, saved ones stay in theirs. Tabs of the web version
  stay only as long as its page is loaded.
- An unnamed presentation without changes counts as empty and does not move.

### Limits of the version in the browser

- **PPTX.** The page works with a `.deckcraft` copy; the machine converts every change and writes the `.pptx`, `.ppsx` or
  `.potx`. What DeckCraft does not know in a PPTX is lost as with every save of it. The first change of the person
  keeps the original as `<name>.pptx.bak`.
- **Fonts.** The web version has fewer fonts built in than the machine: text in Merriweather or Open Sans, for example,
  which some themes use, is shown with a substitute and may wrap elsewhere. The file keeps the font; renders, exports and
  the Cloud version show it. An export made in the page itself has the substitute, "Export" at the top does not.
- **Size.** DeckCraft does not count its changes, so the whole presentation is read with every call and after every pause of the
  person. With ordinary ones nobody notices; with 28 MB of pictures a call of the bot takes 1.5 to 3 s.
- Insert > Date & Time inserts an empty text in the page; the bot's `insert.dateTime` runs on the machine and works.
  There is no spelling check in the page.
- The clipboard inside the app is not shared between the page and the machine.
- When the bot saves under another name, the title inside the app keeps the old one; the bar above it and the file are right.
- After the presentation moved, the first undo in the app is "Set Up Slide Show" and changes nothing.
- A page closed without warning (a crash, a killed browser) loses up to about a second of the person's last changes.
- One page works at a time, others watch and can take control. Changes made while disconnected are taken over when the
  presentation did not change meanwhile; otherwise they are kept in a `-window-` file and both sides are told.
- A browser with neither WebGPU nor WebGL2 gets a message and the button "Use the Cloud version".

On a phone (tried at 390×844 with touch in Chromium's emulation):

- The app has no layout for narrow screens. In the browser version it is laid out 1000 px wide and scaled down: the buttons
  are small, but a slide can be chosen and its text edited with taps. "Zoom" enlarges the page, and while it is on, a finger
  moves the picture instead of working in the app.
- In the Cloud version the app is shown 1:1 and cut off at the right; it does not rearrange. The browser version is the
  better one there.
- **Not verified:** a real phone with its keyboard, iOS Safari and a phone that was locked for long. The tests stand in for sleep
  and hidden pages.

### Good to know

- Opening, closing and switching keeps the presentation, its path and unsaved changes, and does not write its file. An
  unsaved presentation without a file that is larger than 11 MB is the exception: it is saved as
  `/work/<name>-window-<time>.deckcraft` and both sides are told.
- When the app crashes, the bot continues with a copy at most about 10 s old. Other tabs come back from the app's own
  recovery files as `-window-` files.
- For a few seconds after the Cloud version opened, DeckCraft's status bar may say that "file.close" is not available. It is
  harmless.
- Arial is not in the image: the Cloud version, renders and exports show a substitute, as without the window.
- Into a folder created by an upload the app cannot write; save directly in `/work`.
- WorkMux marks the files a person changed in the window. In the Cloud version a presentation the person saves while a
  tool call of the bot runs is not marked.
- DeckCraft in the window cannot reach `api.github.com` and `github.com`, so it neither offers nor installs updates.
- In the Cloud version clipboard and sound also need the browser's permission.

Measured on 2026-12-27 on amd64 in the built image with limits of 2 GB and 2 cores, no GPU, one viewer at 1400×850:

| | Version 1.0.2 | Window closed | In the browser | Cloud |
| --- | --- | --- | --- | --- |
| Files in the image | 348 MB | 1308 MB | | |
| Memory of the container, 11 slides of text | | 58–66 MB | 73–76 MB | 183–191 MB, up to 222 MB in use |
| Memory, 28 MB of pictures | | | 234–288 MB | 329–362 MB, 502 MB during an export |
| CPU, idle | | under 0.02 cores | under 0.02 cores | 0.03 cores |
| CPU, constant scrolling through the slides | | | | both cores |
| Page ready | | | 3.7 s with the start of the app in software rendering | 2 s to switch |

- The image grew by the desktop app (117 MB), the web version (12 MB, compressed), Mesa with LLVM for software Vulkan and
  the libraries of `zenity`, which shows the file dialogs.
- The limits in the manifest stay at 2 GB and 2 cores: with three more sessions that had the same 28 MB open next to the
  Cloud version the container needed 475 MB.
- **Not verified:** arm64 (the checksums exist, nothing was run) and a GPU.

## Version

DeckCraft **0.18.1**, pinned in `craft.json` with the SHA-256 of the release `.deb` (amd64 and arm64); the generated
`Dockerfile` carries them as `ARG` defaults. `deckcraft-cli`, the desktop app `deckcraft` and the licence files are
extracted from the package. To update, change `version` and both
checksums in `craft.json` from the release's `SHA256SUMS.txt` (no `-rc` releases) and run `node craft-common/sync.mjs`.
The web version (`deckcraft-web-<version>.zip`, `gui.web.sha256`) is of the same release.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `WORK_DIR` | `/work` | the only directory tools may read and write |
| `CRAFT_CLI` | `deckcraft-cli` | the DeckCraft CLI |
| `CRAFT_CALL_TIMEOUT_MS` | `300000` | per tool call |
| `CRAFT_START_TIMEOUT_MS` | `30000` | start of a DeckCraft process |
| `SESSION_IDLE_MINUTES` | `30` | close an MCP session after this much inactivity |
| `MAX_SESSIONS` | `4` | DeckCraft processes at once; the least recently used is closed beyond it |
| `CRAFT_GUI_PORT` | `8081` | HTTP port of the window (`gui.port` in `craft.json`) |
| `CRAFT_GUI_DIR` | `~/.craft-window` | working files of the window, outside `/work` |
| `CRAFT_WEB_DIR` | `/usr/share/craft-web` | the web version |
| `WORKMUX_UI_TOKEN` | — | secret that WorkMux sends with every request of the window; without it the window stays closed ([contract](../craft-common/README.md#the-contract-with-workmux)) |
| `DECKCRAFT_*` | — | passed to `deckcraft-cli` |

## Run locally

```sh
docker build -t workmux-plugin-deckcraft deckcraft
docker run --rm -p 8080:8080 workmux-plugin-deckcraft
curl http://localhost:8080/healthz
```

Then point any MCP client with streamable HTTP at `http://localhost:8080/mcp`.

## License

This wrapper is MIT (see the repository's `LICENSE`). DeckCraft itself is MIT/Apache-2.0; its licence files, including
the OFL licences of the built-in fonts, are in the image under `/usr/share/doc/deckcraft` and
`/usr/share/doc/deckcraft-web`. The window's page uses noVNC (MPL-2.0), unmodified, installed from npm.
