# craft-common — shared base of the ArtCraft plugins (not a plugin)

The [ArtCraft](https://getartcraft.com/apps) applications (PhotoCraft, FilmCraft, VectorCraft, …) share one headless
CLI convention: `<app>-cli mcp --automation-read-root <dir> --automation-write-root <dir>` serves the same MCP tools
(`command_list`, `command_run`, `command_batch`, `doc_*`, `render_preview`, …) over stdio, and every release ships
`<app>-<version>-linux-<arch>.deb` with `/usr/bin/<app>-cli` plus a `SHA256SUMS.txt`. A Craft plugin is therefore
the same bridge and the same Dockerfile with different values; this folder holds them once.

## Why copies

WorkMux builds a plugin from its own folder only (`build.context` is the plugin folder), so a plugin cannot import
code from a sibling folder at build time, and downloading the shared code during the build would leave it unpinned.
Each Craft plugin therefore carries a **generated copy** of the shared files, committed in git. `sync.mjs` writes
the copies; `sync.mjs --check` (run by the plugin gate for every folder with a `craft.json` or `gui.json`) fails when a
copy differs from this folder.

| File | Becomes in `<app>/` |
| --- | --- |
| `server.mjs` | `server.mjs` with a GENERATED header — stdio MCP → streamable HTTP bridge, `/work` confinement, inline images to files; reads `/app/craft.json` at runtime |
| `meminfo.c` | `meminfo.c` with a GENERATED header — preloaded shim that caps `MemTotal` in `/proc/meminfo` by the container's memory limit (see below) |
| `package.json`, `package-lock.json` | identical copies (`npm ci` in the image) |
| `Dockerfile.in` | `Dockerfile` with the `craft.json` values as `ARG` defaults (`APP`, `REPO`, `VERSION`, `SHA256_X86_64`, `SHA256_AARCH64`) and the extra apt packages |
| `gui/` | `gui/`, only in a plugin with a window (see [The window](#the-window)) |
| `sync.mjs`, `blocks.mjs` | — the generator |

The manifest (`workmux-plugin.json`) and the plugin's `README.md` are written by hand: description, instructions and
file types differ per application. A change here changes the image of every Craft plugin, so it also raises
`pluginVersion` (and `changelog`) in each of their manifests by hand; the plugin gate fails otherwise. `version` in
`craft.json` is the upstream release, not the plugin version.

## Working memory in a container

The Craft engines size their working memory from `/proc/meminfo` and the memory cgroup, but keep a headroom of 5% of
`MemTotal` (at least 256 MB) for the rest of the system. In a container `MemTotal` is the host's RAM: on a 48 GB host
the headroom is 2.4 GB, more than a 2 GB container limit, and every filter fails with "not enough working memory".
`meminfo.c` is built in the first stage and listed in `/etc/ld.so.preload`; it serves `/proc/meminfo` to the
engine's `open64` with `MemTotal` capped by the cgroup limit (`memory.max`, or v1 `memory.limit_in_bytes`), so the
headroom follows the container's `resources.memoryMb`. Without a limit the file is unchanged.

## craft.json

```json
{
  "app": "photocraft",
  "name": "PhotoCraft",
  "repo": "storytold/photocraft",
  "version": "0.23.1",
  "sha256": { "x86_64": "<64 hex>", "aarch64": "<64 hex>" },
  "aptPackages": [],
  "hideTools": ["^ui_", "^control_call$"],
  "callTimeoutMs": 300000
}
```

| Key | Meaning |
| --- | --- |
| `app` | the folder name, the plugin slug and the CLI name prefix (`<app>-cli`) |
| `name` | human name used in the server's messages |
| `repo` | GitHub `<owner>/<repo>` with the releases |
| `version` | a release `x.y.z` (no `-rc`) |
| `sha256` | SHA-256 of `<app>-<version>-linux-x86_64.deb` and `…-aarch64.deb` from the release's `SHA256SUMS.txt` |
| `aptPackages` | extra Debian packages the CLI needs at runtime (check with `ldd`); `tini` is always installed |
| `hideTools` | regular expressions of tools not offered to bots (the bridge-only ones need the desktop app) |
| `callTimeoutMs` | default limit of one tool call (`CRAFT_CALL_TIMEOUT_MS` overrides it) |
| `engineRoots` | optional, default `true`; `false` for an engine without `--automation-read-root`/`--automation-write-root` (FilmCraft) — see below |
| `mcpArgs` | optional; further switches after `mcp` for an engine that hides tools behind them (Craft Anything `--restricted`, `--deep`, `--all-tools`); switches only, no values and no `--automation-*` (sync.mjs refuses them) |
| `relativePaths` | optional, default `false`; `true` for an engine that takes only forward-slash paths relative to its roots and refuses absolute ones (TextureCraft) — see below; cannot be combined with `encodeMp3` |
| `fileKeys` | optional; further argument keys that name files or folders in the app's commands (LightCraft `folder.move` `into`, `folder.create` `parent`, …), checked like `path` inside `command_run` params and `command_batch` steps |
| `nonFileArgs` | optional; tool name → top-level argument keys of that tool that look like file keys but are not files (EffectCraft `set_property` `path` is a property path like `transform/opacity`: `{"set_property": ["path"]}`); they are passed on unchanged and checked like any other string (see below) |
| `base64Keys` | optional; further JSON keys of file bytes in the app's answers besides `dataBase64`/`pngBase64` (FigCraft `export` without a path answers `{"format": ..., "data": ...}`); next to a `format` each becomes a file in `/work` and its `path`, without one it stays plain data |
| `encodeMp3` | optional, default `false`; `true` adds the bridge's own `encode_mp3` tool for an engine that bounces audio but cannot write MP3 (SoundCraft) — see below; put `lame` into `aptPackages` |
| `base64Formats` | optional; JSON keys of file bytes in every answer of the app, also without a `format` next to them, mapped to the format of those bytes (DeckCraft `file.render` answers `{"png": ...}`, `file.saveBytes` `{"data": ...}`: `{"png": "png", "data": "deckcraft"}`); a `format` in the answer wins, bytes that do not match the mapped format are refused (see below) |
| `argBase64Keys` | optional; argument keys under which the app also takes file bytes (DesignCraft `base64` in `place_image` and `file.place` params): refused at any depth (also in `execute` params and `batch` steps) and removed from the tools' input schemas, so files come in as paths only; in answers such a key that does not hold file bytes stays plain data (see below) |
| `jsonTextKeys` | optional, needs `argBase64Keys`; string arguments holding JSON text (DesignCraft `batch` `script`, lines of `command.id {json}`), refused when they contain an `argBase64Keys` key with a string value; other text arguments may show such a key |
| `previewTools` | optional; the app's tools that answer with an inline preview image besides `render_preview` & co. (DesignCraft `render_page`); their description tells the bot the PNG is saved into `/work` |
| `gui` | optional; gives the plugin a window with the desktop app (FilmCraft) — see [The window](#the-window) |

## Paths

The bridge checks every tool argument before the child sees it; a value outside `/work` (also through a symlink)
fails the call with an error that names the argument:

- top-level file keys (`path`, `file`, `dir`, `out`, …) are resolved against `/work` and passed on as absolute paths,
  except the keys `nonFileArgs` names for a tool: they are not files there (EffectCraft `add_keyframe.path` is a
  property path), so they are passed on unchanged and refused only when they look like a path outside `/work`; their
  schema description does not get the "inside `/work`" note either,
- the same keys inside `command_run` params and `command_batch` steps are checked also when relative but passed on
  unchanged (a relative `path` there can be an object id, e.g. VectorCraft's `path-3`, which resolves inside),
- any other string, under any key and at any depth, is checked when it looks like a path: absolute, `..`, or
  containing a `../` step. A text that starts with `/` is refused as well; that is the price of the general rule.

With `"relativePaths": true` the checked file paths reach the child relative to `/work` instead (`/work/out/x.glb`
and `./out/x.glb` become `out/x.glb`, `/work` itself becomes `.`), at the top level and under the file keys inside
`command_run` params and `command_batch` steps alike. TextureCraft refuses an absolute path even inside its root, and
a path with a `.` or `..` step. The engine's answers name files relative to `/work` as well; the bridge leaves them as
they are and the plugin's instructions say so.

With `"engineRoots": false` the child runs as plain `<app>-cli mcp` in `/work` and the bridge is the only fence
around `/work`: file keys inside `command_run` params and `command_batch` steps are checked also when relative,
`destination`, `template`, the scratch disk keys and `from`/`to` count as file keys there, and string lists under
`paths`/`files` (top level and nested) are refused outside `/work` and rewritten to absolute paths. Strings in a list
under a file key (also nested lists, e.g. `listing: [[path, size]]`) are checked like the key's own value.

## Inline exports

An export without a destination answers JSON with the file in `dataBase64` (or `pngBase64`, or a key from
`base64Keys`/`base64Formats`). The bridge writes it into `/work` with the extension of its `format` and answers the
`path` instead. A `format` outside the known export formats
(`EXT_BY_FORMAT` in `server.mjs`) or an answer that does not parse is dropped and the call fails: file bytes never
reach the bot inline. A format taken from `base64Formats` (no `format` in the answer) is checked against the leading
bytes of the file when the bridge knows them (`pdf`, `png`, `pptx`; `MAGIC_BY_FORMAT`): one key can carry several
formats (GridCraft's `base64` is a PDF from `file.exportPdf`, an XLSX or CSV from `file.saveBytes`), so bytes of
another format are dropped and the call fails instead of saving them under a wrong extension.

A key from `argBase64Keys` holds file bytes only as canonical base64 of at least 64 characters; any other value (the
app's command docs answer `{"base64": "string"}`) stays plain data, and an answer that is not JSON passes unchanged
when it names no other file bytes key and no such key is followed by a long base64 string. Without `argBase64Keys`
both fail the call as described above (GridCraft).

## MP3 export

With `"encodeMp3": true` the bridge lists one tool of its own, `encode_mp3 {path, out?, bitrate_kbps?}`, and runs it
without the child: `lame --quiet -b <kbps> <path> <out>` (no shell, the call timeout applies). Both paths go through
the same `/work` check as every other argument; `out` defaults to the source's name with `.mp3` next to it, must end
with `.mp3` and differ from `path`. The answer is `{path, bytes}`; a failed encode removes the partial file and
answers `lame`'s message. `CRAFT_LAME_BIN` overrides the binary (the tests use `test/fake-lame.mjs`).

## Sessions

Each MCP session has its own `<app>-cli` child. A session closes after `SESSION_IDLE_MINUTES` (default 30, the
manifests' `idleMinutes`); a failed `initialize` leaves no child behind. Beyond `MAX_SESSIONS` (default 4) the least
recently used session is closed with its unsaved document; that is logged, and its client gets HTTP 404 with a
message telling it to initialize again and reopen its last saved file.

## The window

With a `gui` key in `craft.json` people can open the desktop application of the plugin from WorkMux (`ui` in the
manifest) and work on the document the agent has open. Without an open window nothing changes: no X server, no desktop
app, the same headless child per session.

An application that also has a web version can run in the person's browser instead of being streamed: `gui.web` adds that
version next to the streamed one ("Cloud") and makes it the default, see [In the browser](#in-the-browser).

### How it works

| File in `gui/` | What it does |
| --- | --- |
| `contract.mjs` | the contract with WorkMux: paths, headers, roles, states and the shape of the answers |
| `manager.mjs` | opens and closes the window, swaps the engine under a session, crash, several sessions |
| `documents.mjs` | copies the document from one engine to the other under its own path |
| `files.mjs` | the list of files in `/work` for WorkMux and which of them a person changed |
| `desktop.mjs` | the processes: Xvnc, openbox, PulseAudio, the application, a proxy that blocks its update check |
| `web.mjs`, `rfb.mjs`, `web/` | HTTP and WebSockets on `ui.port`, the input filter for viewers, the page (`window.js`, and `cloud.js` with noVNC; `first-frame.js` decides when its picture is there) |
| `browser.mjs`, `control.mjs`, `web/browser.js`, `web/frame.js` | only with `gui.web`: the project between the page and the machine, the control port for the CLI, the page around the application and the script inside its frame |
| `install.sh`, `conf/` | Debian packages and configuration for the image |

- **Open.** The manager waits until no call and no job runs, copies the document, starts the application with it, starts
  `<app>-cli mcp` in bridge mode against it, checks that it shows the document and puts that CLI under the session. The
  `Mcp-Session-Id` stays. When a step fails, the session keeps its headless engine and the page shows the reason.
- **Close.** The same way back. An unsaved document keeps its path: the engine reads the state from that path while the
  original file waits next to it, then the original returns by rename, unchanged. A journal (`swap.json`) puts it back
  when the plugin is killed in between. Then `markDirty` tells the engine that the document is not saved. The undo history
  does not move.
- **With `gui.autosave`** (AniCraft) both ways use the application's own autosave and recovery instead: the copy is an
  autosave in a hidden folder `/work/.workmux-window-*`, because the engines write nowhere else, and is removed at once; an
  unsaved document is opened with `recover`, which keeps its path and does not touch the file. The application starts empty
  and gets the document through the bridge. Afterwards `context` restores the place in the document. Unsaved documents of
  other tabs, which the application left for its recovery, become `/work/<name>-window-<time>.<extension>`.
- **Exports** (`gui.exports`) of the bot run in a headless engine of their own on a copy while the window is open: the
  application answers no call for longer than a minute or so.
- **Calls while the window is open.** The bot has the same tools. An open dialog refuses a call at once instead of
  letting it wait; commands that would discard a person's unsaved work are refused. When the person changed the document,
  the next result carries it once in `_meta` and WorkMux tells the agent. When the person opened another project, it names
  the project and the path of the one before and of the one that is open now, in both versions of the window and also after
  it was closed, switched or crashed (after a crash as far as the copy got). Saving under another name is no other project;
  edited right after that it looks like one, so the sentence allows for both. Everything else the agent has to know (a
  crash, a changed path) is a note in the text of the result.
- **Crash.** A copy is taken 2 s after the last input or call and every 10 s during constant work. When the application
  ends, the session continues headless from it, the log and the next result say how old it was. WorkMux gets the state
  `error` and its Open button starts the application again.
- **Several sessions.** The window shows the session that worked last. It stays where it is while a person was active in
  the last 5 minutes or has unsaved work there. A window without a session is taken over by the first new one; unsaved
  work that no session can take is saved as `/work/<name>-window-<time>.<extension>`.
- **Connecting to the picture.** The page counts as connected with the first picture of the application: every pixel
  arrived, the application has drawn it, and it has the size the page asked for or keeps another one for a second. Until
  then the page says "Connecting…" and drops mouse, keys and clipboard, it does not keep them for later. A connection that
  fails, or has no picture within 20 s, is tried again after 1, 2, 4 and 8 s, then the page offers "Start again".
- **Several people.** The desktop has one size, that of the page of whoever works in it. With several of them the one whose
  page opened or changed its size last decides, the others see it scaled. Xvnc closes a connection in its handshake when
  the size changes, so `rfb.mjs` sends the encodings for it together with `ClientInit`; its blacklist is off, because
  everybody comes through one socket.
- **Input.** Everybody whose role is not `control` only watches: `rfb.mjs` drops keys, mouse, clipboard and resizing
  on the server. Every request and WebSocket needs the token.
- **Files a person changed.** A file counts as the person's when it was written in the open window after their first
  input, outside every tool call, not by a background export of the agent (`jobStarted`) and not by another user (an
  upload), or when the agent saved their unsaved work. A file the person saves during a running tool call is therefore not
  recognized. The times are kept in `/work/.workmux-window.json`, created with the first such file.
- **Uploaded files** belong to root (0644), the plugin runs as `node`. An application that saves into a new file and
  renames it over the old one, like FilmCraft, can save over them. Into a folder created by an upload nobody but root can
  write; the page says so and the project has to be saved elsewhere in `/work`.
- WorkMux closes a window nobody watches after 3 minutes. If no close arrives, it closes after `SESSION_IDLE_MINUTES`.

### The contract with WorkMux

All names are in `contract.mjs`. WorkMux starts the container with a secret in `WORKMUX_UI_TOKEN` and sends it in the
header `x-workmux-ui-token` with every request to both ports; without it, or without the variable, the answer is 401. The
plugin removes the variable from its environment at start, so no process it starts gets it, and never logs it.

| Call on `mcp.port` | |
| --- | --- |
| `GET /workmux/ui` | the state; asked every few seconds, answered without the engine |
| `POST /workmux/ui/open` | opens the window, or starts it again after an error; answers at once with `opening` |
| `POST /workmux/ui/close` | closes it; answers at once, a running export finishes first |

All three answer 200 with

```json
{
  "state": "closed | opening | open | error",
  "error": "only with the state error",
  "humanChangedAt": "the newest one of files",
  "files": [{ "path": "a.fcproj", "size": 1, "modifiedAt": "ISO", "humanChangedAt": "only on files a person changed" }],
  "webSocketPaths": ["/vnc", "/audio", "/status"]
}
```

With `gui.web` the list also has `/page`.

`files` has at most 200 entries and 200 kB: those a person changed first, then the newest. Hidden files and symlinks are
left out. WorkMux shows the page only in the state `open`.

On `ui.port` the header `x-workmux-ui-role` says what the person may do: `control` works, `view` and anything else only
watches. The page runs in a frame; after an upload WorkMux posts `{ "type": "workmux:file-uploaded", "path": … }` to it
from the same origin, and the page shows where the file is.

A change by a person comes once with the next tool result:
`"_meta": { "workmux/human-changed": { "summary": "…" } }`. After another project was opened the summary starts with
`The project open in the FilmCraft window was "cut" ("/work/cut.fcproj"), now it is "Demo" (not saved to a file).`

To try it without WorkMux:

```bash
docker run --rm -p 8080:8080 -p 8081:8081 -e WORKMUX_UI_TOKEN=test workmux-plugin-filmcraft
curl -X POST -H 'x-workmux-ui-token: test' http://localhost:8080/workmux/ui/open
curl -H 'x-workmux-ui-token: test' http://localhost:8080/workmux/ui
```

The page at port 8081 then needs a proxy that adds `x-workmux-ui-token: test` and `x-workmux-ui-role: control` to every
request and WebSocket.

### In the browser

The application runs in a frame of the page (`/app/`, static files of the release). The project, its files, exports and
the agent's session stay on the machine. Neither Xvnc nor the desktop application runs.

- **Two engines.** The session's headless engine stays warm (`machine`); the page of the person who controls the window
  (`driver`) edits. Between them is the *committed* state: the last project the server has, with a version number. What
  the project file does not hold (open sequence, playhead, selection) travels next to it as the `context`.
- **Where a call runs.** The CLI of the session runs in bridge mode against `control.mjs` as in the Cloud version. A
  command in `direct` asks the machine about its jobs; one in `outputs` only writes files there; one in `machine`, and
  every call that names a file (`namesFile` of `server.mjs`), may change the project there and the page loads the result;
  everything else runs in the page. A batch with one step for the machine runs there whole.
- **Every call happens once.** A call is done when the page's state after it is committed. A page that closes, is hidden,
  stops drawing for 6 s or does not answer in 25 s loses its *lease*: nothing it did in the call is taken over, the
  machine opens the committed state and runs the call. The agent gets a normal result.
- **A page that returns** goes on when nothing changed, loads the current state when it did, and brings the person's
  changes made meanwhile. When both sides changed the project, the person's is kept as
  `/work/<name>-window-<time>.<extension>` and both are told.
- **Work of the person** is written into the project's file as it comes (copy and rename); without a file into one draft
  in `/work`, removed when the project gets a file. When the person opens another project, the draft of the one before stays. The agent's work is saved by its commands only. An export running on
  the machine does not hold it back; an export asked for meanwhile starts after it, with the project as it is then.
- **Media** are read piece by piece from `media/<id>?offset=…&length=…`. An id exists only for files in `/work` that the
  project names. Files from the person's device go to `/work` first.
- **Roles.** The server takes changes only from the driving page, and only a page with the role `control` can drive.
- **Switching** to the other version uses the same steps as opening and closing; an open dialog or a running export is
  waited for.

Messages on the WebSocket `/page`, JSON with a `type` (an upload's parts are binary: 4 bytes with the number of the upload,
then the data):

| From the server | |
| --- | --- |
| `welcome` | `api`, `commands`, `context`, `state`, `extension` from `gui` |
| `role` | `driver`, `taken` (another page drives), `readOnly` |
| `project` | `path`, `name`, `dirty`, `draft`, `problem` to show |
| `load` | `lease`, `doc`, `state`, `context`, `media`: open this state |
| `resume` | `lease`, `context`: the page has the current state, go on |
| `request` | `id`, `method`, `params`: a step of the agent |
| `snapshot` | `id`, `hold`: send the state; `hold` covers the application until `free` |
| `ack`, `adopt` | the change `seq` is committed; the project has the file `path` now |
| `lost`, `free`, `note`, `export`, `uploaded` | the lease ended; the machine is done; a text to show; progress of an export; progress of an upload |

| From the page | |
| --- | --- |
| `hello` | the application runs, or the page is back; with the last `lease` and what changed since |
| `alive` | every 2 s, only while the browser draws; `input`: the person did something |
| `away` | the page is hidden or ends |
| `loaded`, `answer`, `snapshot` | answers to `load` (with the `state` of the application), `request` and `snapshot` |
| `changed` | `lease`, `seq`, `state`, `context`, `doc`, `person`: the person changed the project |
| `reload` | the person changed something in a page that does not drive |
| `take`, `export`, `upload`, `open` | the buttons |

What the page needs from whoever embeds it: a proxy that passes `/page` and the other WebSockets, the query of `media/…`,
`Content-Encoding` and the `Content-Security-Policy` of the answers unchanged; and a frame with
`allow="fullscreen; clipboard-read; clipboard-write; autoplay"` and, when it has a `sandbox`, at least `allow-scripts allow-same-origin`.

### The `gui` key

[`filmcraft/craft.json`](../filmcraft/craft.json) is a complete example, [`anicraft/craft.json`](../anicraft/craft.json) one with `autosave`. `sync.mjs` checks the keys.

| Key | Meaning |
| --- | --- |
| `port` | `ui.port` of the manifest |
| `command`, `args` | the desktop program and its arguments; `{port}` is the control port on 127.0.0.1 |
| `emptyArgs`, `openArgs` | further arguments to start with an empty document, or with the saved file `{path}` |
| `recovery` | how to start with an unsaved document: files the application offers for recovery after a crash. `dir` (in the window's `HOME`; its parent is emptied first), the names `snapshot` and `session`, the `content` of the session file (`{path}`, `{name}`, `{time}`, `{bytes}`) and the arguments `args` |
| `autosave` | instead of `emptyArgs`, `openArgs` and `recovery`, not together with `web`: the application opens and copies documents through its autosave and recovery (`calls.saveCopy` and `recover` with a folder `{dir}` and the name `{session}`; the files are `{session}.<extension>` and `{session}.json`). `path`, `name` and `time` (whole seconds) are keys of the JSON file, `tabs` the folder in the window's `HOME` where the application keeps its own autosaves |
| `bridge` | `args` of `<app>-cli mcp` that connect it to the application (the switch and the form of the address differ: `--bridge 127.0.0.1:{port}`, `--connect …`, `--attach {port}`; `{work}` is `/work`) and `tokenEnv`, the variable both sides read the control token from |
| `extension` | of the document files |
| `calls` | tool calls (`name`, `arguments`) for `inspect`, `saveCopy` (`{path}`), `open` (`{path}`), `openAsNew` (`{path}`, `{name}`; a document without a path, also in place of an unsaved one), `markDirty` (makes the engine take the open document for unsaved without changing it, e.g. a step and its undo), `jobs` (a list), `ui` and `dismiss` (closes a dialog). `jobs` is left out when nothing runs in the background, `ui` and `dismiss` when the application cannot tell its dialogs; file dialogs are always seen. With `autosave` instead: `inspect`, `saveCopy`, `new` (an empty document in place of any other, with the settings the headless engine has), `open` and `recover` |
| `state` | where the answer of `inspect` has `path`, `name`, `revision` and `dirty`; further keys may be added for `sameDocument`. With `autosave` `folder` and `name` (without the extension) take the place of `path`, which is read from an autosave. `revision` only has to differ between states, also of two tabs; it may go back with an undo |
| `context` | optional, only with `autosave`: `keys` (name → key in the answer of `inspect`), `restore` (tool calls with `{name}`; one that fails is left out) and `inside`, the key of a list that is not empty while a part of the document is open for editing (it is closed by the move, and the bot is told) |
| `sameDocument` | keys of `state` that must be equal after the move |
| `untouchedRevision` | highest `revision` of a document nobody has changed, in an engine that has just started |
| `jobFinished` | key of a job that is true when it is done; this and the next only with `calls.jobs` |
| `jobStarted` | key of the job in the answer of a call that goes on in the background; the `path` next to it is the file it writes |
| `dialogs`, `dialogResult` | only with `calls.ui`: keys in the answer of `ui` that are set while a dialog is open, and the key in the answer of a command that opened one |
| `discardCommands` | command ids that replace the document without asking |
| `exports` | optional; command ids that only write files and may take long |
| `settings` | optional; JSON files in the window's `HOME` and the values set in them before each start (no welcome dialog, no auto-save into `/work`) |
| `blockedHosts` | optional; hosts the application cannot reach, i.e. where it looks for updates; everything else passes |
| `web` | optional; the version in the browser, see below |

Keys of `gui.web`; commands are lists of `{id, params}` run through the application's object in the page:

| Key | Meaning |
| --- | --- |
| `sha256` | of `<app>-web-<version>.zip` in the release of `version` |
| `api` | name of the application's object in the page (`window.<api>`), and the prefix of its messages `<api>:ready` and `<api>:save` |
| `commands` | `inspect`, `saveCopy` (`{path}`), `saveAs` (`{path}`), `openAsNew` (`{path}`, `{name}`), `markDirty` |
| `context` | optional; what the project file does not hold: `inspect` (commands), `keys` (name → key in the answer) and `restore` (commands with `{name}`; one without a value is left out) |
| `run` | the tool call `{name, arguments}` that runs the command `{id}` with `{params}` in the headless engine |
| `export` | the "Export" button: `steps` (one command with `{path}`), `extension`, and the keys `progress` and `error` of the job |
| `direct`, `outputs`, `machine` | where tools and command ids run (above); `*` at the end stands for any rest. Put into `machine` whatever the web version cannot do or answers differently: files, preferences, models, system fonts |
| `discardCommands` | further ids that would discard a person's unsaved work in this version |

### Turning it on for another plugin

1. In a container with the desktop program and the packages of `gui/install.sh`, start it with its control port and find
   the values above: the bridge switch of `<app>-cli mcp`, how it starts with a file, which recovery files it writes,
   what `inspect` and the UI state answer with and without a dialog, which host it asks for updates.
2. Write `gui` into `craft.json`, run `node craft-common/sync.mjs`. It adds the marked blocks to `server.mjs` and
   `Dockerfile` and writes `gui/`.
3. Manifest: `"ui": { "port": <gui.port>, "path": "/" }`, a minor `pluginVersion`, `changelog`, and what the bot has to
   know in `instructions` (take FilmCraft's). Set `resources` by measurement.
4. Try it with `WORKMUX_UI_TOKEN` set, a person and a bot: switch in both directions with a saved, an unsaved and an unnamed
   document (after closing, `inspect` must still say that it is not saved), a running export, `kill -9` of the application,
   all file dialogs, saving over a file owned by root, typing with diacritics, clipboard, sound. `GET /workmux/ui` must show
   the right state and `humanChangedAt` only on files the person saved.

The version in the browser (`gui.web`), for an application with a `<app>-web-<version>.zip` in its releases:

1. The page must have `window.<api>` with `execute(id, params)`, `request(method, params)`, `importFiles(files)`,
   `openProject(file)` and `readFile(path)`, post `<api>:ready` and `<api>:save` to the page around when started with
   `?host=parent`, and report a failed start in `window.<api>Load`. Another interface needs a change of `web/browser.js`.
2. Go through the whole list of commands of the web version and sort out the ones for `machine`; check that the headless engine
   opens what the page saves and the other way round, also a project that is unsaved and has no file.
3. Write `gui.web`, run `sync.mjs`, raise `pluginVersion`, tell the bot about both versions in `instructions`.
4. Try in a real browser: a person's change and undo, closing the page and cutting the network during a `command_batch`,
   files, export with and without the page, switching in both directions, the role `view`, a browser without WebGL.

An application whose CLI cannot connect to the desktop program, or that keeps its control token in a file, does not fit
`gui` yet.

A plugin with its own `server.mjs` (SolidCraft, BlenderCraft) puts the value of `gui` into `<plugin>/gui.json`; `sync.mjs`
then writes only `gui/`. By hand:

- `Dockerfile`: install the desktop program, run `gui/install.sh` as root, copy `gui/` and `gui.json`, `npm ci --prefix gui
  --omit=dev`, `EXPOSE` the port (see the `gui:begin` blocks in `Dockerfile.in`); with `web` also the files of the web version in
  `/usr/share/craft-web`, wasm and scripts compressed with gzip (the `web:begin` block);
- `server.mjs`: `createWindow({ gui, name, cli, workDir, idleMs, env, host: { startBackend, resolveInWork, namesFile, log } })`, before the
  server starts any process (it takes the token out of `env`), then `adopt(session)` right after a session got its `backend` (`{ client, transport }`), `handleHttp(req, res, pathname)`
  before the MCP route (it answers the three calls of the contract), `touch()` before sessions are closed as idle or evicted, and `shutdown()` on SIGTERM (see the
  `gui:begin` blocks in `craft-common/server.mjs`). Pass `_meta` of a tool result on to the client, and write files that
  belong to a result (inline images) in the same turn as it arrives, or they count as a person's.

## New Craft plugin

1. Pick the release: the newest non-prerelease on `https://github.com/storytold/<app>/releases`. Download its `.deb`
   once, extract `./usr/bin/<app>-cli` (`dpkg-deb --fsys-tarfile <deb> | tar -x ./usr/bin/<app>-cli`), check
   `ldd` (libraries beyond libc go to `aptPackages`; never X11/Wayland — the headless engine renders on the CPU),
   and run `<app>-cli mcp --automation-read-root /tmp/w --automation-write-root /tmp/w` to see its tools (when it
   answers "unknown mcp option", the engine has no roots: run `<app>-cli mcp` and set `"engineRoots": false`;
   when the engine hides tools behind flags, list them in `mcpArgs`).
2. `mkdir <app>` and write `<app>/craft.json` (the checksums from `SHA256SUMS.txt`).
3. `node craft-common/sync.mjs` — writes `server.mjs`, `meminfo.c`, `package.json`, `package-lock.json` and
   `Dockerfile` into `<app>/`.
4. Write `<app>/workmux-plugin.json` (slug `<app>`, description, step-by-step `instructions`: upload to `/work` →
   `doc_open` → `command_list {"filter": ...}` → `command_run` → `render_preview` → `doc_export` →
   `plugin_download_file`; `files.accepts/returns`, `resources`, `idleMinutes`) and `<app>/README.md`; take
   [`photocraft/`](../photocraft/) as the model.
5. Add the folder to the tree and a row to the table in the root [README.md](../README.md).
6. `node .claude/scripts/plugin-gate.mjs validate <app>` and `node .claude/scripts/plugin-gate.mjs docker <app>`.

## Changing the shared code

Edit the files in `craft-common/`, run `node craft-common/sync.mjs` and commit `craft-common/` together with the
regenerated files of every Craft plugin. Never edit a generated file in a plugin folder: the gate refuses it. A
version bump of one plugin is a change of its `craft.json` followed by the same sync.

Lines between `gui:begin` and `gui:end` in `server.mjs` and `Dockerfile.in` belong to the window and are left out of
plugins without `gui`; a change inside them, or in `gui/`, changes only the files of plugins with a window. The same goes for
`web:begin` and `web:end` in `Dockerfile.in` and `gui.web`.

The bridge tests run `server.mjs` against a fake CLI (`test/fake-cli.mjs`) and a fake `lame` (`test/fake-lame.mjs`), the
window tests against a fake desktop (`test/fake-desktop.mjs`; `test/tabs.test.mjs` with an engine for `autosave`), those of the version in the browser against a fake page
(`test/fake-page.mjs`). `test/desktop.test.mjs` needs real programs and skips what is missing: Xvnc, openbox, zenity, xev,
xdotool, xprop and xwininfo for the file dialog and the connections, Chromium (`CHROME`) for `web/cloud.js`. `test/` is not copied into the
plugins:

```bash
npm ci --prefix craft-common
npm ci --prefix craft-common/gui
node --test craft-common/test/bridge.test.mjs craft-common/test/window.test.mjs craft-common/test/tabs.test.mjs craft-common/test/browser.test.mjs craft-common/test/desktop.test.mjs
```
