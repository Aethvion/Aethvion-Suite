"""
Regression tests for Welded Geodesic Skin Weights, UV-Seam Protection,
Anatomical Torso/Head/Arm Separation, GLB Buffer Compaction, Weight Transfer,
and In-Place `overwrite` Asset Storage.
"""
from __future__ import annotations

import io
import json
import struct
from pathlib import Path

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from core.assets import store
from core.interfaces.dashboard import rigging_routes
from core.modelhub import glb, registry
from core.threed import game_profiles, rigging_engine


@pytest.fixture(autouse=True)
def isolated_env(tmp_path, monkeypatch):
    assets_root = tmp_path / "assets"
    monkeypatch.setattr(store, "ASSETS_ROOT", assets_root)
    monkeypatch.setattr(store, "_FILES_DIR", assets_root / "files")
    monkeypatch.setattr(store, "_META_DIR", assets_root / "meta")
    monkeypatch.setattr(store, "_cache", None)
    monkeypatch.setattr(game_profiles, "CUSTOM_PROFILES_PATH", tmp_path / "game_asset_profiles.json")
    monkeypatch.setattr(rigging_routes, "LOCAL_MODELS_3D", tmp_path / "localmodels_3d")
    monkeypatch.setattr(registry, "ENDPOINTS_DIR", tmp_path / "endpoints")
    yield tmp_path


def _build_seamed_humanoid_glb(*, explode_seams: bool = True) -> bytes:
    """Create a multi-part subdivided humanoid GLB with dense UV seams and PBR texture."""
    parts = [
        ((0.34, 0.62, 0.20), (0.0, 1.18, 0.0)),   # torso
        ((0.22, 0.24, 0.22), (0.0, 1.66, 0.0)),   # head
        ((0.52, 0.13, 0.13), (0.44, 1.38, 0.0)),  # left arm (+X)
        ((0.52, 0.13, 0.13), (-0.44, 1.38, 0.0)), # right arm (-X)
        ((0.15, 0.85, 0.17), (0.13, 0.43, 0.0)),  # left leg
        ((0.15, 0.85, 0.17), (-0.13, 0.43, 0.0)), # right leg
    ]
    faces_def = [
        ((0, 0, 1), [(-0.5, -0.5, 0.5), (0.5, -0.5, 0.5), (0.5, 0.5, 0.5), (-0.5, 0.5, 0.5)]),
        ((0, 0, -1), [(0.5, -0.5, -0.5), (-0.5, -0.5, -0.5), (-0.5, 0.5, -0.5), (0.5, 0.5, -0.5)]),
        ((1, 0, 0), [(0.5, -0.5, 0.5), (0.5, -0.5, -0.5), (0.5, 0.5, -0.5), (0.5, 0.5, 0.5)]),
        ((-1, 0, 0), [(-0.5, -0.5, -0.5), (-0.5, -0.5, 0.5), (-0.5, 0.5, 0.5), (-0.5, 0.5, -0.5)]),
        ((0, 1, 0), [(-0.5, 0.5, 0.5), (0.5, 0.5, 0.5), (0.5, 0.5, -0.5), (-0.5, 0.5, -0.5)]),
        ((0, -1, 0), [(-0.5, -0.5, -0.5), (0.5, -0.5, -0.5), (0.5, -0.5, 0.5), (-0.5, -0.5, 0.5)]),
    ]
    uv_quad = [(0.0, 1.0), (1.0, 1.0), (1.0, 0.0), (0.0, 0.0)]

    all_pos, all_nrm, all_uv, all_idx = [], [], [], []
    base_v = 0
    # Subdivide each face 2x2 so geodesic walks across interior surface vertices too
    for (sx, sy, sz), (ox, oy, oz) in parts:
        for n, corners in faces_def:
            c00, c10, c11, c01 = [np.array(c, dtype=np.float64) for c in corners]
            sub_grid = 3
            grid_verts = []
            for iy in range(sub_grid + 1):
                v_t = iy / sub_grid
                row = []
                for ix in range(sub_grid + 1):
                    u_t = ix / sub_grid
                    p = (
                        c00 * (1 - u_t) * (1 - v_t)
                        + c10 * u_t * (1 - v_t)
                        + c11 * u_t * v_t
                        + c01 * (1 - u_t) * v_t
                    )
                    row.append(([p[0] * sx + ox, p[1] * sy + oy, p[2] * sz + oz], (u_t, v_t)))
                grid_verts.append(row)
            if explode_seams:
                # Emit independent corners per triangle just like split-normal / UV-atlas Hunyuan GLBs
                for iy in range(sub_grid):
                    for ix in range(sub_grid):
                        p00, uv00 = grid_verts[iy][ix]
                        p10, uv10 = grid_verts[iy][ix + 1]
                        p11, uv11 = grid_verts[iy + 1][ix + 1]
                        p01, uv01 = grid_verts[iy + 1][ix]
                        for pt, uv in (p00, uv00), (p10, uv10), (p11, uv11), (p00, uv00), (p11, uv11), (p01, uv01):
                            all_pos.extend(pt)
                            all_nrm.extend(n)
                            all_uv.extend(uv)
                            all_idx.append(base_v)
                            base_v += 1
            else:
                for iy in range(sub_grid + 1):
                    for ix in range(sub_grid + 1):
                        pt, uv = grid_verts[iy][ix]
                        all_pos.extend(pt)
                        all_nrm.extend(n)
                        all_uv.extend(uv)
                stride = sub_grid + 1
                for iy in range(sub_grid):
                    for ix in range(sub_grid):
                        i00 = base_v + iy * stride + ix
                        i10 = i00 + 1
                        i01 = i00 + stride
                        i11 = i01 + 1
                        all_idx.extend([i00, i10, i11, i00, i11, i01])
                base_v += stride * stride

    pos_arr = np.array(all_pos, dtype="<f4").reshape((-1, 3))
    pos_b = pos_arr.tobytes()
    nrm_b = np.array(all_nrm, dtype="<f4").tobytes()
    uv_b = np.array(all_uv, dtype="<f4").tobytes()
    idx_b = np.array(all_idx, dtype="<u2").tobytes()

    buf_png = io.BytesIO()
    Image.new("RGB", (32, 32), (180, 110, 80)).save(buf_png, format="PNG")
    img_b = buf_png.getvalue()

    blob = bytearray()
    offsets, lengths = [], []
    for ch in (pos_b, nrm_b, uv_b, idx_b, img_b):
        while len(blob) % 4 != 0:
            blob.append(0)
        offsets.append(len(blob))
        lengths.append(len(ch))
        blob.extend(ch)

    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "SeamedHumanoid", "mesh": 0}],
        "meshes": [{
            "name": "SeamedHumanoid",
            "primitives": [{
                "attributes": {"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2},
                "indices": 3,
                "material": 0,
                "mode": 4,
            }],
        }],
        "materials": [{"name": "Mat", "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
        "images": [{"bufferView": 4, "mimeType": "image/png"}],
        "textures": [{"source": 0}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": offsets[0], "byteLength": lengths[0], "target": 34962},
            {"buffer": 0, "byteOffset": offsets[1], "byteLength": lengths[1], "target": 34962},
            {"buffer": 0, "byteOffset": offsets[2], "byteLength": lengths[2], "target": 34962},
            {"buffer": 0, "byteOffset": offsets[3], "byteLength": lengths[3], "target": 34963},
            {"buffer": 0, "byteOffset": offsets[4], "byteLength": lengths[4]},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(pos_arr), "type": "VEC3",
             "min": pos_arr.min(axis=0).tolist(), "max": pos_arr.max(axis=0).tolist()},
            {"bufferView": 1, "componentType": 5126, "count": len(pos_arr), "type": "VEC3"},
            {"bufferView": 2, "componentType": 5126, "count": len(pos_arr), "type": "VEC2"},
            {"bufferView": 3, "componentType": 5123, "count": len(all_idx), "type": "SCALAR"},
        ],
        "buffers": [{"byteLength": len(blob)}],
    }
    j_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    while len(j_bytes) % 4 != 0:
        j_bytes += b" "
    while len(blob) % 4 != 0:
        blob.append(0)
    return (
        struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(j_bytes) + 8 + len(blob))
        + struct.pack("<II", len(j_bytes), 0x4E4F534A)
        + j_bytes
        + struct.pack("<II", len(blob), 0x004E4942)
        + bytes(blob)
    )


def _max_coincident_weight_l1_diff(glb_bytes: bytes) -> float:
    gltf_d, bin_b = glb.parse_glb(glb_bytes)
    prim = gltf_d["meshes"][0]["primitives"][0]
    pts = rigging_engine._read_accessor_array(gltf_d, bin_b, prim["attributes"]["POSITION"]).astype(np.float64)
    j = rigging_engine._read_accessor_array(gltf_d, bin_b, prim["attributes"]["JOINTS_0"]).astype(np.int64)
    w = rigging_engine._read_accessor_array(gltf_d, bin_b, prim["attributes"]["WEIGHTS_0"]).astype(np.float64)
    n_bones = len(gltf_d["skins"][0]["joints"])

    dense = np.zeros((len(pts), n_bones), dtype=np.float64)
    np.add.at(dense, (np.arange(len(pts))[:, None], j), w)

    q = np.round(pts * 1e4).astype(np.int64)
    _, inv, counts = np.unique(q, axis=0, return_inverse=True, return_counts=True)
    first = np.zeros((len(counts), n_bones), dtype=np.float64)
    first[inv] = dense
    return float(np.abs(dense - first[inv]).sum(axis=1).max())


def test_uv_seam_welding_geodesic_and_smooth():
    raw_seamed = _build_seamed_humanoid_glb(explode_seams=True)

    rigged, _ = rigging_engine.rig_humanoid_glb(raw_seamed, weight_mode="geodesic", bake_test_clips=True)
    assert _max_coincident_weight_l1_diff(rigged) < 1e-6

    geo_re, _ = rigging_engine.recompute_skin_weights_glb(rigged, method="geodesic", smooth_iterations=3)
    assert _max_coincident_weight_l1_diff(geo_re) < 1e-6

    smooth_re, _ = rigging_engine.recompute_skin_weights_glb(rigged, method="smooth_only", smooth_iterations=3)
    assert _max_coincident_weight_l1_diff(smooth_re) < 1e-6


def test_anatomical_torso_head_arm_separation():
    raw = _build_seamed_humanoid_glb(explode_seams=True)
    rigged, info = rigging_engine.rig_humanoid_glb(raw, weight_mode="geodesic", bone_naming="unity_humanoid")

    gltf_d, bin_b = glb.parse_glb(rigged)
    prim = gltf_d["meshes"][0]["primitives"][0]
    pts = rigging_engine._read_accessor_array(gltf_d, bin_b, prim["attributes"]["POSITION"]).astype(np.float64)
    j = rigging_engine._read_accessor_array(gltf_d, bin_b, prim["attributes"]["JOINTS_0"]).astype(np.int64)
    w = rigging_engine._read_accessor_array(gltf_d, bin_b, prim["attributes"]["WEIGHTS_0"]).astype(np.float64)
    bones = info["bones"]
    idx_by_name = {b["name"]: b["index"] for b in bones}

    dense = np.zeros((len(pts), len(bones)), dtype=np.float64)
    np.add.at(dense, (np.arange(len(pts))[:, None], j), w)

    # Torso bones (Hips + Spine + Chest) must own the torso vertices instead of zero weights
    torso_w = dense[:, idx_by_name["Hips"]] + dense[:, idx_by_name["Spine"]] + dense[:, idx_by_name["Chest"]]
    torso_mask = (np.abs(pts[:, 0]) <= 0.14) & (pts[:, 1] >= 0.95) & (pts[:, 1] <= 1.48)
    assert int((torso_w[torso_mask] > 0.5).sum()) >= int(torso_mask.sum() * 0.85)

    # Chest must NOT bleed onto the Head
    head_mask = pts[:, 1] >= 1.62
    chest_on_head = dense[head_mask, idx_by_name["Chest"]]
    assert float(chest_on_head.max()) < 0.15

    # LeftUpperArm must NOT grab core torso vertices
    core_mid_torso = (np.abs(pts[:, 0]) <= 0.11) & (pts[:, 1] >= 0.90) & (pts[:, 1] <= 1.38)
    l_arm_on_torso = dense[core_mid_torso, idx_by_name["LeftUpperArm"]]
    assert float(l_arm_on_torso.max()) < 0.15


def test_glb_buffer_compaction_across_repeated_edits():
    raw = _build_seamed_humanoid_glb(explode_seams=False)
    rigged, _ = rigging_engine.rig_humanoid_glb(raw, weight_mode="geodesic", bake_test_clips=True)
    base_size = len(rigged)

    cur = rigged
    for _ in range(3):
        cur, _ = rigging_engine.recompute_skin_weights_glb(cur, method="geodesic", smooth_iterations=2)
    assert len(cur) <= int(base_size * 1.15)


def test_transfer_skin_weights_preserves_clips_and_welds():
    raw_clean = _build_seamed_humanoid_glb(explode_seams=False)
    target_glb, tgt_info = rigging_engine.rig_humanoid_glb(
        raw_clean, weight_mode="capsule", bone_naming="unity_humanoid", bake_test_clips=True
    )
    tgt_insp = rigging_engine.inspect_rig_glb(target_glb)
    assert tgt_info["bone_count"] == 22

    # Source GLB has exploded corners + Mixamo convention names + different clip count
    raw_exploded = _build_seamed_humanoid_glb(explode_seams=True)
    source_glb, _ = rigging_engine.rig_humanoid_glb(
        raw_exploded, weight_mode="geodesic", bone_naming="mixamo", bake_test_clips=False
    )

    transferred, out_info = rigging_engine.transfer_skin_weights_glb(target_glb, source_glb)
    assert [a["name"] for a in out_info["animations"]] == list(tgt_info["animations"])
    assert len(out_info["animations"]) == 7
    assert out_info["primitive_vertex_counts"] == tgt_insp["primitive_vertex_counts"]
    assert _max_coincident_weight_l1_diff(transferred) < 1e-6


def test_overwrite_preserves_asset_id_and_lineage():
    app = FastAPI()
    app.include_router(rigging_routes.router)
    client = TestClient(app)

    buf = io.BytesIO()
    Image.new("RGB", (16, 16), (60, 120, 220)).save(buf, format="PNG")
    img_rec = store.create_from_bytes(
        buf.getvalue(),
        ext="png",
        kind="image",
        name="hero",
        source={"type": "upload", "filename": "hero.png"},
    )
    mesh_rec = store.create_from_bytes(
        _build_seamed_humanoid_glb(explode_seams=False),
        ext="glb",
        kind="mesh",
        name="hero_base",
        parents=[img_rec["id"]],
    )

    # First autorig creates a rigged variant
    r1 = client.post(
        "/api/rigging/autorig",
        json={"asset_id": mesh_rec["id"], "bake_test_clips": True, "overwrite": False},
    )
    assert r1.status_code == 200
    rig_id = r1.json()["asset"]["id"]
    assert rig_id != mesh_rec["id"]
    assert store.list_assets(kind="mesh")["total"] == 2

    # Re-rigging with overwrite=True replaces rig_id in place (still 2 meshes total)
    r2 = client.post(
        "/api/rigging/autorig",
        json={"asset_id": rig_id, "weight_mode": "geodesic", "bake_test_clips": True, "overwrite": True},
    )
    assert r2.status_code == 200
    assert r2.json()["asset"]["id"] == rig_id
    assert len(r2.json()["animations"]) == 7
    assert store.list_assets(kind="mesh")["total"] == 2

    # auto-weights with overwrite=True keeps rig_id AND all 7 animations AND input image lineage
    r3 = client.post(
        "/api/rigging/auto-weights",
        json={"asset_id": rig_id, "method": "geodesic", "overwrite": True},
    )
    assert r3.status_code == 200
    assert r3.json()["asset"]["id"] == rig_id
    assert len(r3.json()["animations"]) == 7
    assert store.list_assets(kind="mesh")["total"] == 2
    rec = store.get(rig_id)
    assert rec["meta"]["input_image_name"] == "hero.png"
    assert rec["meta"]["input_image_id"] == img_rec["id"]
