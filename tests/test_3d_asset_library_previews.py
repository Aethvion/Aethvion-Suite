"""
Tests for 3D Model Preview Icons, Rich Metadata Extraction, Multi-hop Lineage,
Search & Structured Filtering, Thumbnail Caching API, and Custom Output Naming.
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
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from core.assets import asset_routes, store
from core.interfaces.dashboard import rigging_routes, three_d_routes
from core.modelhub import hub, registry
from core.threed import game_profiles, rigging_engine
from core.threed.mesh_thumbnail import (
    inspect_mesh_metadata,
    render_fallback_mesh_icon,
    render_glb_thumbnail,
)


@pytest.fixture(autouse=True)
def isolated_assets(tmp_path, monkeypatch):
    """Isolate asset store, thumbnails, profiles, and endpoints per test."""
    assets_root = tmp_path / "assets"
    monkeypatch.setattr(store, "ASSETS_ROOT", assets_root)
    monkeypatch.setattr(store, "_FILES_DIR", assets_root / "files")
    monkeypatch.setattr(store, "_META_DIR", assets_root / "meta")
    monkeypatch.setattr(store, "_cache", None)
    monkeypatch.setattr(game_profiles, "CUSTOM_PROFILES_PATH", tmp_path / "game_asset_profiles.json")
    monkeypatch.setattr(rigging_routes, "LOCAL_MODELS_3D", tmp_path / "localmodels_3d")
    monkeypatch.setattr(registry, "ENDPOINTS_DIR", tmp_path / "endpoints")
    yield tmp_path


def _mk_png_bytes(rgb: tuple[int, int, int] = (210, 110, 60), size: tuple[int, int] = (64, 64)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, rgb).save(buf, format="PNG")
    return buf.getvalue()


def _build_test_humanoid_glb(*, textured: bool = True) -> bytes:
    """Create a valid humanoid box-mesh GLB suitable for rigging and software thumbnailing."""
    parts = [
        ((0.36, 0.65, 0.22), (0.0, 1.18, 0.0)),   # torso
        ((0.22, 0.24, 0.22), (0.0, 1.66, 0.0)),   # head
        ((0.55, 0.14, 0.14), (0.45, 1.38, 0.0)),  # left arm
        ((0.55, 0.14, 0.14), (-0.45, 1.38, 0.0)), # right arm
        ((0.16, 0.85, 0.18), (0.14, 0.43, 0.0)),  # left leg
        ((0.16, 0.85, 0.18), (-0.14, 0.43, 0.0)), # right leg
    ]
    normals_and_corners = [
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

    chunks = [pos_b, nrm_b, uv_b, idx_b]
    if textured:
        img_albedo = _mk_png_bytes((210, 95, 55))
        img_mr = _mk_png_bytes((255, 110, 200))
        chunks.extend([img_albedo, img_mr])

    blob = bytearray()
    offsets, lengths = [], []
    for ch in chunks:
        while len(blob) % 4 != 0:
            blob.append(0)
        offsets.append(len(blob))
        lengths.append(len(ch))
        blob.extend(ch)

    bmin = pos_arr.min(axis=0).tolist()
    bmax = pos_arr.max(axis=0).tolist()
    n_verts = len(pos_arr)

    attrs = {"POSITION": 0, "NORMAL": 1}
    if textured:
        attrs["TEXCOORD_0"] = 2

    gltf: dict = {
        "asset": {"version": "2.0", "generator": "Aethvion test"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "Humanoid", "mesh": 0}],
        "meshes": [{
            "name": "Humanoid",
            "primitives": [{
                "attributes": attrs,
                "indices": 3,
                "material": 0,
                "mode": 4,
            }],
        }],
        "bufferViews": [
            {"buffer": 0, "byteOffset": offsets[0], "byteLength": lengths[0], "target": 34962},
            {"buffer": 0, "byteOffset": offsets[1], "byteLength": lengths[1], "target": 34962},
            {"buffer": 0, "byteOffset": offsets[2], "byteLength": lengths[2], "target": 34962},
            {"buffer": 0, "byteOffset": offsets[3], "byteLength": lengths[3], "target": 34963},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": n_verts, "type": "VEC3", "min": bmin, "max": bmax},
            {"bufferView": 1, "componentType": 5126, "count": n_verts, "type": "VEC3"},
            {"bufferView": 2, "componentType": 5126, "count": n_verts, "type": "VEC2"},
            {"bufferView": 3, "componentType": 5123, "count": len(all_idx), "type": "SCALAR"},
        ],
        "buffers": [{"byteLength": len(blob)}],
    }
    if textured:
        gltf["bufferViews"].extend([
            {"buffer": 0, "byteOffset": offsets[4], "byteLength": lengths[4]},
            {"buffer": 0, "byteOffset": offsets[5], "byteLength": lengths[5]},
        ])
        gltf["images"] = [
            {"bufferView": 4, "mimeType": "image/png"},
            {"bufferView": 5, "mimeType": "image/png"},
        ]
        gltf["textures"] = [{"source": 0}, {"source": 1}]
        gltf["materials"] = [{
            "name": "PBRMat",
            "pbrMetallicRoughness": {
                "baseColorTexture": {"index": 0},
                "metallicRoughnessTexture": {"index": 1},
            },
        }]
    else:
        gltf["materials"] = [{"name": "PlainMat", "pbrMetallicRoughness": {"baseColorFactor": [0.7, 0.72, 0.78, 1.0]}}]

    j_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    while len(j_bytes) % 4 != 0:
        j_bytes += b" "
    while len(blob) % 4 != 0:
        blob.append(0)
    total_len = 12 + 8 + len(j_bytes) + 8 + len(blob)
    return (
        struct.pack("<III", 0x46546C67, 2, total_len)
        + struct.pack("<II", len(j_bytes), 0x4E4F534A)
        + j_bytes
        + struct.pack("<II", len(blob), 0x004E4942)
        + bytes(blob)
    )


def _make_client() -> TestClient:
    app = FastAPI()
    app.include_router(asset_routes.router)
    app.include_router(three_d_routes.router)
    app.include_router(rigging_routes.router)
    return TestClient(app)


# 1. Software GLB thumbnail rendering & fallback badge icon

def test_software_glb_thumbnail_rendering_and_fallback():
    tex_glb = _build_test_humanoid_glb(textured=True)
    plain_glb = _build_test_humanoid_glb(textured=False)

    tex_png = render_glb_thumbnail(tex_glb, size=256)
    plain_png = render_glb_thumbnail(plain_glb, size=256)
    fallback_png = render_fallback_mesh_icon("fbx", size=256)

    for png in (tex_png, plain_png, fallback_png):
        assert png[:8] == b"\x89PNG\r\n\x1a\n"
        im = Image.open(io.BytesIO(png))
        assert im.size == (256, 256)
        arr = np.asarray(im)
        assert float(arr.std()) > 5.0

    # Textured render samples warm albedo baseColorTexture (R > B on rendered model pixels)
    tex_arr = np.asarray(Image.open(io.BytesIO(tex_png)).convert("RGB"))
    warm_mask = (tex_arr[:, :, 0].astype(int) - tex_arr[:, :, 2].astype(int)) > 25
    assert int(warm_mask.sum()) > 100


# 2. Rich metadata extraction & multi-hop input_image_name lineage

def test_mesh_metadata_and_multihop_input_image_lineage():
    img_rec = store.create_from_bytes(
        _mk_png_bytes((90, 160, 220)),
        ext="png",
        kind="image",
        name="hero_concept",
        source={"type": "upload", "filename": "hero_concept.png"},
    )

    raw_glb = _build_test_humanoid_glb(textured=True)
    raw_rec = store.create_from_bytes(
        raw_glb,
        ext="glb",
        kind="mesh",
        name="hero_concept_hunyuan3d",
        parents=[img_rec["id"]],
        source={"type": "modelhub", "endpoint": "hunyuan3d"},
        meta={"model": "hunyuan3d"},
    )
    assert raw_rec["meta"]["input_image_name"] == "hero_concept.png"
    assert raw_rec["meta"]["input_image_id"] == img_rec["id"]
    assert raw_rec["meta"]["mesh_info"]["textured"] is True
    assert raw_rec["meta"]["mesh_info"]["has_pbr"] is True
    assert raw_rec["meta"]["mesh_info"]["rigged"] is False
    assert raw_rec["meta"]["mesh_info"]["triangles"] > 0
    assert store.thumb_path(raw_rec["id"]).exists()

    rigged_glb, _ = rigging_engine.rig_humanoid_glb(raw_glb, bone_naming="unity_humanoid", bake_test_clips=True)
    rig_rec = store.create_from_bytes(
        rigged_glb,
        ext="glb",
        kind="mesh",
        name="hero_concept_rigged",
        parents=[raw_rec["id"]],
        tags=["rigged", "animated"],
        source={"type": "rigging"},
    )
    # 2-hop parent traversal recovers the original image filename and ID
    assert rig_rec["meta"]["input_image_name"] == "hero_concept.png"
    assert rig_rec["meta"]["input_image_id"] == img_rec["id"]
    assert rig_rec["meta"]["mesh_info"]["rigged"] is True
    assert rig_rec["meta"]["mesh_info"]["bone_count"] == 22
    assert rig_rec["meta"]["mesh_info"]["animated"] is True
    assert rig_rec["meta"]["mesh_info"]["animation_count"] >= 1

    # Tiny dummy GLB header must never crash metadata extraction or asset creation
    dummy_meta = inspect_mesh_metadata(b"glTF\x02\x00\x00\x00", ext="glb")
    assert dummy_meta["format"].lower() == "glb"
    dummy_rec = store.create_from_bytes(b"glTF\x02\x00\x00\x00", ext="glb", kind="mesh", name="dummy_mesh")
    assert dummy_rec["id"].startswith("ast_")


# 3. Structured filters & expanded search on store and API routes

def test_structured_filters_and_search_assets_and_3d_history():
    client = _make_client()

    plain_glb = _build_test_humanoid_glb(textured=False)
    tex_glb = _build_test_humanoid_glb(textured=True)
    rig_glb, _ = rigging_engine.rig_humanoid_glb(tex_glb, bone_naming="unity_humanoid", bake_test_clips=True)

    warrior_img = store.create_from_bytes(
        _mk_png_bytes((50, 200, 120)),
        ext="png",
        kind="image",
        name="warrior_ref",
        source={"type": "upload", "filename": "warrior_ref.png"},
    )
    rec_plain = store.create_from_bytes(plain_glb, ext="glb", kind="mesh", name="untextured_blockout")
    rec_tex = store.create_from_bytes(
        tex_glb, ext="glb", kind="mesh", name="warrior_mesh", parents=[warrior_img["id"]]
    )
    rec_rig = store.create_from_bytes(
        rig_glb, ext="glb", kind="mesh", name="paladin_rig", tags=["rigged", "animated"]
    )
    rec_game = store.create_from_bytes(
        rig_glb,
        ext="glb",
        kind="mesh",
        name="paladin_unity",
        tags=["game-ready"],
        meta={"profile_id": "unity_urp_character"},
    )

    # Store-level filters
    tex_items = store.list_assets(kind="mesh", textured=True)["assets"]
    assert {a["id"] for a in tex_items} == {rec_tex["id"], rec_rig["id"], rec_game["id"]}

    untex_items = store.list_assets(kind="mesh", textured=False)["assets"]
    assert [a["id"] for a in untex_items] == [rec_plain["id"]]

    rig_items = store.list_assets(kind="mesh", rigged=True)["assets"]
    assert {a["id"] for a in rig_items} == {rec_rig["id"], rec_game["id"]}

    game_items = store.list_assets(kind="mesh", game_ready=True)["assets"]
    assert [a["id"] for a in game_items] == [rec_game["id"]]

    by_input_name = store.list_assets(kind="mesh", query="warrior_ref")["assets"]
    assert [a["id"] for a in by_input_name] == [rec_tex["id"]]

    by_state_kw = store.list_assets(kind="mesh", query="rigged")["assets"]
    assert {a["id"] for a in by_state_kw} == {rec_rig["id"], rec_game["id"]}

    # HTTP GET /api/assets
    r_assets = client.get("/api/assets", params={"kind": "mesh", "game_ready": "true"})
    assert r_assets.status_code == 200
    assert r_assets.json()["total"] == 1
    assert r_assets.json()["assets"][0]["id"] == rec_game["id"]
    assert "/thumbnail" in r_assets.json()["assets"][0]["thumbnail_url"]

    # HTTP GET /api/3d/history
    r_hist = client.get("/api/3d/history", params={"textured": "true", "q": "warrior_ref"})
    assert r_hist.status_code == 200
    hist_assets = r_hist.json()["assets"]
    assert len(hist_assets) == 1
    assert hist_assets[0]["asset_id"] == rec_tex["id"]
    assert hist_assets[0]["meta"]["input_image_name"] == "warrior_ref.png"


# 4. GET / POST thumbnail cache lifecycle & delete cleanup

def test_thumbnail_get_post_cache_and_delete_cleanup():
    client = _make_client()

    mesh_rec = store.create_from_bytes(
        _build_test_humanoid_glb(textured=True),
        ext="glb",
        kind="mesh",
        name="cache_test_model",
    )
    aid = mesh_rec["id"]
    tpath = store.thumb_path(aid)
    assert tpath.exists()

    # Delete cached icon to exercise lazy GET regeneration
    tpath.unlink()
    assert not tpath.exists()

    r_get = client.get(f"/api/assets/{aid}/thumbnail")
    assert r_get.status_code == 200
    assert r_get.headers["content-type"].startswith("image/png")
    assert r_get.content[:8] == b"\x89PNG\r\n\x1a\n"
    assert tpath.exists()

    # Non-GLB fallback icon generation
    fbx_rec = store.create_from_bytes(b"Kaydara FBX dummy", ext="fbx", kind="mesh", name="fbx_prop")
    r_fbx = client.get(f"/api/assets/{fbx_rec['id']}/thumbnail")
    assert r_fbx.status_code == 200
    assert r_fbx.content[:8] == b"\x89PNG\r\n\x1a\n"

    # Upload WebGL icon via POST /thumbnail
    snap_png = _mk_png_bytes((25, 195, 240), size=(128, 128))
    b64 = base64.b64encode(snap_png).decode("ascii")
    r_post = client.post(
        f"/api/assets/{aid}/thumbnail",
        json={"image_base64": b64, "source": "webgl"},
    )
    assert r_post.status_code == 200
    payload = r_post.json()
    assert payload["ok"] is True
    assert payload["asset"]["meta"]["thumb_source"] == "webgl"
    assert payload["asset"]["meta"]["thumb_version"] >= 1
    assert "?v=" in payload["thumbnail_url"]

    # Subsequent GET serves updated 256x256 WebGL snapshot
    r_get2 = client.get(f"/api/assets/{aid}/thumbnail")
    im2 = Image.open(io.BytesIO(r_get2.content))
    assert im2.size == (256, 256)
    center_px = im2.convert("RGB").getpixel((128, 128))
    assert abs(center_px[0] - 25) < 5 and abs(center_px[2] - 240) < 5

    # Delete asset removes both file and cached thumbnail
    r_del = client.delete(f"/api/assets/{aid}")
    assert r_del.status_code == 200
    assert not tpath.exists()


# 5. Custom output_name, PATCH rename, and ModelHub auto-naming

def test_custom_output_name_patch_rename_and_hub_autoname():
    client = _make_client()

    img = store.create_from_bytes(
        _mk_png_bytes((200, 170, 90)),
        ext="png",
        kind="image",
        name="mecha_concept",
        source={"type": "upload", "filename": "mecha_concept.png"},
    )
    raw_glb = _build_test_humanoid_glb(textured=True)
    mesh = store.create_from_bytes(
        raw_glb,
        ext="glb",
        kind="mesh",
        name="mecha_base",
        parents=[img["id"]],
    )

    # PATCH rename + meta merge
    r_patch = client.patch(
        f"/api/assets/{mesh['id']}",
        json={"name": "mecha_renamed", "meta": {"notes": "custom label"}},
    )
    assert r_patch.status_code == 200
    patched = r_patch.json()["asset"]
    assert patched["name"] == "mecha_renamed"
    assert patched["meta"]["notes"] == "custom label"
    assert patched["meta"]["input_image_name"] == "mecha_concept.png"

    # Rigging route honors explicit output_name and preserves parent image lineage
    r_rig = client.post(
        "/api/rigging/autorig",
        json={
            "asset_id": mesh["id"],
            "output_name": "paladin_rigged_final",
            "bake_test_clips": True,
        },
    )
    assert r_rig.status_code == 200
    rig_res = r_rig.json()
    assert rig_res["ok"] is True
    assert rig_res["asset"]["name"] == "paladin_rigged_final"
    assert "/thumbnail" in rig_res["asset"]["thumbnail_url"]
    rig_rec = store.get(rig_res["asset"]["id"])
    assert rig_rec["meta"]["input_image_name"] == "mecha_concept.png"
    assert rig_rec["meta"]["mesh_info"]["rigged"] is True

    # Apply profile route honors explicit output_name and records profile_id
    r_prof = client.post(
        "/api/rigging/apply-profile",
        json={
            "asset_id": rig_res["asset"]["id"],
            "profile_id": "unity_urp_character",
            "output_name": "paladin_unity_ready",
            "pack_textures": True,
        },
    )
    assert r_prof.status_code == 200
    prof_res = r_prof.json()
    assert prof_res["ok"] is True
    assert prof_res["asset"]["name"] == "paladin_unity_ready"
    prof_rec = store.get(prof_res["asset"]["id"])
    assert prof_rec["meta"]["mesh_info"]["game_ready"] is True
    assert prof_rec["meta"]["mesh_info"]["profile_id"] == "unity_urp_character"
    assert prof_rec["meta"]["input_image_name"] == "mecha_concept.png"

    # hub._resolve_input_image_meta extracts (name, id) cleanly
    img_name, img_id = hub._resolve_input_image_meta(img["id"], [img["id"]])
    assert img_id == img["id"]
    assert img_name == "mecha_concept.png"
    img_name2, img_id2 = hub._resolve_input_image_meta("data:image/png;base64,AAAA", [img["id"]])
    assert img_id2 == img["id"]
    assert img_name2 == "mecha_concept.png"
