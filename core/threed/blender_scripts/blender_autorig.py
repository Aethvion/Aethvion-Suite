"""
Headless Blender script — build an Armature from skeleton joint definitions, bind meshes
using Automatic Bone Heat Weights (falling back to Envelope weights if needed), optionally
bake test animation actions (including MMD_StressTest), and export rigged .glb (and optional .fbx).

Run:
    blender --background --factory-startup --python blender_autorig.py -- <config.json>
"""
import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Euler


def _gltf_to_blender(pt):
    # glTF is +Y up, +Z front; Blender import rotates +90 deg X -> (x, -z, y)
    return (float(pt[0]), -float(pt[2]), float(pt[1]))


def _mesh_objects():
    return [o for o in bpy.context.scene.objects if o.type == "MESH"]


def _armature_objects():
    return [o for o in bpy.context.scene.objects if o.type == "ARMATURE"]


def _bake_clip(arm_obj, action_name: str, keyframes: list):
    action = bpy.data.actions.new(name=action_name)
    arm_obj.animation_data_create()
    arm_obj.animation_data.action = action
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode="POSE")

    for frame, poses in keyframes:
        bpy.context.scene.frame_set(frame)
        for pb in arm_obj.pose.bones:
            pb.rotation_mode = "XYZ"
            pb.rotation_euler = Euler((0.0, 0.0, 0.0), "XYZ")
        for bname, deg_xyz in poses.items():
            if not bname:
                continue
            pb = arm_obj.pose.bones.get(bname)
            if pb is None:
                continue
            pb.rotation_euler = Euler(
                (math.radians(deg_xyz[0]), math.radians(deg_xyz[1]), math.radians(deg_xyz[2])),
                "XYZ",
            )
            pb.keyframe_insert(data_path="rotation_euler", frame=frame)

    bpy.ops.object.mode_set(mode="OBJECT")
    if hasattr(arm_obj.animation_data, "nla_tracks"):
        track = arm_obj.animation_data.nla_tracks.new()
        track.name = action_name
        track.strips.new(action_name, 1, action)


def main() -> None:
    argv = sys.argv[sys.argv.index("--") + 1:]
    cfg = json.loads(Path(argv[0]).read_text(encoding="utf-8"))

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=cfg["input_glb"])

    # Clean up any pre-existing rig / vertex groups / armatures before re-rigging
    mesh_objs = _mesh_objects()
    if mesh_objs:
        bpy.ops.object.select_all(action="DESELECT")
        for m in mesh_objs:
            m.select_set(True)
        bpy.context.view_layer.objects.active = mesh_objs[0]
        if any(m.parent is not None for m in mesh_objs):
            bpy.ops.object.parent_clear(type="CLEAR_KEEP_TRANSFORM")
        for m in mesh_objs:
            for mod in list(m.modifiers):
                if mod.type == "ARMATURE":
                    m.modifiers.remove(mod)
            m.vertex_groups.clear()

    for old_arm in _armature_objects():
        bpy.data.objects.remove(old_arm, do_unlink=True)
    for act in list(bpy.data.actions):
        bpy.data.actions.remove(act)

    # Normalize existing transforms onto vertices before rigging
    mesh_objs = _mesh_objects()
    if mesh_objs:
        bpy.ops.object.select_all(action="DESELECT")
        for m in mesh_objs:
            m.select_set(True)
        bpy.context.view_layer.objects.active = mesh_objs[0]
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    # Optional auto-ground to Z = 0 in Blender space (= Y = 0 in glTF)
    ground_dy = 0.0
    if cfg.get("auto_ground", False) and mesh_objs:
        min_z = None
        for m in mesh_objs:
            mw = m.matrix_world
            for v in m.data.vertices:
                z = (mw @ v.co).z
                if min_z is None or z < min_z:
                    min_z = z
        if min_z is not None and abs(min_z) > 0.01:
            ground_dy = -float(min_z)
            for m in mesh_objs:
                m.location.z += ground_dy
            bpy.ops.object.select_all(action="DESELECT")
            for m in mesh_objs:
                m.select_set(True)
            bpy.context.view_layer.objects.active = mesh_objs[0]
            bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    arm_data = bpy.data.armatures.new("HumanoidRigData")
    arm_obj = bpy.data.objects.new("HumanoidRig", arm_data)
    bpy.context.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode="EDIT")

    edit_bones_by_key = {}
    name_by_canonical = {}
    for idx, b in enumerate(cfg["bones"]):
        key = str(b.get("id") or b.get("canonical") or b["name"] or f"Bone_{idx}")
        cname = b.get("canonical")
        bname = b["name"]
        if cname:
            name_by_canonical[cname] = bname

        eb = arm_data.edit_bones.new(bname)
        head_pt = [float(b["head"][0]), float(b["head"][1]) + ground_dy, float(b["head"][2])]
        tail_pt = [float(b["tail"][0]), float(b["tail"][1]) + ground_dy, float(b["tail"][2])]
        head = _gltf_to_blender(head_pt)
        tail = _gltf_to_blender(tail_pt)
        dx = tail[0] - head[0]
        dy = tail[1] - head[1]
        dz = tail[2] - head[2]
        if (dx * dx + dy * dy + dz * dz) < 1e-6:
            tail = (head[0], head[1], head[2] + 0.05)
        eb.head = head
        eb.tail = tail

        edit_bones_by_key[key] = eb
        edit_bones_by_key.setdefault(bname, eb)
        if cname:
            edit_bones_by_key.setdefault(cname, eb)

    for idx, b in enumerate(cfg["bones"]):
        key = str(b.get("id") or b.get("canonical") or b["name"] or f"Bone_{idx}")
        parent_ref = b.get("parent")
        if parent_ref:
            p_eb = edit_bones_by_key.get(str(parent_ref))
            c_eb = edit_bones_by_key.get(key) or edit_bones_by_key.get(b["name"])
            if p_eb is not None and c_eb is not None and p_eb is not c_eb:
                c_eb.parent = p_eb

    bpy.ops.object.mode_set(mode="OBJECT")

    # Parent meshes to armature with Automatic Weights, verify real weights exist, fallback Envelope + nearest bone
    def _mesh_has_weights(objs) -> bool:
        for obj in objs:
            for v in obj.data.vertices:
                if any(g.weight > 1e-6 for g in v.groups):
                    return True
        return False

    def _fill_unweighted_vertices(objs, arm) -> None:
        mids = [(pb.name, (pb.head + pb.tail) * 0.5) for pb in arm.pose.bones]
        if not mids:
            return
        for obj in objs:
            if not obj.vertex_groups:
                for bname, _ in mids:
                    obj.vertex_groups.new(name=bname)
            vg_by_name = {vg.name: vg for vg in obj.vertex_groups}
            mw = arm.matrix_world.inverted() @ obj.matrix_world
            for v in obj.data.vertices:
                if any(g.weight > 1e-6 for g in v.groups):
                    continue
                co = mw @ v.co
                best_name = min(mids, key=lambda item: (item[1] - co).length)[0]
                vg = vg_by_name.get(best_name) or obj.vertex_groups.new(name=best_name)
                vg.add([v.index], 1.0, "REPLACE")

    for eb_bone in arm_data.bones:
        eb_bone.envelope_distance = 0.25

    weight_method = "ARMATURE_AUTO"
    bpy.ops.object.select_all(action="DESELECT")
    for m in mesh_objs:
        m.select_set(True)
    arm_obj.select_set(True)
    bpy.context.view_layer.objects.active = arm_obj
    try:
        bpy.ops.object.parent_set(type="ARMATURE_AUTO")
    except Exception:
        pass

    if not _mesh_has_weights(mesh_objs):
        weight_method = "ARMATURE_ENVELOPE"
        for m in mesh_objs:
            for mod in list(m.modifiers):
                if mod.type == "ARMATURE":
                    m.modifiers.remove(mod)
        if any(m.parent is not None for m in mesh_objs):
            bpy.ops.object.select_all(action="DESELECT")
            for m in mesh_objs:
                m.select_set(True)
            bpy.context.view_layer.objects.active = mesh_objs[0]
            bpy.ops.object.parent_clear(type="CLEAR_KEEP_TRANSFORM")
        bpy.ops.object.select_all(action="DESELECT")
        for m in mesh_objs:
            m.select_set(True)
        arm_obj.select_set(True)
        bpy.context.view_layer.objects.active = arm_obj
        try:
            bpy.ops.object.parent_set(type="ARMATURE_ENVELOPE")
        except Exception:
            if any(m.parent is None for m in mesh_objs):
                bpy.ops.object.parent_set(type="ARMATURE")

    _fill_unweighted_vertices(mesh_objs, arm_obj)

    if cfg.get("bake_test_clips", True):
        hips = name_by_canonical.get("hips", "")
        spine = name_by_canonical.get("spine", "")
        chest = name_by_canonical.get("chest", "")
        l_arm = name_by_canonical.get("left_upper_arm", "")
        r_arm = name_by_canonical.get("right_upper_arm", "")
        l_fore = name_by_canonical.get("left_lower_arm", "")
        r_fore = name_by_canonical.get("right_lower_arm", "")
        l_leg = name_by_canonical.get("left_upper_leg", "")
        r_leg = name_by_canonical.get("right_upper_leg", "")
        l_knee = name_by_canonical.get("left_lower_leg", "")
        r_knee = name_by_canonical.get("right_lower_leg", "")

        _bake_clip(
            arm_obj,
            "Idle",
            [
                (1, {chest: (0, 0, 0)}),
                (20, {chest: (3, 0, 0)}),
                (40, {chest: (0, 0, 0)}),
            ],
        )
        _bake_clip(
            arm_obj,
            "Walk",
            [
                (1, {l_leg: (-22, 0, 0), r_leg: (20, 0, 0), l_arm: (16, 0, 0), r_arm: (-16, 0, 0)}),
                (15, {l_leg: (20, 0, 0), r_leg: (-22, 0, 0), l_arm: (-16, 0, 0), r_arm: (16, 0, 0)}),
                (30, {l_leg: (-22, 0, 0), r_leg: (20, 0, 0), l_arm: (16, 0, 0), r_arm: (-16, 0, 0)}),
            ],
        )
        _bake_clip(
            arm_obj,
            "MMD_StressTest",
            [
                (1, {hips: (0, 0, 0), spine: (0, 0, 0)}),
                (20, {spine: (5, 22, 8), l_arm: (20, 0, 100), l_fore: (-75, 0, 0)}),
                (45, {spine: (22, 0, 0), l_leg: (-82, 0, 12), r_leg: (-82, 0, -12), l_knee: (108, 0, 0), r_knee: (108, 0, 0), l_arm: (0, 0, 125), r_arm: (0, 0, -125)}),
                (70, {l_leg: (-98, 0, 10), r_leg: (10, 0, 0), l_knee: (10, 0, 0), spine: (-10, -15, 0)}),
                (95, {hips: (0, 180, 0), l_leg: (-65, 0, 8), r_leg: (-65, 0, -8), l_knee: (95, 0, 0), r_knee: (95, 0, 0)}),
                (120, {hips: (0, 360, 0), l_arm: (-50, -25, 110), r_arm: (-50, 25, -110), l_fore: (-105, 0, 0), r_fore: (-105, 0, 0)}),
                (150, {hips: (0, 360, 0), spine: (0, 0, 0), l_arm: (0, 0, 0), r_arm: (0, 0, 0), l_leg: (0, 0, 0), r_leg: (0, 0, 0)}),
            ],
        )

    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.export_scene.gltf(
        filepath=cfg["output_glb"],
        export_format="GLB",
        export_yup=True,
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
        export_skins=True,
        export_animations=bool(cfg.get("bake_test_clips", True)),
    )

    fbx_out = cfg.get("output_fbx")
    if fbx_out:
        bpy.ops.export_scene.fbx(
            filepath=fbx_out,
            use_selection=False,
            add_leaf_bones=False,
            bake_anim=bool(cfg.get("bake_test_clips", True)),
            path_mode="COPY",
            embed_textures=True,
        )

    if cfg.get("summary_path"):
        Path(cfg["summary_path"]).write_text(
            json.dumps({
                "ok": True,
                "bone_count": len(cfg["bones"]),
                "weight_method": weight_method,
            }),
            encoding="utf-8",
        )


if __name__ == "__main__":
    main()
