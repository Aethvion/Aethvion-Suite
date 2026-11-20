"""
core/interfaces/dashboard/rigging_routes.py
API routes for Game-Ready 3D Asset Profiles, Humanoid & AI Auto-Rigging,
skeleton/animation inspection, and Blender/UniRig integration.
"""
from __future__ import annotations

import asyncio
import base64
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

import httpx
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from core.assets import store
from core.threed import (
    BONE_CONVENTIONS,
    bake_vmd_into_glb,
    build_custom_bone_specs,
    delete_custom_profile,
    estimate_humanoid_landmarks,
    find_blender_executable,
    get_profile,
    inspect_rig_glb,
    list_profiles,
    parse_vmd,
    process_game_ready_asset,
    recompute_skin_weights_glb,
    retarget_vmd_to_skeleton,
    rig_humanoid_glb,
    save_custom_profile,
    transfer_skin_weights_glb,
    update_skin_weights_glb,
)
from core.threed.rigging_engine import build_bone_specs
from core.utils import get_logger
from core.utils.paths import LOCAL_MODELS_3D

logger = get_logger(__name__)

router = APIRouter(prefix="/api/rigging", tags=["rigging"])
_BLENDER_AUTORIG_SCRIPT = Path(__file__).resolve().parents[2] / "threed" / "blender_scripts" / "blender_autorig.py"


class MeshPayloadRequest(BaseModel):
    asset_id: Optional[str] = None
    mesh_base64: Optional[str] = None
    name: Optional[str] = None


class AutoRigRequest(MeshPayloadRequest):
    engine: str = "humanoid_fast"  # humanoid_fast | blender_heat | unirig
    bone_naming: str = "unity_humanoid"  # unity_humanoid | mixamo | unreal_mannequin
    landmarks: Optional[Dict[str, List[float]]] = None
    custom_bones: Optional[List[Dict[str, Any]]] = None
    weight_mode: str = "geodesic"  # geodesic | capsule
    falloff: float = 4.0
    auto_ground: bool = True
    bake_test_clips: bool = True
    export_fbx: bool = False
    smooth_iterations: int = 2
    output_name: Optional[str] = None
    overwrite: bool = False
    tags: Optional[List[str]] = None


class AutoWeightsRequest(MeshPayloadRequest):
    method: str = "geodesic"  # geodesic | capsule | smooth_only | blender_heat
    smooth_iterations: int = 3
    falloff: float = 4.0
    output_name: Optional[str] = None
    overwrite: bool = False
    tags: Optional[List[str]] = None


class SaveWeightsRequest(MeshPayloadRequest):
    primitives: List[Dict[str, Any]]
    output_name: Optional[str] = None
    overwrite: bool = False
    tags: Optional[List[str]] = None


class LoadVmdRequest(MeshPayloadRequest):
    vmd_base64: str
    clip_name: Optional[str] = None
    flip_z: bool = False
    bake_into_glb: bool = False
    output_name: Optional[str] = None
    overwrite: bool = False
    tags: Optional[List[str]] = None


class ApplyProfileRequest(MeshPayloadRequest):
    profile_id: str = "unity_urp_character"
    generate_lods: bool = False
    export_fbx: bool = False
    pack_textures: bool = True
    output_name: Optional[str] = None
    tags: Optional[List[str]] = None


class CustomProfileRequest(BaseModel):
    id: Optional[str] = None
    name: str
    engine: str = "custom"
    asset_class: str = "character"
    description: str = ""
    target_height_m: float = 1.75
    fbx_scale: float = 1.0
    pivot: str = "bottom_center"
    forward_axis: str = "+Z"
    max_triangles: int = 35000
    lod_ratios: List[float] = [1.0, 0.5, 0.25]
    texture_size: int = 2048
    pbr_packing: str = "gltf_orm"
    normal_format: str = "opengl"
    export_formats: List[str] = ["glb"]
    bone_naming: str = "unity_humanoid"
    require_uvs: bool = True
    require_textures: bool = True
    generation_defaults: Dict[str, Any] = {}
    allow_override: bool = False


def _load_mesh_input(req: MeshPayloadRequest) -> tuple[bytes, Optional[str], str]:
    """Resolve raw GLB bytes, optional source asset_id, and base name from request."""
    if req.asset_id:
        rec = store.get(req.asset_id)
        if not rec:
            raise HTTPException(404, f"Asset {req.asset_id!r} not found")
        p = Path(rec.get("path", ""))
        if not p.is_file():
            raise HTTPException(404, f"Asset file missing on disk for {req.asset_id!r}")
        name = req.name or rec.get("name") or p.stem
        return p.read_bytes(), rec["id"], name

    if req.mesh_base64:
        b64 = req.mesh_base64
        if "," in b64:
            b64 = b64.split(",", 1)[1]
        try:
            data = base64.b64decode(b64)
        except Exception as exc:
            raise HTTPException(400, f"Invalid base64 mesh payload: {exc}") from exc
        if len(data) < 20:
            raise HTTPException(400, "Uploaded mesh payload is empty or invalid GLB")
        return data, None, (req.name or "uploaded_mesh")

    raise HTTPException(400, "Either asset_id or mesh_base64 is required")


def _blender_autorig_glb(
    glb_bytes: bytes,
    landmarks: Optional[dict[str, list[float]]],
    *,
    custom_bones: Optional[list[dict[str, Any]]] = None,
    bone_naming: str,
    bake_test_clips: bool,
    export_fbx: bool,
    auto_ground: bool = True,
) -> tuple[bytes, Optional[bytes], dict[str, Any]]:
    blender_exe = find_blender_executable()
    if blender_exe is None:
        raise HTTPException(400, "Blender executable not found on this machine.")
    if not _BLENDER_AUTORIG_SCRIPT.is_file():
        raise HTTPException(500, "Blender auto-rig script is missing.")

    if custom_bones:
        specs = build_custom_bone_specs(custom_bones)
    else:
        specs = build_bone_specs(landmarks or {}, bone_naming=bone_naming)
    flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    with tempfile.TemporaryDirectory(prefix="aethvion_autorig_") as tmpdir:
        tmp = Path(tmpdir)
        in_p = tmp / "input.glb"
        out_p = tmp / "rigged.glb"
        fbx_p = tmp / "rigged.fbx"
        cfg_p = tmp / "config.json"
        sum_p = tmp / "summary.json"
        in_p.write_bytes(glb_bytes)
        cfg_p.write_text(
            json.dumps({
                "input_glb": str(in_p),
                "output_glb": str(out_p),
                "output_fbx": str(fbx_p) if export_fbx else "",
                "summary_path": str(sum_p),
                "bones": specs,
                "bake_test_clips": bool(bake_test_clips),
                "auto_ground": bool(auto_ground),
            }),
            encoding="utf-8",
        )
        proc = subprocess.run(
            [str(blender_exe), "--background", "--factory-startup", "--python", str(_BLENDER_AUTORIG_SCRIPT), "--", str(cfg_p)],
            capture_output=True,
            text=True,
            timeout=300,
            creationflags=flags,
        )
        if proc.returncode != 0 or not out_p.is_file():
            tail = (proc.stderr or proc.stdout or "").strip()[-600:]
            raise HTTPException(500, f"Blender auto-rigging failed: {tail}")
        fbx_bytes = fbx_p.read_bytes() if (export_fbx and fbx_p.is_file()) else None
        summary = json.loads(sum_p.read_text(encoding="utf-8")) if sum_p.is_file() else {}
        return out_p.read_bytes(), fbx_bytes, summary


def _save_or_replace_rig_asset(
    data: bytes,
    *,
    overwrite: bool,
    parent_id: Optional[str],
    default_name: str,
    custom_name: Optional[str],
    source: dict[str, Any],
    tags: list[str],
    meta: Optional[dict[str, Any]] = None,
) -> dict:
    clean_custom = (custom_name or "").strip()
    if overwrite and parent_id and store.get(parent_id):
        rec = store.replace_bytes(
            parent_id,
            data,
            name=clean_custom or None,
            source=source,
            tags=tags,
            meta=meta,
        )
        if rec is not None:
            return rec
    return store.create_from_bytes(
        data,
        ext="glb",
        kind="mesh",
        name=clean_custom or default_name,
        source=source,
        parents=[parent_id] if parent_id else [],
        tags=tags,
        meta=meta,
    )


def _bones_info_to_specs(bones_raw: list[dict[str, Any]]) -> list[dict[str, Any]]:
    name_by_idx = {int(b["index"]): b["name"] for b in bones_raw}
    return [
        {
            "id": b["name"],
            "canonical": b.get("canonical"),
            "name": b["name"],
            "parent": name_by_idx.get(int(b.get("parent_index", -1))),
            "head": b["head"],
            "tail": b["tail"],
        }
        for b in bones_raw
    ]


@router.get("/status")
async def rigging_status():
    """Return availability of built-in Humanoid Auto-Rigger, local Blender, and UniRig."""
    from core.interfaces.dashboard import three_d_routes  # noqa: PLC0415

    blender = find_blender_executable()
    unirig_dir = LOCAL_MODELS_3D / "unirig"
    unirig_installed = (unirig_dir / ".install_complete").exists() and (unirig_dir / "venv").exists()
    unirig_proc = three_d_routes._WORKER_PROCESS.get("unirig")
    unirig_running = bool(unirig_proc and unirig_proc.poll() is None)

    return {
        "builtin_ready": True,
        "blender_available": blender is not None,
        "blender_path": str(blender) if blender else None,
        "unirig_installed": unirig_installed,
        "unirig_running": unirig_running,
        "bone_conventions": list(BONE_CONVENTIONS.keys()),
    }


@router.get("/profiles")
async def get_game_profiles():
    """Return all built-in + custom Game-Ready Asset Profiles."""
    return {"profiles": list_profiles()}


@router.post("/profiles")
async def create_or_update_profile(req: CustomProfileRequest):
    """Save or update a custom Game-Ready Asset Profile."""
    try:
        saved = save_custom_profile(req.model_dump())
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return {"ok": True, "profile": saved, "profiles": list_profiles()}


@router.delete("/profiles/{profile_id}")
async def remove_custom_profile(profile_id: str):
    """Delete a custom Game-Ready Asset Profile."""
    deleted = delete_custom_profile(profile_id)
    if not deleted:
        raise HTTPException(404, f"Custom profile {profile_id!r} not found (built-in profiles cannot be deleted).")
    return {"ok": True, "profiles": list_profiles()}


@router.post("/inspect")
async def inspect_mesh_and_rig(req: MeshPayloadRequest):
    """Inspect skeleton hierarchy, animation clips, and estimated humanoid landmarks."""
    glb_bytes, asset_id, name = _load_mesh_input(req)
    rig_info = await asyncio.to_thread(inspect_rig_glb, glb_bytes)
    lm_info = await asyncio.to_thread(estimate_humanoid_landmarks, glb_bytes)
    return {
        "ok": True,
        "asset_id": asset_id,
        "name": name,
        **rig_info,
        "landmarks": lm_info["landmarks"],
        "bounds": lm_info["bounds"],
    }


@router.post("/landmarks")
async def estimate_landmarks_endpoint(req: MeshPayloadRequest):
    """Estimate/reset 18 symmetric humanoid landmark positions for a mesh."""
    glb_bytes, asset_id, name = _load_mesh_input(req)
    est = await asyncio.to_thread(estimate_humanoid_landmarks, glb_bytes)
    return {"ok": True, "asset_id": asset_id, "name": name, **est}


@router.post("/autorig")
async def autorig_mesh(req: AutoRigRequest):
    """Auto-rig a 3D mesh via built-in Humanoid Fast, Blender Bone Heat, or UniRig AI."""
    glb_bytes, parent_id, base_name = _load_mesh_input(req)
    engine = str(req.engine or "humanoid_fast").strip().lower()
    bone_naming = req.bone_naming if req.bone_naming in BONE_CONVENTIONS else "unity_humanoid"

    fbx_bytes: Optional[bytes] = None
    extra_meta: dict[str, Any] = {"rig_engine": engine, "bone_naming": bone_naming}

    if engine == "unirig":
        from core.interfaces.dashboard import three_d_routes  # noqa: PLC0415

        await asyncio.to_thread(three_d_routes._evict_other_heavy_workers, "unirig")
        port, err = await three_d_routes.get_or_start_worker("unirig")
        if err:
            raise HTTPException(503, f"UniRig worker error: {err}")
        payload = {"mesh_base64": base64.b64encode(glb_bytes).decode(), "output_format": "glb"}
        async with httpx.AsyncClient(timeout=600.0) as client:
            resp = await client.post(f"http://127.0.0.1:{port}/rig", json=payload)
            if resp.status_code != 200:
                raise HTTPException(502, f"UniRig HTTP {resp.status_code}")
            res = resp.json()
            if not res.get("success") or not res.get("glb_base64"):
                raise HTTPException(500, res.get("error") or "UniRig failed to rig mesh")
            rigged_bytes = base64.b64decode(res["glb_base64"])
    elif engine == "blender_heat":
        base_rigged, rinfo = await asyncio.to_thread(
            rig_humanoid_glb,
            glb_bytes,
            req.landmarks,
            custom_bones=req.custom_bones,
            bone_naming=bone_naming,
            bake_test_clips=req.bake_test_clips,
            smooth_iterations=0,
            weight_mode="capsule",
            falloff=float(req.falloff or 4.5),
            auto_ground=bool(req.auto_ground),
        )
        specs_for_bl = _bones_info_to_specs(rinfo["bones"])
        bl_bytes, fbx_bytes, bsum = await asyncio.to_thread(
            _blender_autorig_glb,
            base_rigged,
            rinfo["landmarks"],
            custom_bones=specs_for_bl,
            bone_naming=bone_naming,
            bake_test_clips=False,
            export_fbx=req.export_fbx,
            auto_ground=False,
        )
        rigged_bytes, _ = await asyncio.to_thread(transfer_skin_weights_glb, base_rigged, bl_bytes)
        extra_meta.update({"landmarks": rinfo["landmarks"], **bsum})
    else:
        rigged_bytes, rinfo = await asyncio.to_thread(
            rig_humanoid_glb,
            glb_bytes,
            req.landmarks,
            custom_bones=req.custom_bones,
            bone_naming=bone_naming,
            bake_test_clips=req.bake_test_clips,
            smooth_iterations=max(0, min(6, int(req.smooth_iterations or 2))),
            weight_mode=str(req.weight_mode or "geodesic"),
            falloff=float(req.falloff or 4.0),
            auto_ground=bool(req.auto_ground),
        )
        extra_meta.update({"landmarks": rinfo["landmarks"]})

    inspect_info = await asyncio.to_thread(inspect_rig_glb, rigged_bytes)
    stem = Path(base_name).stem or "character"
    if stem.endswith("_rigged"):
        stem = stem[:-7]
    default_name = f"{stem}_rigged"
    rec = _save_or_replace_rig_asset(
        rigged_bytes,
        overwrite=bool(req.overwrite),
        parent_id=parent_id,
        default_name=default_name,
        custom_name=req.output_name,
        source={"type": "rigging_studio", "engine": engine, "bone_naming": bone_naming},
        tags=sorted(set(["rigged", "animated" if inspect_info["animations"] else "skeleton", engine] + list(req.tags or []))),
        meta=extra_meta,
    )
    ref = store.asset_ref(rec)

    fbx_ref = None
    if fbx_bytes:
        fbx_name = (req.output_name or "").strip() or default_name
        f_rec = store.create_from_bytes(
            fbx_bytes,
            ext="fbx",
            kind="mesh",
            name=fbx_name,
            source={"type": "rigging_studio", "engine": engine, "bone_naming": bone_naming},
            parents=[rec["id"]],
            tags=["rigged", "fbx", engine],
        )
        fbx_ref = store.asset_ref(f_rec)

    return {
        "ok": True,
        "asset": ref,
        "fbx_asset": fbx_ref,
        **inspect_info,
    }


@router.post("/auto-weights")
async def auto_weight_mesh(req: AutoWeightsRequest):
    """Recompute or smooth skin weights on an already-rigged GLB without rebuilding skeleton."""
    glb_bytes, parent_id, base_name = _load_mesh_input(req)
    method = str(req.method or "geodesic").strip().lower()
    stem = Path(base_name).stem or "character"
    for suffix in ("_weighted", "_painted"):
        if stem.endswith(suffix):
            stem = stem[: -len(suffix)]

    if method == "blender_heat":
        insp = await asyncio.to_thread(inspect_rig_glb, glb_bytes)
        if not insp.get("has_rig"):
            raise HTTPException(400, "Target mesh must be rigged before computing Blender weights.")
        bone_specs_from_rig = _bones_info_to_specs(insp["bones"])
        bl_bytes, _fbx, _bsum = await asyncio.to_thread(
            _blender_autorig_glb,
            glb_bytes,
            None,
            custom_bones=bone_specs_from_rig,
            bone_naming="unity_humanoid",
            bake_test_clips=False,
            export_fbx=False,
            auto_ground=False,
        )
        # Transfer Blender Heat weights back onto original GLB so all clips & clean verts stay intact
        weighted_bytes, inspect_info = await asyncio.to_thread(
            transfer_skin_weights_glb,
            glb_bytes,
            bl_bytes,
        )
    else:
        try:
            weighted_bytes, inspect_info = await asyncio.to_thread(
                recompute_skin_weights_glb,
                glb_bytes,
                method=method,
                smooth_iterations=max(0, min(8, int(req.smooth_iterations or 3))),
                falloff=float(req.falloff or 4.0),
            )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    tags = {"rigged", "weighted", method}
    if inspect_info.get("animations"):
        tags.add("animated")
    tags.update(req.tags or [])
    rec = _save_or_replace_rig_asset(
        weighted_bytes,
        overwrite=bool(req.overwrite),
        parent_id=parent_id,
        default_name=f"{stem}_weighted",
        custom_name=req.output_name,
        source={"type": "rigging_studio", "action": "auto_weights", "method": method},
        tags=sorted(tags),
    )
    return {
        "ok": True,
        "asset": store.asset_ref(rec),
        **inspect_info,
    }


@router.post("/save-weights")
async def save_painted_weights(req: SaveWeightsRequest):
    """Save interactively painted JOINTS_0 / WEIGHTS_0 weight buffers into a new or updated GLB."""
    glb_bytes, parent_id, base_name = _load_mesh_input(req)
    stem = Path(base_name).stem or "character"
    for suffix in ("_painted", "_weighted"):
        if stem.endswith(suffix):
            stem = stem[: -len(suffix)]

    try:
        painted_bytes, inspect_info = await asyncio.to_thread(
            update_skin_weights_glb,
            glb_bytes,
            req.primitives,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    tags = {"rigged", "weight-painted"}
    if inspect_info.get("animations"):
        tags.add("animated")
    tags.update(req.tags or [])
    rec = _save_or_replace_rig_asset(
        painted_bytes,
        overwrite=bool(req.overwrite),
        parent_id=parent_id,
        default_name=f"{stem}_painted",
        custom_name=req.output_name,
        source={"type": "rigging_studio", "action": "weight_paint"},
        tags=sorted(tags),
    )
    return {
        "ok": True,
        "asset": store.asset_ref(rec),
        **inspect_info,
    }


@router.post("/load-vmd")
async def load_vmd_motion(req: LoadVmdRequest):
    """Parse an MMD .vmd motion file, retarget to target skeleton, and optionally bake into GLB."""
    glb_bytes, parent_id, base_name = _load_mesh_input(req)
    raw_vmd = str(req.vmd_base64 or "")
    if "," in raw_vmd:
        raw_vmd = raw_vmd.split(",", 1)[1]
    try:
        vmd_bytes = base64.b64decode(raw_vmd)
    except Exception as exc:
        raise HTTPException(400, f"Invalid base64 VMD payload: {exc}") from exc

    clip_name = (req.clip_name or "MMD_Motion").strip() or "MMD_Motion"

    if req.bake_into_glb:
        try:
            baked_bytes, summary = await asyncio.to_thread(
                bake_vmd_into_glb,
                glb_bytes,
                vmd_bytes,
                clip_name=clip_name,
                flip_z=bool(req.flip_z),
            )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

        inspect_info = await asyncio.to_thread(inspect_rig_glb, baked_bytes)
        stem = Path(base_name).stem or "character"
        rec = _save_or_replace_rig_asset(
            baked_bytes,
            overwrite=bool(req.overwrite),
            parent_id=parent_id,
            default_name=f"{stem}_mmd",
            custom_name=req.output_name,
            source={"type": "rigging_studio", "action": "bake_vmd", "clip": clip_name},
            tags=sorted(set(["rigged", "animated", "mmd", "vmd"] + list(req.tags or []))),
            meta={"vmd_summary": summary},
        )
        return {
            "ok": True,
            "baked": True,
            "asset": store.asset_ref(rec),
            "clip_info": summary,
            **inspect_info,
        }

    insp = await asyncio.to_thread(inspect_rig_glb, glb_bytes)
    if not insp.get("has_rig"):
        raise HTTPException(400, "Target mesh must be rigged before loading a .vmd animation.")
    try:
        vmd_data = await asyncio.to_thread(parse_vmd, vmd_bytes)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    bounds_size = (insp.get("bounds") or {}).get("size") or [1.0, 1.75, 1.0]
    char_h = float(bounds_size[1]) if len(bounds_size) >= 2 and float(bounds_size[1]) > 0.1 else 1.75
    retargeted = await asyncio.to_thread(
        retarget_vmd_to_skeleton,
        vmd_data,
        insp["bones"],
        clip_name=clip_name,
        char_height=char_h,
        flip_z=bool(req.flip_z),
    )
    return {
        "ok": True,
        "baked": False,
        "clip": retargeted,
    }


@router.post("/apply-profile")
async def apply_game_profile(req: ApplyProfileRequest):
    """Apply a Game-Ready Asset Profile (scale, pivot, decimate/LODs, textures, PBR, FBX)."""
    if get_profile(req.profile_id) is None:
        raise HTTPException(404, f"Game profile {req.profile_id!r} not found")

    glb_bytes, parent_id, base_name = _load_mesh_input(req)
    stem = (req.output_name or "").strip() or Path(base_name).stem or "asset"
    result = await asyncio.to_thread(
        process_game_ready_asset,
        glb_bytes,
        req.profile_id,
        asset_name=stem,
        generate_lods=req.generate_lods,
        export_fbx=req.export_fbx,
        pack_textures=req.pack_textures,
    )

    report = result["report"]
    common_tags = ["game-ready", req.profile_id] + list(req.tags or [])
    src_meta = {"type": "game_profile", "profile_id": req.profile_id, "engine": report["engine"]}

    lod_refs: list[dict[str, Any]] = []
    primary_ref: Optional[dict[str, Any]] = None
    custom_stem = (req.output_name or "").strip()
    for idx, (label, lod_bytes) in enumerate(result["lods"]):
        if custom_stem:
            lod_name = custom_stem if idx == 0 else f"{custom_stem}_{label}"
        else:
            lod_name = f"{stem}_{req.profile_id}" if idx == 0 else f"{stem}_{req.profile_id}_{label}"
        rec = store.create_from_bytes(
            lod_bytes,
            ext="glb",
            kind="mesh",
            name=lod_name,
            source=src_meta,
            parents=[parent_id] if parent_id else [],
            tags=common_tags + [label.lower()],
            meta={"lod": label, "profile_id": req.profile_id, "report": report} if idx == 0 else {"lod": label, "profile_id": req.profile_id},
        )
        ref = store.asset_ref(rec)
        lod_refs.append({**ref, "lod": label})
        if idx == 0:
            primary_ref = ref

    fbx_ref = None
    if result["fbx_bytes"] and primary_ref is not None:
        f_rec = store.create_from_bytes(
            result["fbx_bytes"],
            ext="fbx",
            kind="mesh",
            name=custom_stem or f"{stem}_{req.profile_id}",
            source=src_meta,
            parents=[primary_ref["id"]],
            tags=common_tags + ["fbx"],
        )
        fbx_ref = store.asset_ref(f_rec)

    tex_refs: list[dict[str, Any]] = []
    if primary_ref is not None:
        for tex_name, tex_bytes in result["packed_textures"]:
            t_rec = store.create_from_bytes(
                tex_bytes,
                ext="png",
                kind="image",
                name=f"{stem}_{Path(tex_name).stem}",
                source=src_meta,
                parents=[primary_ref["id"]],
                tags=common_tags + ["pbr-texture"],
            )
            tex_refs.append({**store.asset_ref(t_rec), "filename": tex_name})

    return {
        "ok": True,
        "asset": primary_ref,
        "fbx_asset": fbx_ref,
        "lods": lod_refs,
        "textures": tex_refs,
        "report": report,
    }
