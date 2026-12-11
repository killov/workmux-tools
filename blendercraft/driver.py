"""One blendercraft operation inside Blender.

server.mjs runs `blender -b --factory-startup --python driver.py -- request.json result.json` per tool call: the
request is {"op": ..., "args": {...}} with paths the server already confined to /work; the result (or {"error",
"traceback"}) is written as JSON, never file contents.
"""

import contextlib
import io
import json
import linecache
import math
import os
import sys
import traceback

import bmesh
import bpy
import mathutils
from mathutils import Euler, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from device import GPU_TYPES, choose, wants_gpu  # noqa: E402

MESHLIKE = {"MESH", "CURVE", "SURFACE", "META", "FONT"}
# Direction from the model to the camera.
VIEWS = {"front": (0, -1, 0), "side": (1, 0, 0), "top": (0, 0, 1), "iso": (1, -1, 0.8)}
CYCLES_SAMPLES = 32
EEVEE_SAMPLES = 16
LIST_LIMIT = 200


class OpError(Exception):
    """An expected failure, reported without a traceback."""


def rnd(values):
    return [round(v, 4) for v in values]


# ---------------------------------------------------------------------------------------------
# Scene, device


def load(blend):
    if blend:
        bpy.ops.wm.open_mainfile(filepath=blend, load_ui=False)
    else:
        # A new scene starts empty: no default cube, camera or light to delete first.
        bpy.ops.wm.read_factory_settings(use_empty=True)


def save(path):
    if not path:
        return None
    bpy.context.preferences.filepaths.save_version = 0  # no .blend1 backups in /work
    bpy.ops.wm.save_as_mainfile(filepath=path)
    return path


def gpu_devices():
    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.refresh_devices()
    return {t: [d.name for d in prefs.get_devices_for_type(t) if d.type == t] for t in GPU_TYPES}


def use_device(choice):
    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.compute_device_type = choice["compute_type"]
    for d in prefs.devices:
        d.use = d.type == choice["compute_type"]
    for scene in bpy.data.scenes:
        scene.cycles.device = choice["device"]


def setup_device(skip=()):
    want = wants_gpu(os.environ)
    available = gpu_devices() if want else {}
    choice = choose(want, available, skip)
    use_device(choice)
    return choice, available


def mesh_stats(obj, depsgraph):
    """Vertices and triangles of the object as rendered and exported (modifiers applied)."""
    evaluated = obj.evaluated_get(depsgraph)
    mesh = evaluated.to_mesh()
    try:
        if mesh is None:
            return 0, 0
        mesh.calc_loop_triangles()
        return len(mesh.vertices), len(mesh.loop_triangles)
    finally:
        evaluated.to_mesh_clear()


def bounds(objects, depsgraph):
    points = [ev.matrix_world @ Vector(c) for ev in (o.evaluated_get(depsgraph) for o in objects) for c in ev.bound_box]
    if not points:
        return None
    lo = Vector([min(p[i] for p in points) for i in range(3)])
    hi = Vector([max(p[i] for p in points) for i in range(3)])
    return lo, hi


def pick_meshes(names):
    layer_objects = bpy.context.view_layer.objects
    meshes = [o for o in layer_objects if o.type == "MESH"]
    if not names:
        if not meshes:
            raise OpError("The scene has no mesh objects")
        return meshes
    picked = []
    for name in names:
        obj = layer_objects.get(name)
        if obj is None or obj.type != "MESH":
            raise OpError(f"No mesh object {name!r} in the scene; mesh objects: {', '.join(o.name for o in meshes) or 'none'}")
        picked.append(obj)
    return picked


def material_info(mat):
    info = {"name": mat.name, "users": mat.users}
    nodes = mat.node_tree.nodes if mat.use_nodes and mat.node_tree else []
    bsdf = next((n for n in nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf:
        info["base_color"] = rnd(bsdf.inputs["Base Color"].default_value)
    info["images"] = [n.image.name for n in nodes if n.type == "TEX_IMAGE" and n.image]
    return info


def scene_summary():
    scene = bpy.context.scene
    depsgraph = bpy.context.evaluated_depsgraph_get()
    objects = []
    totals = {"objects": 0, "meshes": 0, "vertices": 0, "triangles": 0}
    for obj in scene.objects:
        item = {
            "name": obj.name,
            "type": obj.type,
            "parent": obj.parent.name if obj.parent else None,
            "location": rnd(obj.location),
            "dimensions": rnd(obj.dimensions),
            "materials": [s.material.name for s in obj.material_slots if s.material],
            "modifiers": [{"name": m.name, "type": m.type} for m in obj.modifiers],
        }
        if obj.type in MESHLIKE:
            item["vertices"], item["triangles"] = mesh_stats(obj, depsgraph)
            totals["meshes"] += 1
            totals["vertices"] += item["vertices"]
            totals["triangles"] += item["triangles"]
        if obj.type == "MESH":
            item["uv_layers"] = [uv.name for uv in obj.data.uv_layers]
        if obj.animation_data and obj.animation_data.action:
            item["action"] = obj.animation_data.action.name
        objects.append(item)
    totals["objects"] = len(objects)
    box = bounds([o for o in scene.objects if o.type in MESHLIKE], depsgraph)
    armatures = [
        {
            "object": obj.name,
            "bones": len(obj.data.bones),
            "bone_names": [b.name for b in obj.data.bones][:LIST_LIMIT],
            "roots": [b.name for b in obj.data.bones if b.parent is None],
        }
        for obj in scene.objects
        if obj.type == "ARMATURE"
    ]
    return {
        "scene": {
            "name": scene.name,
            "frame_start": scene.frame_start,
            "frame_end": scene.frame_end,
            "fps": scene.render.fps,
            "unit_system": scene.unit_settings.system,
            "unit_scale": scene.unit_settings.scale_length,
        },
        "totals": totals,
        "bounds": box and {"min": rnd(box[0]), "max": rnd(box[1]), "size": rnd(box[1] - box[0])},
        "objects": objects[:LIST_LIMIT],
        "materials": [material_info(m) for m in bpy.data.materials][:LIST_LIMIT],
        "armatures": armatures,
        "actions": [
            {"name": a.name, "frame_range": rnd(a.frame_range), "fcurves": len(a.fcurves), "users": a.users}
            for a in bpy.data.actions
        ][:LIST_LIMIT],
    }


# ---------------------------------------------------------------------------------------------
# Operations


def op_info(args):
    choice, available = setup_device()
    return {
        "version": bpy.app.version_string,
        "render_device": choice["device"],
        "compute_type": choice["compute_type"],
        "devices": choice["devices"],
        "gpus": [{"name": name, "type": t} for t, names in available.items() for name in names],
        "workmux_gpu": os.environ.get("WORKMUX_GPU", "0"),
        "note": choice["note"],
    }


def script_traceback(err):
    # Skip the driver's own exec frame: the bot only needs the lines of its script.
    tb = err.__traceback__.tb_next if err.__traceback__ else None
    return "".join(traceback.format_exception(type(err), err, tb))


def op_run_script(args):
    load(args["blend"])
    choice, _ = setup_device()
    source = args["script"]
    linecache.cache["<script>"] = (len(source), None, source.splitlines(True), "<script>")
    namespace = {"__name__": "__main__", "bpy": bpy, "bmesh": bmesh, "mathutils": mathutils, "Vector": Vector, "math": math}
    out, err = io.StringIO(), io.StringIO()
    result = {"ok": True, "render_device": choice["device"]}
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exec(compile(source, "<script>", "exec"), namespace)
    except (Exception, SystemExit) as e:
        result.update(ok=False, error=f"{type(e).__name__}: {e}", traceback=script_traceback(e))
    result.update(stdout=out.getvalue(), stderr=err.getvalue())
    if choice["note"]:
        result["note"] = choice["note"]
    # A failed script leaves the scene half done: the .blend on disk stays as it was.
    result["saved"] = save(args["save"]) if result["ok"] else None
    return result


def eevee_engine():
    # BLENDER_EEVEE_NEXT in 4.2-4.5, BLENDER_EEVEE again from 5.0.
    items = bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items.keys()
    return "BLENDER_EEVEE_NEXT" if "BLENDER_EEVEE_NEXT" in items else "BLENDER_EEVEE"


class Renderer:
    """Engine and device of render_preview, with the fallbacks it took on the way."""

    def __init__(self, scene, engine):
        self.scene = scene
        self.notes = []
        self.skip = []
        self.choice = None
        self.set_engine(engine)

    def set_engine(self, engine):
        self.engine = engine
        scene = self.scene
        if engine == "workbench":
            scene.render.engine = "BLENDER_WORKBENCH"
            shading = scene.display.shading
            shading.light = "STUDIO"
            shading.color_type = "MATERIAL"
            shading.show_object_outline = True
            # Workbench shows the viewport color of a material; take the Principled base color (not saved).
            for mat in bpy.data.materials:
                base = material_info(mat).get("base_color")
                if base:
                    mat.diffuse_color = base
        elif engine == "eevee":
            scene.render.engine = eevee_engine()
            scene.eevee.taa_render_samples = EEVEE_SAMPLES
        else:
            scene.render.engine = "CYCLES"
            scene.cycles.samples = CYCLES_SAMPLES
            self.choice, _ = setup_device(self.skip)
            if self.choice["note"]:
                self.notes.append(self.choice["note"])

    def render(self, path):
        self.scene.render.filepath = path
        while True:
            try:
                bpy.ops.render.render(write_still=True)
                return
            except RuntimeError as e:
                if self.engine != "cycles":
                    self.notes.append(f"{self.engine} could not render ({e}); rendered with cycles")
                    self.set_engine("cycles")
                elif self.choice["device"] == "GPU":
                    self.skip.append(self.choice["compute_type"])
                    self.set_engine("cycles")
                else:
                    raise


def preview_rig(scene, lo, hi):
    """A temporary orthographic camera, plus a sun and a world when the scene has none; never saved."""
    cam_data = bpy.data.cameras.new("blendercraft_preview")
    cam_data.type = "ORTHO"
    camera = bpy.data.objects.new("blendercraft_preview", cam_data)
    scene.collection.objects.link(camera)
    scene.camera = camera
    if not any(o.type == "LIGHT" for o in scene.objects):
        sun = bpy.data.objects.new("blendercraft_sun", bpy.data.lights.new("blendercraft_sun", "SUN"))
        sun.data.energy = 3.0
        sun.rotation_euler = Vector((0.5, -0.8, 1.0)).to_track_quat("Z", "Y").to_euler()
        scene.collection.objects.link(sun)
    if scene.world is None:
        scene.world = bpy.data.worlds.new("blendercraft_preview")
        scene.world.color = (0.18, 0.18, 0.2)
    radius = max((hi - lo).length / 2, 1e-3)
    cam_data.clip_start = radius * 0.01
    cam_data.clip_end = radius * 10
    return camera, radius


def aim(camera, view, lo, hi, radius):
    center = (lo + hi) / 2
    direction = Vector(VIEWS[view]).normalized()
    camera.location = center + direction * radius * 4
    # Looking straight down, "Y up" is undefined for to_track_quat; the unrotated camera already looks down -Z.
    camera.rotation_euler = Euler((0, 0, 0)) if view == "top" else (-direction).to_track_quat("-Z", "Y").to_euler()
    rot = camera.rotation_euler.to_matrix()
    right, up = rot.col[0], rot.col[1]
    corners = [Vector((x, y, z)) - center for x in (lo.x, hi.x) for y in (lo.y, hi.y) for z in (lo.z, hi.z)]
    extent = max(max(abs(c.dot(right)), abs(c.dot(up))) for c in corners)
    camera.data.ortho_scale = max(extent * 2 * 1.1, 1e-3)


def op_render(args):
    load(args["blend"])
    scene = bpy.context.scene
    depsgraph = bpy.context.evaluated_depsgraph_get()
    box = bounds([o for o in scene.objects if o.type in MESHLIKE and o.visible_get()], depsgraph)
    if not box:
        raise OpError("The scene has no visible mesh objects to render")
    lo, hi = box
    camera, radius = preview_rig(scene, lo, hi)
    scene.render.resolution_x = scene.render.resolution_y = args["resolution"]
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    renderer = Renderer(scene, args["engine"])
    images = []
    for item in args["views"]:
        aim(camera, item["view"], lo, hi, radius)
        renderer.render(item["path"])
        images.append({"view": item["view"], "path": item["path"]})
    result = {"images": images, "engine": renderer.engine, "resolution": args["resolution"]}
    if renderer.engine == "cycles":
        result.update(device=renderer.choice["device"], compute_type=renderer.choice["compute_type"], samples=CYCLES_SAMPLES)
    if renderer.notes:
        result["note"] = "; ".join(renderer.notes)
    return result


EXPORTERS = {
    # glTF keeps modifiers unapplied unless asked; a game asset wants what the viewport shows, like the others export.
    "glb": (bpy.ops.export_scene.gltf, {"export_format": "GLB", "export_apply": True}),
    "fbx": (bpy.ops.export_scene.fbx, {}),
    "obj": (bpy.ops.wm.obj_export, {}),
    "stl": (bpy.ops.wm.stl_export, {}),
    "usd": (bpy.ops.wm.usd_export, {}),
}


def op_export(args):
    load(args["blend"])
    operator, defaults = EXPORTERS[args["format"]]
    path = args["path"]
    if "FINISHED" not in operator(filepath=path, **{**defaults, **args["options"]}) or not os.path.isfile(path):
        raise OpError(f"Blender did not write {path}")
    return {"path": path, "format": args["format"], "bytes": os.path.getsize(path)}


IMPORTERS = {
    ".glb": bpy.ops.import_scene.gltf,
    ".gltf": bpy.ops.import_scene.gltf,
    ".fbx": bpy.ops.import_scene.fbx,
    ".obj": bpy.ops.wm.obj_import,
    ".stl": bpy.ops.wm.stl_import,
}


def op_import(args):
    load(args["open"])
    before = {o.name for o in bpy.data.objects}
    path = args["path"]
    if "FINISHED" not in IMPORTERS[os.path.splitext(path)[1].lower()](filepath=path):
        raise OpError(f"Blender could not import {path}")
    imported = [{"name": o.name, "type": o.type} for o in bpy.data.objects if o.name not in before]
    saved = save(args["save"])
    return {"blend": saved, "imported": imported[:LIST_LIMIT], "totals": scene_summary()["totals"]}


def op_scene_info(args):
    load(args["blend"])
    return scene_summary()


def op_decimate(args):
    load(args["blend"])
    objects = pick_meshes(args["objects"])
    depsgraph = bpy.context.evaluated_depsgraph_get()
    before = {o.name: mesh_stats(o, depsgraph)[1] for o in objects}
    total = sum(before.values())
    ratio = args["ratio"] if args["ratio"] is not None else args["target_triangles"] / max(total, 1)
    ratio = min(max(ratio, 0.0), 1.0)
    for obj in objects:
        mod = obj.modifiers.new("blendercraft_decimate", "DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.ratio = ratio
        # First in the stack: it reduces the base mesh, the object's own modifiers (bevel, mirror...) stay live.
        obj.modifiers.move(len(obj.modifiers) - 1, 0)
        with bpy.context.temp_override(object=obj, active_object=obj):
            bpy.ops.object.modifier_apply(modifier=mod.name)
    depsgraph = bpy.context.evaluated_depsgraph_get()
    depsgraph.update()
    rows = [{"name": o.name, "triangles_before": before[o.name], "triangles_after": mesh_stats(o, depsgraph)[1]} for o in objects]
    return {
        "ratio": round(ratio, 4),
        "objects": rows[:LIST_LIMIT],
        "triangles_before": total,
        "triangles_after": sum(r["triangles_after"] for r in rows),
        "saved": save(args["save"]),
    }


def op_smart_uv_unwrap(args):
    load(args["blend"])
    objects = pick_meshes(args["objects"])
    layer = bpy.context.view_layer
    # One object at a time, so each gets the whole 0-1 UV space instead of sharing it with the others.
    for obj in objects:
        for other in layer.objects:
            other.select_set(False)
        obj.select_set(True)
        layer.objects.active = obj
        bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.uv.smart_project(angle_limit=math.radians(args["angle_limit"]), island_margin=args["island_margin"])
        bpy.ops.object.mode_set(mode="OBJECT")
    return {
        "objects": [{"name": o.name, "uv_layers": [uv.name for uv in o.data.uv_layers]} for o in objects][:LIST_LIMIT],
        "saved": save(args["save"]),
    }


OPS = {
    "info": op_info,
    "run_script": op_run_script,
    "render": op_render,
    "export": op_export,
    "import": op_import,
    "scene_info": op_scene_info,
    "decimate": op_decimate,
    "smart_uv_unwrap": op_smart_uv_unwrap,
}


def main():
    request_file, result_file = sys.argv[sys.argv.index("--") + 1 :]
    with open(request_file, encoding="utf-8") as f:
        request = json.load(f)
    try:
        result = OPS[request["op"]](request["args"])
    except OpError as e:
        result = {"error": str(e)}
    except Exception as e:
        result = {"error": f"{type(e).__name__}: {e}", "traceback": traceback.format_exc()}
    with open(result_file, "w", encoding="utf-8") as f:
        json.dump(result, f, default=str)


main()
