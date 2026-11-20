"""
Tests for End-to-End Game-Ready Asset Profiles, Humanoid Auto-Rigging,
glTF 2.0 skinning & animation invariants, Blender headless processing (when installed),
Automate `mesh.game_ready` node, `/api/rigging/*` routes, and `unirig_server.py`.
"""
from __future__ import annotations

import asyncio
import base64
import io
import json
import struct
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from core.assets import store
from core.automate import automate_routes
from core.automate.executor import WorkflowExecutor
from core.interfaces.dashboard import rigging_routes
from core.modelhub import glb, registry
from core.threed import game_profiles, rigging_engine


@pytest.fixture(autouse=True)
def isolated_env(tmp_path, monkeypatch):
    """Isolate assets, custom profiles, workflows, and local 3D dir."""
    monkeypatch.setattr(store, "ASSETS_ROOT", tmp_path / "assets")
    monkeypatch.setattr(store, "_FILES_DIR", tmp_path / "assets" / "files")
    monkeypatch.setattr(store, "_META_DIR", tmp_path / "assets" / "meta")
    monkeypatch.setattr(store, "_cache", None)
    monkeypatch.setattr(game_profiles, "CUSTOM_PROFILES_PATH", tmp_path / "game_asset_profiles.json")
    monkeypatch.setattr(rigging_routes, "LOCAL_MODELS_3D", tmp_path / "localmodels_3d")
    monkeypatch.setattr(registry, "ENDPOINTS_DIR", tmp_path / "endpoints")
    wf_dir = tmp_path / "workflows"
    wf_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(automate_routes, "_DATA_DIR", wf_dir)
    yield tmp_path


def _make_humanoid_grid_glb(tex_size: int = 128) -> bytes:
    """Create a multi-part subdivided humanoid box-mesh GLB (260+ tris, UVs, PBR textures)."""
    # Build torso + arms + legs boxes concatenated into a single primitive with UVs & normals
    parts = [
        ((0.36, 0.65, 0.22), (0.0, 1.18, 0.0)),    # torso
        ((0.22, 0.24, 0.22), (0.0, 1.66, 0.0)),    # head
        ((0.55, 0.14, 0.14), (0.45, 1.38, 0.0)),   # left arm (+X)
        ((0.55, 0.14, 0.14), (-0.45, 1.38, 0.0)),  # right arm (-X)
        ((0.16, 0.85, 0.18), (0.14, 0.43, 0.0)),   # left leg
        ((0.16, 0.85, 0.18), (-0.14, 0.43, 0.0)),  # right leg
    ]
    all_pos, all_nrm, all_uv, all_idx = [], [], [], []
    base_v = 0
    normals_and_corners = [
        ((0, 0, 1), [(-0.5, -0.5, 0.5), (0.5, -0.5, 0.5), (0.5, 0.5, 0.5), (-0.5, 0.5, 0.5)]),
        ((0, 0, -1), [(0.5, -0.5, -0.5), (-0.5, -0.5, -0.5), (-0.5, 0.5, -0.5), (0.5, 0.5, -0.5)]),
        ((1, 0, 0), [(0.5, -0.5, 0.5), (0.5, -0.5, -0.5), (0.5, 0.5, -0.5), (0.5, 0.5, 0.5)]),
        ((-1, 0, 0), [(-0.5, -0.5, -0.5), (-0.5, -0.5, 0.5), (-0.5, 0.5, 0.5), (-0.5, 0.5, -0.5)]),
        ((0, 1, 0), [(-0.5, 0.5, 0.5), (0.5, 0.5, 0.5), (0.5, 0.5, -0.5), (-0.5, 0.5, -0.5)]),
        ((0, -1, 0), [(-0.5, -0.5, -0.5), (0.5, -0.5, -0.5), (0.5, -0.5, 0.5), (-0.5, -0.5, 0.5)]),
    ]
    uv_quad = [(0.0, 1.0), (1.0, 1.0), (1.0, 0.0), (0.0, 0.0)]
    for (sx, sy, sz), (ox, oy, oz) in parts:
        for n, corners in normals_and_corners:
            for (cx, cy, cz), (u, v) in zip(corners, uv_quad):
                all_pos.extend([cx * sx + ox, cy * sy + oy, cz * sz + oz])
                all_nrm.extend(n)
                all_uv.extend([u, v])
            all_idx.extend([base_v, base_v + 1, base_v + 2, base_v, base_v + 2, base_v + 3])
            base_v += 4

    pos_arr = np.array(all_pos, dtype="<f4").reshape((-1, 3))
    pos_b = pos_arr.tobytes()
    nrm_b = np.array(all_nrm, dtype="<f4").tobytes()
    uv_b = np.array(all_uv, dtype="<f4").tobytes()
    idx_b = np.array(all_idx, dtype="<u2").tobytes()

    # Build embedded BaseColor, MetallicRoughness (G=50 rough, B=200 metal), Normal (G=200)
    def _mk_png(rgb: tuple[int, int, int]) -> bytes:
        buf = io.BytesIO()
        Image.new("RGB", (tex_size, tex_size), rgb).save(buf, format="PNG")
        return buf.getvalue()

    img_albedo = _mk_png((180, 90, 60))
    img_mr = _mk_png((255, 50, 200))
    img_nrm = _mk_png((128, 200, 255))

    bin_chunks = [pos_b, nrm_b, uv_b, idx_b, img_albedo, img_mr, img_nrm]
    bin_blob = bytearray()
    offsets, lengths = [], []
    for ch in bin_chunks:
        while len(bin_blob) % 4 != 0:
            bin_blob.append(0)
        offsets.append(len(bin_blob))
        lengths.append(len(ch))
        bin_blob.extend(ch)

    bmin = pos_arr.min(axis=0).tolist()
    bmax = pos_arr.max(axis=0).tolist()
    n_verts = len(pos_arr)
    gltf = {
        "asset": {"version": "2.0", "generator": "Aethvion test fixture"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "TestHumanoid", "mesh": 0}],
        "meshes": [{
            "name": "TestHumanoid",
            "primitives": [{
                "attributes": {"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2},
                "indices": 3,
                "material": 0,
                "mode": 4,
            }],
        }],
        "materials": [{
            "name": "PBRMat",
            "pbrMetallicRoughness": {
                "baseColorTexture": {"index": 0},
                "metallicRoughnessTexture": {"index": 1},
                "metallicFactor": 1.0,
                "roughnessFactor": 1.0,
            },
            "normalTexture": {"index": 2},
        }],
        "textures": [
            {"source": 0, "sampler": 0},
            {"source": 1, "sampler": 0},
            {"source": 2, "sampler": 0},
        ],
        "samplers": [{"magFilter": 9729, "minFilter": 9987}],
        "images": [
            {"name": "Albedo", "mimeType": "image/png", "bufferView": 4},
            {"name": "MetallicRoughness", "mimeType": "image/png", "bufferView": 5},
            {"name": "Normal", "mimeType": "image/png", "bufferView": 6},
        ],
        "buffers": [{"byteLength": len(bin_blob)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": offsets[0], "byteLength": lengths[0], "target": 34962},
            {"buffer": 0, "byteOffset": offsets[1], "byteLength": lengths[1], "target": 34962},
            {"buffer": 0, "byteOffset": offsets[2], "byteLength": lengths[2], "target": 34962},
            {"buffer": 0, "byteOffset": offsets[3], "byteLength": lengths[3], "target": 34963},
            {"buffer": 0, "byteOffset": offsets[4], "byteLength": lengths[4]},
            {"buffer": 0, "byteOffset": offsets[5], "byteLength": lengths[5]},
            {"buffer": 0, "byteOffset": offsets[6], "byteLength": lengths[6]},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": n_verts, "type": "VEC3", "min": bmin, "max": bmax},
            {"bufferView": 1, "componentType": 5126, "count": n_verts, "type": "VEC3"},
            {"bufferView": 2, "componentType": 5126, "count": n_verts, "type": "VEC2"},
            {"bufferView": 3, "componentType": 5123, "count": len(all_idx), "type": "SCALAR"},
        ],
    }
    return glb.build_glb(gltf, bytes(bin_blob))


# 1. Built-in & Custom Game Asset Profiles

def test_builtin_and_custom_game_profiles():
    profiles = game_profiles.list_profiles()
    ids = {p["id"] for p in profiles}
    assert {
        "unity_urp_character",
        "unity_urp_prop",
        "unreal_5_hero",
        "godot_4_standard",
        "mobile_lowpoly",
    }.issubset(ids)

    saved = game_profiles.save_custom_profile({
        "name": "Unity Stylized NPC",
        "engine": "unity_urp",
        "max_triangles": 18000,
        "target_height_m": 1.65,
        "texture_size": 1024,
        "normal_format": "opengl",
    })
    assert saved["builtin"] is False
    assert game_profiles.get_profile(saved["id"])["max_triangles"] == 18000

    # Built-ins cannot be deleted; custom profiles can
    assert game_profiles.delete_custom_profile("unity_urp_character") is False
    assert game_profiles.delete_custom_profile(saved["id"]) is True
    assert game_profiles.get_profile(saved["id"]) is None


# 2. Texture Resizing & Engine PBR Packing

def test_resize_glb_textures_and_pbr_channel_packing():
    raw_glb = _make_humanoid_grid_glb(tex_size=256)

    resized_glb, resize_info = game_profiles.resize_glb_textures(raw_glb, max_size=64)
    assert resize_info["resized_count"] == 3
    stats_r = glb._glb_stats(resized_glb)
    assert len(stats_r["images"]) == 3

    # Unity URP packing -> R=Metallic (200), A=Smoothness (255 - 50 = 205), OpenGL normal
    unity_prof = game_profiles.get_profile("unity_urp_character")
    u_maps = dict(game_profiles.pack_engine_pbr_maps(resized_glb, unity_prof))
    assert set(u_maps.keys()) == {"albedo.png", "metallic_smoothness.png", "normal_gl.png"}
    with Image.open(io.BytesIO(u_maps["metallic_smoothness.png"])) as ms_im:
        assert ms_im.size == (64, 64)
        px = ms_im.getpixel((0, 0))
        assert px[0] == 200 and px[3] == 205
    with Image.open(io.BytesIO(u_maps["normal_gl.png"])) as ngl:
        assert ngl.getpixel((0, 0))[1] == 200

    # Unreal ORM packing -> R=AO (255), G=Roughness (50), B=Metallic (200), DirectX inverted G normal (55)
    unreal_prof = game_profiles.get_profile("unreal_5_hero")
    ue_maps = dict(game_profiles.pack_engine_pbr_maps(resized_glb, unreal_prof))
    assert set(ue_maps.keys()) == {"albedo.png", "orm.png", "normal_dx.png"}
    with Image.open(io.BytesIO(ue_maps["orm.png"])) as orm_im:
        assert orm_im.getpixel((0, 0)) == (255, 50, 200)
    with Image.open(io.BytesIO(ue_maps["normal_dx.png"])) as ndx:
        assert ndx.getpixel((0, 0))[1] == 55


# 3. Humanoid Auto-Rigging & glTF 2.0 Skinning Invariants

@pytest.mark.parametrize(
    ("convention", "expected_hips", "expected_arm"),
    [
        ("unity_humanoid", "Hips", "LeftUpperArm"),
        ("mixamo", "mixamorig:Hips", "mixamorig:LeftArm"),
        ("unreal_mannequin", "pelvis", "upperarm_l"),
    ],
)
def test_humanoid_autorig_and_gltf_invariants(convention, expected_hips, expected_arm):
    raw_glb = _make_humanoid_grid_glb(tex_size=64)
    est = rigging_engine.estimate_humanoid_landmarks(raw_glb)
    assert {"hips", "left_shoulder", "right_shoulder", "left_wrist", "right_ankle"}.issubset(est["landmarks"].keys())

    rigged_glb, info = rigging_engine.rig_humanoid_glb(
        raw_glb, bone_naming=convention, bake_test_clips=True
    )
    assert info["bone_count"] == 22
    insp = rigging_engine.inspect_rig_glb(rigged_glb)
    assert insp["has_rig"] is True
    assert insp["bone_count"] == 22
    assert insp["skins_count"] == 1
    names = {b["name"] for b in insp["bones"]}
    assert expected_hips in names
    assert expected_arm in names
    assert [a["name"] for a in insp["animations"]] == ["Idle", "Walk", "Run", "Jump", "Wave", "T-Pose"]

    # Deep glTF 2.0 buffer invariant checks: weights sum == 1.0, valid joints, min/max on anim inputs
    gltf_d, bin_chunk = glb.parse_glb(rigged_glb)
    prim = gltf_d["meshes"][0]["primitives"][0]
    j_arr = rigging_engine._read_accessor_array(gltf_d, bin_chunk, prim["attributes"]["JOINTS_0"])
    w_arr = rigging_engine._read_accessor_array(gltf_d, bin_chunk, prim["attributes"]["WEIGHTS_0"])
    assert j_arr.shape[1] == 4 and w_arr.shape[1] == 4
    assert np.all((j_arr >= 0) & (j_arr < 22))
    assert np.all(w_arr >= 0.0)
    assert np.allclose(w_arr.sum(axis=1), 1.0, atol=1e-4)

    accessors = gltf_d["accessors"]
    for anim in gltf_d["animations"]:
        for smp in anim["samplers"]:
            inp_acc = accessors[smp["input"]]
            assert "min" in inp_acc and "max" in inp_acc


# 4. Game-Ready Processing (Pure Python + Optional Real Blender 5.x Check)

def test_process_game_ready_asset_pure_python_and_optional_blender():
    raw_glb = _make_humanoid_grid_glb(tex_size=128)
    rigged_glb, _ = rigging_engine.rig_humanoid_glb(raw_glb, bone_naming="unity_humanoid", bake_test_clips=True)

    # Pure-Python path preserves skeleton, normalizes height to 1.75m, and packs PBR maps
    res_py = game_profiles.process_game_ready_asset(
        rigged_glb, "unity_urp_character", asset_name="hero", pack_textures=True, use_blender=False
    )
    assert res_py["report"]["passed"] is True
    assert res_py["report"]["skins"] == 1
    assert res_py["report"]["animations"] == 6
    stats_out = glb._glb_stats(res_py["glb_bytes"])
    assert abs(stats_out["size"][1] - 1.75) < 0.02

    blender_exe = game_profiles.find_blender_executable()
    if blender_exe is not None:
        res_bl = game_profiles.process_game_ready_asset(
            rigged_glb,
            "unity_urp_character",
            asset_name="hero_bl",
            generate_lods=True,
            export_fbx=True,
            pack_textures=True,
            use_blender=True,
        )
        assert res_bl["report"]["blender_used"] is True
        assert len(res_bl["lods"]) == 3
        assert res_bl["fbx_bytes"] is not None and res_bl["fbx_bytes"].startswith(b"Kaydara FBX Binary")

        est = rigging_engine.estimate_humanoid_landmarks(raw_glb)
        bl_glb, _fbx, bl_sum = rigging_routes._blender_autorig_glb(
            raw_glb, est["landmarks"], bone_naming="unity_humanoid", bake_test_clips=True, export_fbx=False
        )
        assert bl_sum.get("ok") is True
        assert rigging_engine.inspect_rig_glb(bl_glb)["has_rig"] is True


# 5. Automate Node `mesh.game_ready` & `/api/rigging/*` Routes + unirig_server compile

def test_automate_mesh_game_ready_node_and_rigging_routes():
    raw_glb = _make_humanoid_grid_glb(tex_size=64)
    in_rec = store.create_from_bytes(raw_glb, ext="glb", kind="mesh", name="knight", source={"type": "test"})

    wf = {
        "id": "wf_game_ready_test",
        "name": "game_ready_test",
        "nodes": [
            {"id": "t", "type": "trigger.manual", "properties": {}},
            {"id": "f", "type": "input.text", "properties": {"value": in_rec["path"]}},
            {"id": "gr", "type": "mesh.game_ready", "properties": {"profile": "unity_urp_character", "pack_textures": True}},
        ],
        "connections": [
            {"sourceNodeId": "t", "sourcePort": "trigger", "targetNodeId": "gr", "targetPort": "__trigger__"},
            {"sourceNodeId": "f", "sourcePort": "out", "targetNodeId": "gr", "targetPort": "mesh"},
        ],
    }
    res = WorkflowExecutor(wf).execute()
    assert res["ok"], res["node_errors"]
    gr_out = res["node_outputs"]["gr"]
    assert gr_out["passed"] is True
    assert gr_out["mesh"]["kind"] == "mesh"
    assert len(gr_out["textures"]) == 3

    # Route handlers
    status = asyncio.run(rigging_routes.rigging_status())
    assert status["builtin_ready"] is True
    assert "unity_humanoid" in status["bone_conventions"]

    lm_res = asyncio.run(rigging_routes.estimate_landmarks_endpoint(rigging_routes.MeshPayloadRequest(asset_id=in_rec["id"])))
    assert "hips" in lm_res["landmarks"]

    rig_res = asyncio.run(rigging_routes.autorig_mesh(rigging_routes.AutoRigRequest(asset_id=in_rec["id"], engine="humanoid_fast")))
    assert rig_res["ok"] is True
    assert rig_res["bone_count"] == 22

    # Base64 apply-profile check
    b64 = base64.b64encode(raw_glb).decode()
    prof_res = asyncio.run(rigging_routes.apply_game_profile(rigging_routes.ApplyProfileRequest(mesh_base64=b64, profile_id="unreal_5_hero", pack_textures=True)))
    assert prof_res["ok"] is True
    assert any(t["filename"] == "normal_dx.png" for t in prof_res["textures"])

    # UniRig template compiles cleanly
    unirig_tmpl = Path("core/interfaces/dashboard/templates/unirig_server.py")
    assert unirig_tmpl.is_file()
    compile(unirig_tmpl.read_text(encoding="utf-8"), str(unirig_tmpl), "exec")
