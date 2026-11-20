"""
Headless Blender script — normalize pivot/scale, optionally decimate & generate LODs,
and export engine-ready .glb and .fbx files.

Run:
    blender --background --factory-startup --python process_game_asset.py -- <config.json>
"""
import json
import os
import sys
from pathlib import Path

import bpy


def _clear_scene() -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)


def _import_glb(path: str) -> None:
    bpy.ops.import_scene.gltf(filepath=path)


def _mesh_objects():
    return [o for o in bpy.context.scene.objects if o.type == "MESH"]


def _armature_objects():
    return [o for o in bpy.context.scene.objects if o.type == "ARMATURE"]


def _total_triangles() -> int:
    deps = bpy.context.evaluated_depsgraph_get()
    total = 0
    for obj in _mesh_objects():
        eval_obj = obj.evaluated_get(deps)
        me = eval_obj.to_mesh()
        me.calc_loop_triangles()
        total += len(me.loop_triangles)
        eval_obj.to_mesh_clear()
    return total


def _apply_decimate(ratio: float) -> None:
    if ratio >= 0.999:
        return
    r = max(0.02, min(0.999, float(ratio)))
    for obj in _mesh_objects():
        bpy.ops.object.select_all(action="DESELECT")
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        mod = obj.modifiers.new(name="AethvionDecimate", type="DECIMATE")
        mod.ratio = r
        try:
            bpy.ops.object.modifier_apply(modifier=mod.name)
        except Exception:
            try:
                obj.modifiers.remove(mod)
            except Exception:
                pass


def _export_glb(path: str) -> None:
    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format="GLB",
        export_yup=True,
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
        export_skins=True,
        export_animations=True,
    )


def _export_fbx(path: str, engine: str, fbx_scale: float) -> None:
    bpy.ops.object.select_all(action="SELECT")
    is_unreal = str(engine or "").lower().startswith("unreal")
    kwargs = {
        "filepath": path,
        "use_selection": False,
        "global_scale": float(fbx_scale or 1.0),
        "apply_scale_options": "FBX_SCALE_NONE" if is_unreal else "FBX_SCALE_ALL",
        "object_types": {"ARMATURE", "MESH", "EMPTY"},
        "use_mesh_modifiers": True,
        "mesh_smooth_type": "FACE",
        "add_leaf_bones": False,
        "bake_anim": True,
        "path_mode": "COPY",
        "embed_textures": True,
        "axis_forward": "-Z",
        "axis_up": "Y",
    }
    if is_unreal:
        kwargs["axis_forward"] = "-Y"
        kwargs["axis_up"] = "Z"
    bpy.ops.export_scene.fbx(**kwargs)


def main() -> None:
    argv = sys.argv[sys.argv.index("--") + 1:]
    cfg = json.loads(Path(argv[0]).read_text(encoding="utf-8"))

    out_dir = Path(cfg["output_dir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    asset_name = str(cfg.get("asset_name") or "asset")
    max_tris = max(100, int(cfg.get("max_triangles") or 35000))
    lod_ratios = [float(x) for x in (cfg.get("lod_ratios") or [1.0])]
    export_fbx = bool(cfg.get("export_fbx", False))
    fbx_scale = float(cfg.get("fbx_scale") or 1.0)
    engine = str(cfg.get("engine") or "unity_urp")

    _clear_scene()
    _import_glb(cfg["input_glb"])

    base_tris = _total_triangles()
    lod0_budget_ratio = (max_tris / float(base_tris)) if (base_tris > max_tris and base_tris > 0) else 1.0

    # First pass applies LOD0 budget reduction permanently if over budget
    if lod0_budget_ratio < 0.999:
        _apply_decimate(lod0_budget_ratio)

    lod0_path = out_dir / f"{asset_name}_LOD0.glb"
    _export_glb(str(lod0_path))
    lods_out = [{"label": "LOD0", "glb_path": str(lod0_path), "triangles": _total_triangles()}]

    fbx_path_str = ""
    if export_fbx:
        fbx_path = out_dir / f"{asset_name}.fbx"
        _export_fbx(str(fbx_path), engine=engine, fbx_scale=fbx_scale)
        if fbx_path.is_file():
            fbx_path_str = str(fbx_path)

    # Re-import clean LOD0 for subsequent LODs so chained decimation ratio stays predictable
    for idx, r in enumerate(lod_ratios[1:], start=1):
        _clear_scene()
        _import_glb(str(lod0_path))
        _apply_decimate(r)
        lod_p = out_dir / f"{asset_name}_LOD{idx}.glb"
        _export_glb(str(lod_p))
        lods_out.append({"label": f"LOD{idx}", "glb_path": str(lod_p), "triangles": _total_triangles()})

    summary = {
        "base_triangles": base_tris,
        "has_armature": len(_armature_objects()) > 0,
        "lods": lods_out,
        "fbx_path": fbx_path_str,
    }
    Path(cfg["summary_path"]).write_text(json.dumps(summary, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
