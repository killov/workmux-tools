# workmux-tools — conventions for agents

Public repository of WorkMux plugins: Docker images with an MCP server inside. WorkMux builds a folder
of this repository, starts one container per conversation thread and gives bots its tools as `<slug>__<tool>`.
The container contract is in [README.md](README.md#the-contract) — read it before touching a plugin.

## One folder = one plugin

- Each top-level folder is one plugin: `workmux-plugin.json` (manifest, `$schema`
  `https://app.workmux.com/schemas/workmux-plugin.v1.json`), `Dockerfile`, the MCP server (`server.mjs` on Node 22 +
  `@modelcontextprotocol/sdk`), `package.json` + `package-lock.json`, `README.md`. `workmux-tool.json` is a legacy
  name the server still reads; new and renamed plugins use `workmux-plugin.json`.
- The build context is the plugin's folder only; no code shared between folders at build time.
- Exception: [`craft-common/`](craft-common/) (not a plugin) is the shared base of the ArtCraft plugins (folders with
  a `craft.json`, e.g. `photocraft/`). Their `server.mjs`, `meminfo.c`, `package.json`, `package-lock.json` and
  `Dockerfile` are generated copies: never edit them by hand, change `craft.json` or `craft-common/` and run
  `node craft-common/sync.mjs`. The gate fails when a copy is out of sync.
- The desktop window of a plugin (`ui` in the manifest) comes from [`craft-common/gui/`](craft-common/gui/): the `gui` key
  of `craft.json` turns it on, a plugin with its own `server.mjs` uses a `gui.json` instead and gets only the generated
  `gui/`. Code for the window in `craft-common/server.mjs` and `Dockerfile.in` stays between `gui:begin` and `gui:end`,
  so plugins without a window get none of it. Names of the window contract live only in `gui/contract.mjs`.
- `slug` = folder name. Tool names are short `snake_case`; `<slug>__<tool>` has at most 64 characters.
- Patterns to reuse: [`solidcraft/`](solidcraft/) (wraps a stdio MCP server, confines paths to `/work`, turns inline
  images into files), [`gws/`](gws/) (wraps a CLI with a few generic tools, optional access fields, OAuth header).

## Builds are pinned

- Every downloaded binary or release archive is pinned to a version (`ARG X_VERSION=...`) and verified with
  `sha256sum -c` per architecture (`TARGETARCH` amd64/arm64), see `gws/Dockerfile`.
- npm dependencies install with `npm ci` from the committed lockfile; no `latest` tags.
- Multi-stage builds: toolchains stay out of the runtime stage; `apt-get install --no-install-recommends` and remove
  the apt lists.

## Runtime rules (short version of the contract)

- MCP over streamable HTTP on `0.0.0.0:<mcp.port><mcp.path>`; an unknown `Mcp-Session-Id` answers HTTP 404.
- `GET /healthz` answers 200 and the Dockerfile declares a `HEALTHCHECK`.
- `WORKDIR /work` owned by a non-root user; the last `USER` is not root.
- Files in and out are paths in `/work` — never contents or base64; paths outside `/work` are refused.
- Answers `initialize` / `tools/list` within a minute; exits within a few seconds on SIGTERM (`tini`).
- Credentials of a service are one `access` in the manifest (OAuth `identities` and named `fields`), never combined with
  `secrets` / `oauth`; see [README.md](README.md#write-your-own-plugin). Write `"required"` on every field (`false` when
  the plugin starts without it), `"secret": false` on plain values (address, model) and `"use": "workmux"` on a value only
  WorkMux needs (the signing secret of `events.verify`).
- Secrets are declared by name only. The repository is public: never commit a secret value, never log or return one.
- `instructions` in the manifest is the bot's step-by-step guide: upload the input to `/work`, call the tools,
  hand the result over with `plugin_download_file`.

## Versions

- `pluginVersion` in the manifest is semver, a new plugin starts at `1.0.0`; `version` stays `1` (manifest format).
- Every change of a plugin folder other than documentation (`*.md`, `docs/`) raises `pluginVersion` and rewrites
  `changelog`: patch = fix or pin bump, minor = new tool/argument/optional secret or field, or upstream release, major =
  removed or renamed tool or field, slug change, new required secret or field. See
  [README.md](README.md#versions-and-updates).
- A change of `craft-common/` bumps the manifest of every ArtCraft plugin (the manifests are not generated).
- `persist` (+ `migrate`) only for data that must outlive the instance and updates; the Dockerfile creates the
  directory outside `/work` and `chown`s it to the runtime user.

## README table

Adding or renaming a plugin updates the root [README.md](README.md): the folder tree under "Structure" and a row
`| [\`<slug>\`](<slug>/) | what it does |` in the table. The plugin's own `README.md` lists its tools.

## Checks

```bash
npm ci --prefix .claude/scripts                       # once
node .claude/scripts/plugin-gate.mjs changed          # changed plugins + pluginVersion bump vs. merge-base with master
node .claude/scripts/plugin-gate.mjs validate [dir]   # manifest vs. schema + the conventions above
node .claude/scripts/plugin-gate.mjs docker <dir>     # docker build → run → MCP smoke (needs docker)
node .claude/scripts/plugin-gate.mjs smoke <mcp-url>  # MCP smoke against a running container
node .claude/scripts/plugin-qa.mjs                    # sample task through the plugin's MCP (help)
```

## Git

Work on a task branch from `master`; commit messages are short, imperative, with the task id (`... - WOR-123`).
