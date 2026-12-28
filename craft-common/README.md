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
version next to the streamed one ("Cloud") and makes it the default, see [In the browser](#in-the-browser). An application
that no CLI can reach, but whose own AI agent works in its window, is driven [through that agent](#through-the-applications-agent).

### How it works

| File in `gui/` | What it does |
| --- | --- |
| `contract.mjs` | the contract with WorkMux: paths, headers, roles, states and the shape of the answers |
| `manager.mjs` | opens and closes the window, swaps the engine under a session, crash, several sessions |
| `documents.mjs` | copies the document from one engine to the other under its own path |
| `commands.mjs` | which commands a call names, also typed at a command line (`gui.typed`) |
| `files.mjs` | the list of files in `/work` for WorkMux and which of them a person changed |
| `desktop.mjs` | the processes: Xvnc, openbox, PulseAudio, the application, a proxy that blocks its update check |
| `web.mjs`, `rfb.mjs`, `web/` | HTTP and WebSockets on `ui.port`, the input filter for viewers, the page (`window.js`, and `cloud.js` with noVNC; `first-frame.js` decides when its picture is there; `zoom.js` is the zoom of both versions on a narrow page) |
| `browser.mjs`, `control.mjs`, `web/browser.js`, `web/frame.js` | only with `gui.web`: the project between the page and the machine, the control port for the CLI, the page around the application and the script inside its frame |
| `agent.mjs`, `investigation.mjs` | only with `gui.agent`: the endpoint the application's agent asks for work, and the investigation of Craft Anything between the window and the engine next to it |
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
  other tabs, which the application left for its recovery, become `/work/<name>-window-<time>.<extension>`. That happens when
  the window ends and again before it opens, because a killed plugin leaves them behind. They are first moved to
  `<CRAFT_GUI_DIR>/unsaved`, where the application does not find them to offer; each goes from there once its copy in `/work`
  is complete. One that cannot be copied, e.g. to a full disk, stays there and every later open or close tries again. `<time>` is
  that of the autosave, so a repeated attempt makes no second file. The page and the next result of any session tell what was
  saved and what was not.
- **Without `gui.recovery` and `gui.autosave`** (CADCraft, DeckCraft, DesignCraft) the application starts empty as well and gets the document
  through the calls that open it headless: `close` the tab in front, then `open` or `openAsNew`. An application with tabs
  moves the one in front; unsaved documents of the others become `/work/<name>-window-<time>.<extension>`, after a crash
  from the application's own autosaves (`crashCopies`). Without `calls.switch` the tabs are closed one by one to get to the
  next. An unsaved document that goes to the engine as bytes (`{data}` in `openAsNew`) and is larger than 11 MB (`maxBytes`) does not fit
  into a message: it is saved as such a file first, and the bot is told.
- **File dialogs that block** (`gui.blockingDialogs`). DeckCraft answers nothing while its file dialog is open, so one that
  opens during a call of the bot is closed at once, and one a person left open before the window closes or moves.
- **A command line** (`gui.typed`). A typed command can wait for input, and the next text is that input whoever sends
  it. Text of the bot is therefore refused while a person is in the middle of a command. A move ends a waiting command; the bot
  is told.
- **Scripts** (`gui.scripts`). A tool or a command can take a text with commands of its own. What such a script names counts like
  a command of the call: one that would discard a person's work is refused. The application in the window is not confined to `/work`
  as the headless engine is, so a script with a path outside `/work` is refused as well.
- **Work of the application itself** (`gui.busy`). DesignCraft adds the digests of linked files to a document some time after it was
  opened or a picture placed. An inspect waits for that, at most 15 s, so that it does not pass for work of a person.
- **Exports** (`gui.exports`) of the bot run in a headless engine of their own on a copy while the window is open: the
  application answers no call for longer than a minute or so. One with `"wait": false` only starts and stays in the window.
  With `gui.results` the window is told which items of its list the export finished, or the next one would repeat them; not when
  another project is open there by then, nor about an item a person changed.
- **A project without a file** moves as one where the engine can open it so (`calls.openAsNew`). EffectCraft cannot: its
  project gets the file `/work/<name>-window-<time>.<extension>` when it moves, and the bot is told. An empty one
  (`gui.emptyState`) needs none.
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
- **A narrow page.** Below 1000 px both versions keep the width of the application (in the Cloud version with `gui.minSize`)
  and scale it down. The button "Zoom" enlarges it twice; while it is on, one finger moves the picture, two zoom up to four
  times and nothing goes to the application. Turned off, the picture stays where it is and taps work in it. The Cloud version
  enlarges the element of noVNC, not with a CSS transformation: noVNC would send clicks to another place.
- **Several people.** The desktop has one size, that of the page of whoever works in it. With several of them the server
  (`web.mjs`) decides: a page narrower than `gui.minSize` does not change the desktop while a wider one is connected, so a
  phone leaves the desktop of a person at a computer alone; among equal ones the page that opened or changed its size last
  decides. The others see it scaled. A page asks once, when it connects, when its size changes and when it is left alone.
  Xvnc closes a connection in its handshake when
  the size changes, so `rfb.mjs` sends the encodings for it together with `ClientInit`; its blacklist is off, because
  everybody comes through one socket.
- **Input.** Everybody whose role is not `control` only watches: `rfb.mjs` drops keys, mouse, clipboard and resizing
  on the server. Every request and WebSocket needs the token. A drag quicker than the application draws without a GPU is
  held back there a little (at most 120 ms before its first move and 120 ms before its end), or the application would miss it.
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
  everything else runs in the page. A batch (a list of objects in `steps` or `commands`) with one step for the machine runs
  there whole.
- **Every call happens once.** A call is done when the page's state after it is committed. A page that closes, is hidden,
  stops drawing for 6 s or does not answer in 25 s loses its *lease*: nothing it did in the call is taken over, the
  machine opens the committed state and runs the call. The agent gets a normal result.
- **Half done.** When a call leaves a command waiting for input, or a part of the project open for editing (`context.inside`), the
  page is not trusted with it: its state is dropped as in a lost lease, and the machine runs the call and those after it
  until the command ends. The page loads the result of each.
- **An application that knows nothing of a page around it** (`gui.web.standalone`). `web/frame.js` brings what EffectCraft's page
  lacks: it says when the application runs, passes on what it would download, takes away its IndexedDB, gives media names
  of their own (the page keeps all files in one folder) and connects them with the opened project, where they would be missing.
  A person's "Save As" becomes a file in `/work`; a project without a file stays one until then.
- **What an output leaves in the project** (`gui.results`), such as the state of an item of a render queue, is put into the
  committed project after it, next to what the person changed meanwhile, but not into another project the person opened, nor into
  an item they changed. A command that stops an output belongs into `direct`, or it would wait for its end. One the agent does not wait for keeps the machine's engine
  until it ends, because opening the project of the page there would break it off.
- **Projects as bytes** (`commands.read`). FilmCraft's page opens a file and saves a copy of it in the page's own file system.
  An application whose page has no such files takes and gives the project as base64, one tab among others. The person's tabs beside the
  one in front stay in the page; another tab in front counts as another project. A file of another format than
  `extension` (`files`) has a name with the extension added in the page and is written by the application's CLI on the machine
  (`convert`); the first save keeps the original as `backup`, and
  later ones leave it as long as nobody else writes the file. An application whose `saveAs` takes no path names a project
  after the file it came in: the page keeps track of which path a name stands for, and calls a second project of the same
  name `<name> (2)`.
- **Revisions from the content** (`gui.contentRevision`). For an engine that does not count its changes the digest of the
  project stands for the revision. The project is read for it with every call, on both sides, so a large one makes every call
  slower. Keys that only say what was in view (`gui.viewKeys`) do not count.
- **A page that returns** goes on when nothing changed, loads the current state when it did, and brings the person's
  changes made meanwhile. When both sides changed the project, the person's is kept as
  `/work/<name>-window-<time>.<extension>` and both are told.
- **Work of the person** is written into the project's file as it comes (copy and rename); without a file into one draft
  in `/work`, removed when the project gets another file; a draft that is opened or saved over is a file like any other. When the person opens another project, the draft of the one before stays. The agent's work is saved by its commands only. An export running on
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
| `welcome` | `api`, `commands`, `context`, `state`, `extension`, `noDocument` from `gui`, `projects` (extensions that open as a project), `openAccept`, `standalone`, `emptyState`, `contentRevision`, `viewKeys`, `jobs` (does an export have progress?) |
| `role` | `driver`, `taken` (another page drives), `readOnly` |
| `project` | `path`, `name`, `dirty`, `draft`, `problem` to show |
| `load` | `lease`, `doc` (text, or base64), `state`, `context`, `media`, `fit` (nobody has seen it: show all of it): open this state |
| `resume` | `lease`, `context`: the page has the current state, go on |
| `request` | `id`, `method`, `params`: a step of the agent |
| `snapshot` | `id`, `hold`: send the state; `hold` covers the application until `free` |
| `ack`, `adopt` | the change `seq` is committed; the project has the file `path` now |
| `lost`, `free`, `note`, `export`, `uploaded` | the lease ended; the machine is done; a text to show; progress of an export; progress of an upload |

| From the page | |
| --- | --- |
| `hello` | the application runs, or the page is back; with the last `lease` and what changed since, and `opened`, the state right after the load, in case `loaded` was lost |
| `alive` | every 2 s, only while the browser draws; `input`: the person did something |
| `away` | the page is hidden or ends |
| `loaded`, `answer`, `snapshot` | answers to `load` (with the `state` of the application), `request` and `snapshot` |
| `changed` | `lease`, `seq`, `state`, `context`, `doc`, `person`: the person changed the project |
| `reload` | the person changed something in a page that does not drive |
| `take`, `export`, `upload`, `open` | the buttons |

What the page needs from whoever embeds it: a proxy that passes `/page` and the other WebSockets, the query of `media/…`,
`Content-Encoding` and the `Content-Security-Policy` of the answers unchanged; and a frame with
`allow="fullscreen; clipboard-read; clipboard-write; autoplay"` and, when it has a `sandbox`, at least `allow-scripts allow-same-origin`.

### Through the application's agent

Craft Anything has no control port and its CLI cannot connect to the desktop program, but the program has an AI agent that
calls the tools of the window's own session and asks an OpenAI-compatible service what to do. With `gui.agent` that service is
`agent.mjs`, on loopback under a random path that is in the application's configuration only (mode 0600) and never logged.

- **Calls.** The agent's question stays unanswered (empty pieces of a stream) until the bot has a call; the answer is that
  call, or all that wait. The results come back with the next question and are matched by their ids. A question without the
  result of a call that went out ends that call with "it is not known whether"; no call goes out twice. Tools in a group
  that the agent has not turned on are preceded by `enable_toolset`.
- **Starting the agent.** `desktop.mjs` types one sentence into its box with `xdotool`, the only thing done through the
  user interface; the steps in `front` show that box first when a person can be elsewhere. It waits until the person
  has been quiet for a second. The application's log tells when a turn is over.
- **What a person decides** stays theirs: Stop ends the turn and the bot is told, a message to the agent goes to the bot, and a question
  whether something may run is never answered by the plugin. Tools in `hideTools` are refused.
- **The engine next to it.** The session's headless engine (`machine`) stays and gets every call as well, except `outputs`,
  which only write files: at the same time when the call changes nothing (`idempotentHint`), otherwise after the window
  did it, in the same order. Its answer goes to the bot, because the agent shortens long ones. When the two differ,
  the state of the window is taken over and counts. After a crash of the window the session goes on in the machine; a machine
  that ended is replaced by a new one with the state of the window.
- **Changes of a person.** `investigation.mjs` reads both sides through tools and writes the difference; nothing is saved as a whole.
  The questions show up in the panel, so they come only after input of a person.
- **The assumptions about the version** are all in `gui.agent` of `craft.json`: the configuration files, the place of the box, the
  steps to it and the line in the log. Check them with every update of the application.

### The `gui` key

[`filmcraft/craft.json`](../filmcraft/craft.json) is a complete example, [`anicraft/craft.json`](../anicraft/craft.json) one with `autosave`,
[`cadcraft/craft.json`](../cadcraft/craft.json) one with tabs, a command line and a token in a file,
[`deckcraft/craft.json`](../deckcraft/craft.json) one without a token, a count of changes and a way to switch tabs,
[`designcraft/craft.json`](../designcraft/craft.json) one of that kind without a version in the browser, whose engine starts with an empty document and takes scripts,
[`effectcraft/craft.json`](../effectcraft/craft.json) one without names, tabs and a way to open a project without its file, whose page knows nothing of the window. `sync.mjs` checks the keys.

| Key | Meaning |
| --- | --- |
| `port` | `ui.port` of the manifest |
| `command`, `args` | the desktop program and its arguments; `{port}` is the control port on 127.0.0.1 |
| `emptyArgs`, `openArgs` | only with `recovery`: further arguments to start with an empty document, or with the saved file `{path}` |
| `recovery` | optional, not with `autosave`; without either `calls` needs `new`. How to start with an unsaved document: files the application offers for recovery after a crash. `dir` (in the window's `HOME`; its parent is emptied first), the names `snapshot` and `session`, the `content` of the session file (`{path}`, `{name}`, `{time}`, `{bytes}`) and the arguments `args` |
| `autosave` | instead of `emptyArgs`, `openArgs` and `recovery`, not together with `web`: the application opens and copies documents through its autosave and recovery (`calls.saveCopy` and `recover` with a folder `{dir}` and the name `{session}`; the files are `{session}.<extension>` and `{session}.json`). `path`, `name` and `time` (whole seconds) are keys of the JSON file, `tabs` the folder in the window's `HOME` where the application keeps its own autosaves; what it left there becomes files in `/work` |
| `crashCopies` | optional, not with `autosave`: the application's own autosaves, `dir` in the window's `HOME` and `name`, a regular expression for the file names with the document's name as its group; `title` is the key with the name in the JSON file next to the copy, for an application that numbers its copies. They can also be in folders below `dir`, one of each run |
| `bridge` | `args` of `<app>-cli mcp` that connect it to the application (the switch and the form of the address differ: `--bridge 127.0.0.1:{port}`, `--connect …`, `--attach {port}`; `{work}` is `/work`) and `tokenEnv`, the variable both sides read the control token from, or `tokenFile`, the name of the file (with `{port}`) in `XDG_RUNTIME_DIR` where the application leaves its own, or `token` `false` for an application whose control port on 127.0.0.1 asks for none |
| `extension` | of the document files |
| `maxBytes` | optional; the largest document that fits into a message to the engine as bytes (`{data}` in `openAsNew`), 11 MB by default |
| `calls` | tool calls (`name`, `arguments`) for `inspect`, `saveCopy` (`{path}`), `open` (`{path}`), `openAsNew` (optional, without it such a document gets a file when it moves; `{path}`, `{name}`; a document without a path, also in place of an unsaved one; or its bytes `{data}` as base64 and `{file}`, the name with the extension), `markDirty` (makes the engine take the open document for unsaved without changing it, e.g. a step and its undo), `jobs` (a list, or an answer with one under `jobList`), `ui` and `dismiss` (closes a dialog). `jobs` is left out when nothing runs in the background, `ui` and `dismiss` when the application cannot tell its dialogs; file dialogs are always seen. `inspect` can be a list of calls, its answer is then `{"results": […]}`; `dismiss` as well, also with requests `{method, params}` of the control protocol that no tool has. Optional: `inspectWindow` (a list) in place of `inspect` in the window, `read` (answers the document in `data` as base64) in place of `saveCopy`, `prepare` (after each start of the application) and `fit` (shows all of a document nobody has seen). Without `recovery` `new` (an empty document), with tabs also `close`, and `switch` (`{index}`) when it fails for a tab that does not exist. With `autosave` instead: `inspect`, `saveCopy`, `new` (an empty document in place of any other, with the settings the headless engine has), `open` and `recover` |
| `state` | where the answer of `inspect` has `path`, `name`, `revision` and `dirty`; without `name` it is that of the file; further keys may be added for `sameDocument`. With `autosave` `folder` and `name` (without the extension) take the place of `path`, which is read from an autosave. `revision` only has to differ between states, also of two tabs; it may go back with an undo; in a text the first number counts; it is left out with `contentRevision`. `running` is the command that waits for input. The step `*` in a key is the item of a list with `active` |
| `windowState` | only with `calls.inspectWindow`: the keys of `state` that are elsewhere in its answer, and `tab`, which tells the front document from others |
| `context` | optional, not with `recovery`: `keys` (name → key in the answer of `inspect`), `restore` (tool calls with `{name}`; one that fails, or whose value is not there, is left out) and optionally `inside`, a key that is not empty while a part of the document is open for editing (it is closed by the move, and the bot is told) |
| `sameDocument` | keys of `state` that must be equal after the move |
| `untouchedRevision` | highest `revision` of a document nobody has changed, in an engine that has just started |
| `untouchedName` | optional; the name of the empty document it starts with. With `contentRevision` it is what tells that document, clean and without a path, from others, so the engine must give the name only once |
| `emptyState` | optional; keys of `state` → their value in an empty document. A clean one without a path that has them is one nobody has changed, whatever its name |
| `busy` | optional; a key in the answer of `inspect` that is true while the application still changes the document by itself |
| `contentRevision` | optional, `true` for an engine that does not count its changes: the digest of a copy is the revision. Copies of the same document must have the same bytes, in the page as well |
| `viewKeys` | optional, only with `contentRevision` and a document in JSON: its top-level keys that say what is in view and do not count as content |
| `copyInWork` | optional, `true` for an engine that writes nowhere but `/work`: copies are made in a hidden folder `/work/.workmux-window-*` that is removed at once |
| `noDocument` | optional, only with `calls.close`: a part of the error of `inspect` when every tab is closed |
| `trustDirty` | optional, `true` when the engine writes other bytes into a file than into a copy: its `dirty` decides, not the content |
| `jobList` | optional; the key of the running jobs in the answer of `jobs`, for an engine that lists them apart from the finished ones. `jobFinished` and `jobStarted` can then be left out |
| `jobFinished` | key of a job that is true when it is done; this and the next only with `calls.jobs` |
| `jobStarted` | key of the job in the answer of a call that goes on in the background; the `path` next to it is the file it writes |
| `dialogs`, `dialogResult` | only with `calls.ui`: keys in the answer of `ui` that are set while a dialog is open, and the key in the answer of a command that opened one (optional; without it `ui` is asked after each call, with `typed`, which excludes it, after each typed one) |
| `blockingDialogs` | optional, `true` when the application answers nothing while a file dialog is open |
| `typed` | optional; tools that take commands as text: `tools` (name → argument with the text), `list` (a tool call that answers `[{id, aliases}]`) and `code`, a regular expression for text that holds a program or a file name and must run on the machine |
| `scripts` | optional; tools and command ids that take a script → the argument with its text |
| `discardCommands` | command ids that replace the document without asking |
| `openCommands` | optional; tools and command ids that bring another document to the front, by default those of `calls.open` and `openAsNew` |
| `exports` | optional; tools and command ids that only write files and may take long |
| `results` | optional; where the document itself remembers what was written: `list` (a top-level key of a document in JSON, its items have an `id`) and `keys` of an item that an export sets; with `exports` also `settle`, the tool call that keeps the item `{id}` in the window from being written again |
| `settings` | optional; JSON files in the window's `HOME` and the values set in them before each start (no welcome dialog, no auto-save into `/work`) |
| `blockedHosts` | optional; hosts the application cannot reach, i.e. where it looks for updates; everything else passes |
| `minSize` | optional; `width` and `height` below which the application cannot be used: a smaller page gets a larger desktop in its proportions, scaled down, and does not change the desktop of a wider one. The page offers its zoom below 1000 px, so keep that `width` |
| `web` | optional; the version in the browser, see below |

With `agent` only `port`, `command`, `args`, `blockedHosts`, `minSize` and these:

| Key | Meaning |
| --- | --- |
| `agent.files` | files in the window's `HOME` → their text, written before each start; `{url}` is the address of the service. They choose it, skip the welcome and show the agent |
| `agent.chat` | `x` and `fromBottom`: pixels from the left and from the bottom of the desktop to the agent's box |
| `agent.front` | steps of `xdotool`, `["key", …]` or `["type", …]`, that show the box from anywhere in the application |
| `agent.log`, `agent.turnOver` | the application's log in `HOME` and a regular expression for the line that ends a turn |
| `agent.outputs` | tools that write files |

Keys of `gui.web`; commands are lists of `{id, params}` run through the application's object in the page:

| Key | Meaning |
| --- | --- |
| `sha256` | of `<app>-web-<version>.zip` in the release of `version` |
| `api` | name of the application's object in the page (`window.<api>`), and the prefix of its messages `<api>:ready` and `<api>:save` |
| `commands` | `inspect`, `saveCopy` (`{path}`), `saveAs` (`{path}`), `openAsNew` (`{path}`, `{name}`), `markDirty`, optionally `fit`; `openAsNew` can be missing with `standalone`. For projects as bytes, only with `calls.close`: `read` (base64 in `data`), `new` and `close` in place of `saveCopy`, `open` and `openAsNew` with `{data}` and `{name}` or `{file}` (the name with the extension), `saveAs` without `{path}` when the application names the project by itself. A step can also be a request `{method, params}`; the answer of several is `{"results": […]}` |
| `standalone` | optional, `true` for an application without `?host=parent`; not with `commands.read` (above). `window.<api>` then needs `execute`, `request`, `addFile(file, name)` and `readFile(path)`, and the commands EffectCraft has for media, see `adapt()` in `web/frame.js` |
| `settings` | optional; JSON files next to the application's `index.html` → their content, for one that reads its settings from there |
| `files` | optional, only with `commands.read`: extensions the application opens as a project → `backup` (the extension of the copy the first save keeps) and `convert` (arguments of `<app>-cli` with `{from}` and `{to}`, for a format the page cannot write) |
| `openAccept` | optional, only with `commands.read`: the `accept` attribute of the application's own dialog that opens a project. Only projects picked there or dropped go to `/work` and open; pictures and other files stay with the application, for one that keeps them inside its project |
| `context` | optional; what the project file does not hold: `inspect` (commands), `keys` (name → key in the answer) and `restore` (commands with `{name}`; one without a value is left out). With `gui.context` only `restore`, the rest is taken from there |
| `run` | the tool call `{name, arguments}` that runs the command `{id}` with `{params}` in the headless engine |
| `export` | the "Export" button: `steps` (one command with `{path}`), `extension`, and with `jobStarted` the keys `progress` and `error` of the job; without it the command answers when the file is written |
| `direct`, `outputs`, `machine` | where tools and command ids run (above); `*` at the end stands for any rest. Put into `machine` whatever the web version cannot do or answers differently: files, preferences, models, system fonts |
| `page` | optional; tools and command ids whose arguments look like files and are something else (`path` of a property): they run in the page |
| `undo` | optional; ids that undo or redo: they run where the last change was made |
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
   `openProject(file)` and `readFile(path)` (the last three not for projects as bytes), post `<api>:ready` and `<api>:save` to the page around when started with
   `?host=parent`, and report a failed start in `window.<api>Load`. Without the messages and `importFiles` and `openProject` see `standalone`; another interface needs a change of `web/browser.js`.
2. Go through the whole list of commands of the web version and sort out the ones for `machine`; check that the headless engine
   opens what the page saves and the other way round, also a project that is unsaved and has no file.
3. Write `gui.web`, run `sync.mjs`, raise `pluginVersion`, tell the bot about both versions in `instructions`.
4. Try in a real browser: a person's change and undo, closing the page and cutting the network during a `command_batch`,
   files, export with and without the page, switching in both directions, the role `view`, a browser without WebGL.

An application whose CLI cannot connect to the desktop program fits only when it has an AI agent of its own that takes an
OpenAI-compatible service (`gui.agent`). Its document needs a counterpart of `investigation.mjs`, which knows the tools of Craft
Anything.

A plugin with its own `server.mjs` (SolidCraft, BlenderCraft) puts the value of `gui` into `<plugin>/gui.json`; `sync.mjs`
then writes only `gui/`. By hand:

- `Dockerfile`: install the desktop program, run `gui/install.sh` as root, copy `gui/` and `gui.json`, `npm ci --prefix gui
  --omit=dev`, `EXPOSE` the port (see the `gui:begin` blocks in `Dockerfile.in`); with `web` also the files of the web version in
  `/usr/share/craft-web`, wasm and scripts compressed with gzip (the `web:begin` block);
- `server.mjs`: `createWindow({ gui, name, cli, workDir, idleMs, env, host: { startBackend, resolveInWork, namesFile, isHidden, log } })`, before the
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
window tests against a fake desktop (`test/fake-desktop.mjs`; `test/tabs.test.mjs` with an engine for `autosave`, `test/inline.test.mjs` with one for tabs, a command line and projects as bytes, `test/named.test.mjs` with one without a token, revisions and `switch`, `test/layout.test.mjs` with one that takes scripts and small documents, `test/standalone.test.mjs` with one like EffectCraft's, `test/agent.test.mjs` with one behind an AI agent), those of the version in the browser against a fake page
(`test/fake-page.mjs`). `test/no-space.mjs` makes copies into `/work` fail as on a full disk. `test/desktop.test.mjs` needs real programs and skips what is missing: Xvnc, openbox, zenity, xev,
xdotool, xprop and xwininfo for the file dialog and the connections, Chromium (`CHROME`) for `web/cloud.js`; `test/named.test.mjs` and `test/standalone.test.mjs` run `web/browser.js` in it with a small application in the frame. `test/` is not copied into the
plugins:

```bash
npm ci --prefix craft-common
npm ci --prefix craft-common/gui
node --test craft-common/test/bridge.test.mjs craft-common/test/window.test.mjs craft-common/test/tabs.test.mjs craft-common/test/browser.test.mjs craft-common/test/inline.test.mjs craft-common/test/named.test.mjs craft-common/test/layout.test.mjs craft-common/test/standalone.test.mjs craft-common/test/agent.test.mjs craft-common/test/desktop.test.mjs
```
