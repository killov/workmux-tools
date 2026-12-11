# BlenderCraft — WorkMux plugin

Headless [Blender](https://www.blender.org) (`blender -b`, pinned 4.5 LTS release) for game 3D models. A bot builds
and edits models with `bpy` scripts — modeling, UV unwrapping, materials, armatures and animation — checks the
polycount, renders PNG previews and exports GLB, FBX, OBJ, STL or USD. Cycles renders on an NVIDIA GPU when the
machine has one, otherwise on the CPU. Bots see the tools as `blendercraft__<tool>`.

## Tools

| Tool | What it does |
| --- | --- |
| `blender_info` | `{}` → `{version, render_device (GPU \| CPU), compute_type (OPTIX \| CUDA \| NONE), devices, gpus, workmux_gpu, note}`. |
| `run_script` | `{script, blend?, save?}`: runs the Python source in Blender over a new empty scene or over `blend`; `bpy`, `bmesh`, `mathutils`, `Vector` and `math` are imported, the working directory is `/work`. Returns `{ok, stdout, stderr, saved, render_device}`; a failing script returns `error` and `traceback` (of the script's lines) and saves nothing. |
| `render_preview` | `{blend, views?: [front, side, top, iso], resolution?: 512, engine?: workbench \| eevee \| cycles, out_dir?}` → `<out_dir>/<name>-<view>.png` (default next to the `.blend`) and the engine and device used. |
| `export` | `{blend, format: glb \| fbx \| obj \| stl \| usd, path, options?}` → `{path, format, bytes}`. Modifiers are applied. `options` are extra keyword arguments of the Blender exporter (e.g. FBX `{"add_leaf_bones": false}`, `{"use_selection": true}`); `filepath`, `directory` and `export_format` are set by the tool. |
| `import` | `{path, blend?}`: GLB, glTF, FBX, OBJ or STL into `blend` (opened when it exists, else created). Without `blend` it creates `<name>.blend` next to the file and refuses to overwrite one. |
| `scene_info` | `{blend}` → per object type, vertices and triangles (with modifiers), dimensions, materials, UV layers, modifiers, action; totals; bounds; materials with base color and images; armatures with bones; actions with frame range and fcurves; frame range, fps and units. |
| `decimate` | `{blend, objects?, ratio? \| target_triangles?, save?: true}`: a Decimate (collapse) modifier applied to the base mesh of each mesh object (the object's own modifiers stay); triangles before and after. `target_triangles` is a budget for the picked objects together and is approximate. |
| `smart_uv_unwrap` | `{blend, objects?, angle_limit?: 66, island_margin?: 0.02, save?: true}`: Smart UV Project of each mesh object into the whole 0-1 space of its active UV layer. |

`save` is `true` (into `blend`), a `.blend` path in `/work`, or `false`. Every call starts its own Blender process
from the `.blend` it gets, so the model lives only in the saved file: save after every step.

A new scene has no default cube, camera or light. `render_preview` frames the visible mesh objects with a temporary
orthographic camera, adds a sun and a world when the scene has none, and saves none of it into the `.blend`.

All paths must be inside `/work` (relative paths resolve against it); paths outside it, also through a symlink, are
refused. Tools return paths and numbers, never file contents. The `bpy` script itself is arbitrary Python: it runs
as the unprivileged `node` user in the plugin's own container and is not sandboxed further.

## GPU

The manifest asks for `resources.gpu: "optional"`. On a machine with an NVIDIA GPU WorkMux starts the container with
the GPU and `WORKMUX_GPU=1`; when that start fails it starts it again without the GPU and `WORKMUX_GPU=0`; on a
machine without a GPU it runs without one.

- With `WORKMUX_GPU=1` every call that can render (`blender_info`, `run_script`, `render_preview` with Cycles)
  enables the Cycles devices of the best compute type: OptiX, else CUDA. When Cycles finds none, it renders on the
  CPU and says so in `note`.
- When a Cycles render fails on OptiX, `render_preview` tries CUDA and then the CPU and reports it in `note`.
- With `WORKMUX_GPU=0` (or unset) Cycles renders on the CPU.
- Workbench and EEVEE draw through OpenGL on a virtual X display (Xvfb, Mesa llvmpipe), on the CPU even with a GPU.
  Workbench is fast; EEVEE is slow there (tens of seconds per view). When Workbench or EEVEE cannot render (or
  Blender crashes trying), `render_preview` renders with Cycles and says so in `note`.

The device choice is `device.py`, tested without a GPU by `test/test_device.py`. The NVIDIA path itself (Cycles on
CUDA/OptiX in the container) has not been verified on a GPU machine yet.

## Typical workflow for a game asset

1. `run_script {script, save: "/work/crate.blend"}` — model it (or `import` an uploaded GLB/FBX).
2. `scene_info {blend}` — triangles against the budget, size, materials, UV layers, rig; `decimate` when over budget.
3. `smart_uv_unwrap {blend}` when UVs are missing.
4. `render_preview {blend, views: ["iso", "front"]}` — download the PNGs and look at them.
5. `export {blend, format: "glb", path: "/work/crate.glb"}` (FBX for Unity/Unreal with a rig).
6. `plugin_download_file` the GLB → `artifact_media_write` for a media page with a 3D preview; download the `.blend`
   to continue later. Textures are painted in the [`texturecraft`](../texturecraft/) plugin from the GLB.

## Limits

- The image is amd64 only: Blender publishes official Linux builds for x64 only, and the Dockerfile refuses to build
  on arm64 rather than use an unpinned or unofficial build.
- One Blender runs at a time; calls wait for each other. A call longer than `BLENDER_CALL_TIMEOUT_SECONDS` (600)
  is stopped together with its Xvfb; a Blender killed by the memory limit (4 GB) is reported as such.
- No persistent Blender session, no add-ons beyond the bundled ones, no video rendering, no texture painting or
  baking (that is `texturecraft`).

## Development

```bash
npm ci
npm test   # lib.mjs (paths, export checks) with node --test, device.py with python3 -m unittest
```

The Blender tools are tested in the Docker image. `BLENDER_BIN` (default `blender`, `/usr/local/bin/blender-run` in
the image) is the Blender command; `BLENDER_CALL_TIMEOUT_SECONDS` limits one call.
