"""
core/threed/game_profiles.py
Game-ready 3D asset profiles (Unity URP, Unreal Engine 5, Godot 4, Mobile/WebGL),
GLB texture resizing, engine PBR channel packing, and optional headless Blender
decimation / LOD / FBX export.
"""
from __future__ import annotations

import io
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Optional

from PIL import Image

from core.modelhub import glb
from core.utils import atomic_json_write, get_logger, load_json
from core.utils.paths import DATA, GAME_ASSET_PROFILES

logger = get_logger(__name__)

BUILTIN_PROFILES_PATH = GAME_ASSET_PROFILES
CUSTOM_PROFILES_PATH = DATA / "game_asset_profiles.json"
_BLENDER_SCRIPTS_DIR = Path(__file__).resolve().parent / "blender_scripts"


# ---------------------------------------------------------------------------
# Profile Catalog CRUD
# ---------------------------------------------------------------------------

def _load_builtin_profiles() -> list[dict[str, Any]]:
    raw = load_json(BUILTIN_PROFILES_PATH, default={})
    items = raw.get("profiles", []) if isinstance(raw, dict) else []
    out: list[dict[str, Any]] = []
    for item in items:
        if isinstance(item, dict) and item.get("id"):
            rec = dict(item)
            rec["builtin"] = True
            out.append(rec)
    return out


def _load_custom_profiles() -> list[dict[str, Any]]:
    raw = load_json(CUSTOM_PROFILES_PATH, default={})
    items = raw.get("profiles", []) if isinstance(raw, dict) else []
    out: list[dict[str, Any]] = []
    for item in items:
        if isinstance(item, dict) and item.get("id"):
            rec = dict(item)
            rec["builtin"] = False
            out.append(rec)
    return out


def list_profiles() -> list[dict[str, Any]]:
    """Return built-in game asset profiles merged with any custom user profiles."""
    merged: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for p in _load_builtin_profiles():
        pid = str(p["id"])
        merged[pid] = p
        order.append(pid)
    for p in _load_custom_profiles():
        pid = str(p["id"])
        if pid not in merged:
            order.append(pid)
        merged[pid] = {**merged.get(pid, {}), **p, "builtin": False}
    return [merged[pid] for pid in order]


def get_profile(profile_id: str) -> Optional[dict[str, Any]]:
    """Return a single game-ready profile dict by id, or None if not found."""
    pid = str(profile_id or "").strip()
    if not pid:
        return None
    for p in list_profiles():
        if p.get("id") == pid:
            return p
    return None


def _slugify_profile_id(raw: str) -> str:
    slug = re.sub(r"[^a-z0-9_]+", "_", str(raw or "").strip().lower()).strip("_")
    return slug[:64] or "custom_profile"


def save_custom_profile(profile: dict[str, Any]) -> dict[str, Any]:
    """Validate and persist a custom game-ready asset profile."""
    if not isinstance(profile, dict):
        raise ValueError("Profile payload must be a JSON object.")

    pid = _slugify_profile_id(profile.get("id") or profile.get("name") or "custom_profile")
    name = str(profile.get("name") or pid).strip()
    if not name:
        raise ValueError("Profile name cannot be empty.")

    builtin_ids = {p["id"] for p in _load_builtin_profiles()}
    if pid in builtin_ids and not profile.get("allow_override"):
        pid = f"{pid}_custom"

    raw_lods = profile.get("lod_ratios") or [1.0, 0.5, 0.25]
    lods: list[float] = []
    for r in raw_lods:
        try:
            rv = float(r)
            if 0.02 <= rv <= 1.0:
                lods.append(round(rv, 3))
        except (TypeError, ValueError):
            pass
    if not lods:
        lods = [1.0, 0.5, 0.25]

    formats = [
        str(f).strip().lower()
        for f in (profile.get("export_formats") or ["glb"])
        if str(f).strip().lower() in ("glb", "fbx")
    ] or ["glb"]

    rec: dict[str, Any] = {
        "id": pid,
        "name": name,
        "engine": str(profile.get("engine") or "custom").strip(),
        "asset_class": str(profile.get("asset_class") or "character").strip(),
        "description": str(profile.get("description") or "").strip(),
        "target_height_m": max(0.05, float(profile.get("target_height_m") or 1.75)),
        "fbx_scale": max(0.01, float(profile.get("fbx_scale") or 1.0)),
        "pivot": "origin" if str(profile.get("pivot") or "").lower() == "origin" else "bottom_center",
        "forward_axis": str(profile.get("forward_axis") or "+Z").strip(),
        "max_triangles": max(100, int(profile.get("max_triangles") or 35000)),
        "lod_ratios": lods,
        "texture_size": max(64, int(profile.get("texture_size") or 2048)),
        "pbr_packing": str(profile.get("pbr_packing") or "gltf_orm").strip(),
        "normal_format": "directx" if str(profile.get("normal_format") or "").lower() == "directx" else "opengl",
        "export_formats": formats,
        "bone_naming": str(profile.get("bone_naming") or "unity_humanoid").strip(),
        "require_uvs": bool(profile.get("require_uvs", True)),
        "require_textures": bool(profile.get("require_textures", True)),
        "generation_defaults": dict(profile.get("generation_defaults") or {}),
        "builtin": False,
    }

    existing = [p for p in _load_custom_profiles() if p.get("id") != pid]
    existing.append(rec)
    CUSTOM_PROFILES_PATH.parent.mkdir(parents=True, exist_ok=True)
    atomic_json_write(CUSTOM_PROFILES_PATH, {"profiles": existing})
    return rec


def delete_custom_profile(profile_id: str) -> bool:
    """Delete a custom profile by id. Refuses to delete uncustomized built-in profiles."""
    pid = str(profile_id or "").strip()
    customs = _load_custom_profiles()
    kept = [p for p in customs if p.get("id") != pid]
    if len(kept) == len(customs):
        return False
    CUSTOM_PROFILES_PATH.parent.mkdir(parents=True, exist_ok=True)
    atomic_json_write(CUSTOM_PROFILES_PATH, {"profiles": kept})
    return True


# ---------------------------------------------------------------------------
# Blender Discovery
# ---------------------------------------------------------------------------

def find_blender_executable() -> Optional[Path]:
    """Locate local Blender binary from BLENDER_PATH, PATH, or standard install dirs."""
    env_path = os.environ.get("BLENDER_PATH", "").strip().strip('"')
    if env_path:
        p = Path(env_path)
        if p.is_file():
            return p

    which = shutil.which("blender")
    if which:
        return Path(which)

    candidates: list[Path] = []
    if sys.platform == "win32":
        bf_root = Path(r"C:\Program Files\Blender Foundation")
        if bf_root.is_dir():
            for sub in sorted(bf_root.glob("Blender*"), reverse=True):
                exe = sub / "blender.exe"
                if exe.is_file():
                    candidates.append(exe)
        candidates.extend([
            Path(r"C:\Program Files (x86)\Steam\steamapps\common\Blender\blender.exe"),
            Path(r"D:\SteamLibrary\steamapps\common\Blender\blender.exe"),
        ])
    elif sys.platform == "darwin":
        candidates.append(Path("/Applications/Blender.app/Contents/MacOS/Blender"))
    else:
        candidates.extend([Path("/usr/bin/blender"), Path("/usr/local/bin/blender"), Path("/snap/bin/blender")])

    for cand in candidates:
        if cand.is_file():
            return cand
    return None


# ---------------------------------------------------------------------------
# Pure-Python GLB Image Resizing & PBR Map Packing
# ---------------------------------------------------------------------------

def _resample_filter():
    return getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.LANCZOS)


def _pad4(buf: bytes | bytearray) -> bytes:
    rem = len(buf) % 4
    return bytes(buf) + (b"\x00" * ((4 - rem) % 4))


def resize_glb_textures(glb_bytes: bytes, max_size: int) -> tuple[bytes, dict[str, Any]]:
    """Resize embedded images in a GLB exceeding *max_size* on either axis."""
    max_dim = max(64, int(max_size or 2048))
    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    images = gltf.get("images", [])
    views = gltf.get("bufferViews", [])
    if not images or not views:
        return glb_bytes, {"resized_count": 0, "max_size": max_dim, "dimensions": []}

    # Extract slices and check if anything needs resizing
    bv_blobs: dict[int, bytes] = {}
    for idx, view in enumerate(views):
        start = int(view.get("byteOffset", 0))
        length = int(view.get("byteLength", 0))
        bv_blobs[idx] = bin_chunk[start: start + length]

    resized_count = 0
    dims_out: list[dict[str, Any]] = []
    for img_idx, img in enumerate(images):
        bv_idx = img.get("bufferView")
        if not isinstance(bv_idx, int) or bv_idx not in bv_blobs:
            continue
        raw_blob = bv_blobs[bv_idx]
        if not raw_blob:
            continue
        try:
            with Image.open(io.BytesIO(raw_blob)) as im:
                orig_w, orig_h = im.size
                if max(orig_w, orig_h) <= max_dim:
                    dims_out.append({"index": img_idx, "width": orig_w, "height": orig_h, "resized": False})
                    continue
                scale = max_dim / float(max(orig_w, orig_h))
                new_w = max(4, int(round(orig_w * scale)))
                new_h = max(4, int(round(orig_h * scale)))
                resized_im = im.resize((new_w, new_h), _resample_filter())
                out_buf = io.BytesIO()
                mime = str(img.get("mimeType") or "image/png").lower()
                if "jpeg" in mime or "jpg" in mime:
                    resized_im.convert("RGB").save(out_buf, format="JPEG", quality=92)
                    img["mimeType"] = "image/jpeg"
                else:
                    resized_im.save(out_buf, format="PNG")
                    img["mimeType"] = "image/png"
                bv_blobs[bv_idx] = out_buf.getvalue()
                resized_count += 1
                dims_out.append({"index": img_idx, "width": new_w, "height": new_h, "resized": True})
        except Exception as exc:  # noqa: BLE001
            logger.debug(f"[game_profiles] Skipping texture resize on image[{img_idx}]: {exc}")

    if resized_count == 0:
        return glb_bytes, {"resized_count": 0, "max_size": max_dim, "dimensions": dims_out}

    new_bin = bytearray()
    for idx, view in enumerate(views):
        blob = bv_blobs[idx]
        aligned_off = len(new_bin)
        view["byteOffset"] = aligned_off
        view["byteLength"] = len(blob)
        new_bin.extend(_pad4(blob))

    return glb.build_glb(gltf, bytes(new_bin)), {
        "resized_count": resized_count,
        "max_size": max_dim,
        "dimensions": dims_out,
    }


def _decode_glb_image_roles(gltf: dict[str, Any], bin_chunk: bytes) -> dict[str, Image.Image]:
    """Identify base_color, metallic_roughness, normal, and occlusion PIL images from glTF materials."""
    views = gltf.get("bufferViews", [])
    textures = gltf.get("textures", [])
    images = gltf.get("images", [])

    def _load_image_idx(img_idx: int) -> Optional[Image.Image]:
        if not isinstance(img_idx, int) or not (0 <= img_idx < len(images)):
            return None
        bv_idx = images[img_idx].get("bufferView")
        if not isinstance(bv_idx, int) or not (0 <= bv_idx < len(views)):
            return None
        v = views[bv_idx]
        start = int(v.get("byteOffset", 0))
        blob = bin_chunk[start: start + int(v.get("byteLength", 0))]
        if not blob:
            return None
        try:
            im = Image.open(io.BytesIO(blob))
            im.load()
            return im
        except Exception:
            return None

    def _img_idx_from_tex(tex_info: Any) -> Optional[int]:
        if not isinstance(tex_info, dict):
            return None
        t_idx = tex_info.get("index")
        if not isinstance(t_idx, int) or not (0 <= t_idx < len(textures)):
            return None
        src = textures[t_idx].get("source")
        return src if isinstance(src, int) else None

    roles: dict[str, Image.Image] = {}
    for mat in gltf.get("materials", []):
        pbr = mat.get("pbrMetallicRoughness", {})
        if "albedo" not in roles:
            idx = _img_idx_from_tex(pbr.get("baseColorTexture"))
            if idx is not None:
                im = _load_image_idx(idx)
                if im is not None:
                    roles["albedo"] = im
        if "metallic_roughness" not in roles:
            idx = _img_idx_from_tex(pbr.get("metallicRoughnessTexture"))
            if idx is not None:
                im = _load_image_idx(idx)
                if im is not None:
                    roles["metallic_roughness"] = im
        if "normal" not in roles:
            idx = _img_idx_from_tex(mat.get("normalTexture"))
            if idx is not None:
                im = _load_image_idx(idx)
                if im is not None:
                    roles["normal"] = im
        if "ao" not in roles:
            idx = _img_idx_from_tex(mat.get("occlusionTexture"))
            if idx is not None:
                im = _load_image_idx(idx)
                if im is not None:
                    roles["ao"] = im

    # Name fallback if material bindings were missing
    for idx, meta in enumerate(images):
        nm = str(meta.get("name", "")).lower()
        if "albedo" not in roles and any(k in nm for k in ("albedo", "basecolor", "diffuse", "color")):
            im = _load_image_idx(idx)
            if im is not None:
                roles["albedo"] = im
        elif "normal" not in roles and "normal" in nm:
            im = _load_image_idx(idx)
            if im is not None:
                roles["normal"] = im

    return roles


def _resize_pil_max(im: Image.Image, max_dim: int) -> Image.Image:
    w, h = im.size
    if max(w, h) <= max_dim:
        return im
    scale = max_dim / float(max(w, h))
    return im.resize((max(4, int(round(w * scale))), max(4, int(round(h * scale)))), _resample_filter())


def _png_bytes(im: Image.Image) -> bytes:
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def pack_engine_pbr_maps(glb_bytes: bytes, profile: dict[str, Any]) -> list[tuple[str, bytes]]:
    """Extract and channel-pack engine-ready PBR texture PNGs from an embedded-texture GLB."""
    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    roles = _decode_glb_image_roles(gltf, bin_chunk)
    if not roles:
        return []

    max_dim = max(64, int(profile.get("texture_size") or 2048))
    packing = str(profile.get("pbr_packing") or "gltf_orm").lower()
    normal_dx = str(profile.get("normal_format") or "opengl").lower() == "directx"

    packed: list[tuple[str, bytes]] = []
    if "albedo" in roles:
        albedo = _resize_pil_max(roles["albedo"], max_dim)
        if albedo.mode not in ("RGB", "RGBA"):
            albedo = albedo.convert("RGB")
        packed.append(("albedo.png", _png_bytes(albedo)))

    mr_im = roles.get("metallic_roughness")
    ao_im = roles.get("ao")

    if mr_im is not None or ao_im is not None:
        ref = _resize_pil_max((mr_im or ao_im), max_dim)  # type: ignore[arg-type]
        sz = ref.size
        if mr_im is not None:
            mr_rgb = mr_im.resize(sz, _resample_filter()).convert("RGB")
            _, rough_ch, metal_ch = mr_rgb.split()
        else:
            rough_ch = Image.new("L", sz, 200)
            metal_ch = Image.new("L", sz, 0)

        if packing == "unity_urp_metallic_smoothness":
            # Unity URP MetallicGlossMap: R = Metallic, G = 0, B = 0, A = Smoothness (255 - Roughness)
            smooth_ch = rough_ch.point(lambda p: 255 - p)
            zero_ch = Image.new("L", sz, 0)
            ms_map = Image.merge("RGBA", (metal_ch, zero_ch, zero_ch, smooth_ch))
            packed.append(("metallic_smoothness.png", _png_bytes(ms_map)))
            if ao_im is not None:
                packed.append(("ao.png", _png_bytes(ao_im.resize(sz, _resample_filter()).convert("L"))))
        else:
            # Unreal ORM / glTF ORM: R = AO, G = Roughness, B = Metallic
            if ao_im is not None:
                ao_ch = ao_im.resize(sz, _resample_filter()).convert("L")
            else:
                ao_ch = Image.new("L", sz, 255)
            orm_map = Image.merge("RGB", (ao_ch, rough_ch, metal_ch))
            packed.append(("orm.png", _png_bytes(orm_map)))

    if "normal" in roles:
        nrm = _resize_pil_max(roles["normal"].convert("RGB"), max_dim)
        if normal_dx:
            r_ch, g_ch, b_ch = nrm.split()
            nrm = Image.merge("RGB", (r_ch, g_ch.point(lambda p: 255 - p), b_ch))
            packed.append(("normal_dx.png", _png_bytes(nrm)))
        else:
            packed.append(("normal_gl.png", _png_bytes(nrm)))

    return packed


# ---------------------------------------------------------------------------
# Rig-Aware Pure-Python Normalization
# ---------------------------------------------------------------------------

def _normalize_glb_for_profile(glb_bytes: bytes, target_height_m: float, ground_y: bool) -> bytes:
    """Scale and ground a GLB accurately whether unrigged or rigged (preserving skeleton proportions)."""
    stats = glb._glb_stats(glb_bytes)
    if stats.get("skins", 0) == 0 and stats.get("animations", 0) == 0:
        out_bytes, _ = glb.normalize_glb(
            glb_bytes,
            center_xz=True,
            ground_y=ground_y,
            target_size=target_height_m,
            rotate_y_deg=0.0,
        )
        return out_bytes

    # Rigged GLB: scale vertices, joint translations, inverseBindMatrices translation col, and root anim translations
    bmin = stats.get("bounds_min")
    bmax = stats.get("bounds_max")
    if not bmin or not bmax:
        return glb_bytes
    height = float(bmax[1] - bmin[1])
    if height <= 1e-6:
        return glb_bytes

    scale = float(target_height_m) / height
    tx = -0.5 * (bmin[0] + bmax[0]) * scale
    ty = (-bmin[1] * scale) if ground_y else 0.0
    tz = -0.5 * (bmin[2] + bmax[2]) * scale
    if abs(scale - 1.0) < 1e-4 and abs(tx) < 1e-4 and abs(ty) < 1e-4 and abs(tz) < 1e-4:
        return glb_bytes

    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    buf = bytearray(bin_chunk)
    accessors = gltf.get("accessors", [])
    views = gltf.get("bufferViews", [])

    def _acc_layout(acc_idx: int, expected_comps: int):
        acc = accessors[acc_idx]
        if acc.get("componentType") != 5126:
            return None
        bv_idx = acc.get("bufferView")
        if not isinstance(bv_idx, int) or not (0 <= bv_idx < len(views)):
            return None
        bv = views[bv_idx]
        stride = int(bv.get("byteStride") or (expected_comps * 4))
        base = int(bv.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
        count = int(acc.get("count", 0))
        return acc, base, stride, count

    pos_ids: set[int] = set()
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            idx = prim.get("attributes", {}).get("POSITION")
            if isinstance(idx, int) and 0 <= idx < len(accessors):
                pos_ids.add(idx)

    for idx in pos_ids:
        info = _acc_layout(idx, 3)
        if not info:
            continue
        acc, base, stride, count = info
        a_min = [math.inf, math.inf, math.inf]
        a_max = [-math.inf, -math.inf, -math.inf]
        for i in range(count):
            off = base + i * stride
            if off + 12 > len(buf):
                break
            x, y, z = struct.unpack_from("<fff", buf, off)
            nx, ny, nz = x * scale + tx, y * scale + ty, z * scale + tz
            struct.pack_into("<fff", buf, off, nx, ny, nz)
            a_min[0], a_min[1], a_min[2] = min(a_min[0], nx), min(a_min[1], ny), min(a_min[2], nz)
            a_max[0], a_max[1], a_max[2] = max(a_max[0], nx), max(a_max[1], ny), max(a_max[2], nz)
        if count > 0 and all(math.isfinite(v) for v in a_min + a_max):
            acc["min"] = [round(v, 6) for v in a_min]
            acc["max"] = [round(v, 6) for v in a_max]

    nodes = gltf.get("nodes", [])
    joint_set: set[int] = set()
    root_joints: set[int] = set()
    child_of = set()
    for n in nodes:
        for c in n.get("children", []) or []:
            child_of.add(c)
    for skin in gltf.get("skins", []):
        jlist = skin.get("joints", []) or []
        joint_set.update(jlist)
        if isinstance(skin.get("skeleton"), int):
            root_joints.add(skin["skeleton"])
        for j in jlist:
            if j not in child_of:
                root_joints.add(j)

        ibm_idx = skin.get("inverseBindMatrices")
        if isinstance(ibm_idx, int) and 0 <= ibm_idx < len(accessors):
            info = _acc_layout(ibm_idx, 16)
            if info:
                _acc, base, stride, count = info
                for i in range(count):
                    off = base + i * stride
                    if off + 64 > len(buf):
                        break
                    m = list(struct.unpack_from("<16f", buf, off))
                    # Column-major inverse bind translation adjustment for M_world' = T(t) * S(scale) * M_world:
                    # M_world'^-1 = M_world^-1 * S(1/scale) * T(-t)
                    m[12] = m[12] * scale - (m[0] * tx + m[4] * ty + m[8] * tz)
                    m[13] = m[13] * scale - (m[1] * tx + m[5] * ty + m[9] * tz)
                    m[14] = m[14] * scale - (m[2] * tx + m[6] * ty + m[10] * tz)
                    struct.pack_into("<16f", buf, off, *m)

    for j in joint_set:
        if 0 <= j < len(nodes) and isinstance(nodes[j].get("translation"), list):
            tr = list(nodes[j]["translation"])
            if j in root_joints:
                nodes[j]["translation"] = [tr[0] * scale + tx, tr[1] * scale + ty, tr[2] * scale + tz]
            else:
                nodes[j]["translation"] = [tr[0] * scale, tr[1] * scale, tr[2] * scale]

    for anim in gltf.get("animations", []):
        samplers = anim.get("samplers", [])
        for ch in anim.get("channels", []):
            tgt = ch.get("target", {})
            if tgt.get("path") != "translation":
                continue
            node_i = tgt.get("node")
            s_i = ch.get("sampler")
            if node_i not in joint_set or not isinstance(s_i, int) or s_i >= len(samplers):
                continue
            out_acc = samplers[s_i].get("output")
            if isinstance(out_acc, int) and 0 <= out_acc < len(accessors):
                info = _acc_layout(out_acc, 3)
                if info:
                    _acc, base, stride, count = info
                    is_root = node_i in root_joints
                    for i in range(count):
                        off = base + i * stride
                        if off + 12 > len(buf):
                            break
                        x, y, z = struct.unpack_from("<fff", buf, off)
                        if is_root:
                            struct.pack_into("<fff", buf, off, x * scale + tx, y * scale + ty, z * scale + tz)
                        else:
                            struct.pack_into("<fff", buf, off, x * scale, y * scale, z * scale)

    return glb.build_glb(gltf, bytes(buf))


# ---------------------------------------------------------------------------
# End-to-End Game-Ready Processing Pipeline
# ---------------------------------------------------------------------------

def _run_blender_process(
    blender_exe: Path,
    glb_bytes: bytes,
    profile: dict[str, Any],
    *,
    asset_name: str,
    generate_lods: bool,
    export_fbx: bool,
) -> dict[str, Any]:
    """Run headless Blender game-asset processor and return produced GLB/LODs/FBX bytes."""
    script_path = _BLENDER_SCRIPTS_DIR / "process_game_asset.py"
    if not script_path.is_file():
        return {"ok": False, "error": "Blender processor script missing."}

    flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    with tempfile.TemporaryDirectory(prefix="aethvion_gameasset_") as tmpdir:
        tmp = Path(tmpdir)
        in_glb = tmp / "input.glb"
        in_glb.write_bytes(glb_bytes)
        out_dir = tmp / "out"
        out_dir.mkdir(parents=True, exist_ok=True)
        cfg_path = tmp / "config.json"
        summary_path = out_dir / "summary.json"
        cfg_path.write_text(
            json.dumps({
                "input_glb": str(in_glb),
                "output_dir": str(out_dir),
                "summary_path": str(summary_path),
                "asset_name": asset_name,
                "target_height_m": float(profile.get("target_height_m") or 1.75),
                "pivot": profile.get("pivot", "bottom_center"),
                "max_triangles": int(profile.get("max_triangles") or 35000),
                "lod_ratios": list(profile.get("lod_ratios") or [1.0]) if generate_lods else [1.0],
                "export_fbx": bool(export_fbx),
                "fbx_scale": float(profile.get("fbx_scale") or 1.0),
                "engine": profile.get("engine", "unity_urp"),
            }),
            encoding="utf-8",
        )
        proc = subprocess.run(
            [str(blender_exe), "--background", "--factory-startup", "--python", str(script_path), "--", str(cfg_path)],
            capture_output=True,
            text=True,
            timeout=300,
            creationflags=flags,
        )
        if proc.returncode != 0 or not summary_path.is_file():
            tail = (proc.stderr or proc.stdout or "").strip()[-600:]
            return {"ok": False, "error": f"Blender failed (exit {proc.returncode}): {tail}"}

        summary = json.loads(summary_path.read_text(encoding="utf-8"))
        lods: list[tuple[str, bytes]] = []
        for entry in summary.get("lods", []):
            p = Path(entry.get("glb_path", ""))
            if p.is_file():
                lods.append((entry.get("label", p.stem), p.read_bytes()))
        fbx_bytes = None
        fbx_p = Path(summary.get("fbx_path", ""))
        if fbx_p.is_file():
            fbx_bytes = fbx_p.read_bytes()

        return {
            "ok": bool(lods),
            "lods": lods,
            "fbx_bytes": fbx_bytes,
            "summary": summary,
        }


def process_game_ready_asset(
    glb_bytes: bytes,
    profile_id: str,
    *,
    asset_name: str = "asset",
    generate_lods: bool = False,
    export_fbx: bool = False,
    pack_textures: bool = True,
    use_blender: bool = True,
) -> dict[str, Any]:
    """Normalize, optimize/decimate (via Blender when needed), resize textures, and pack PBR maps."""
    profile = get_profile(profile_id)
    if profile is None:
        raise ValueError(f"Unknown game asset profile: {profile_id!r}")

    safe_name = re.sub(r"[^A-Za-z0-9_.-]+", "_", asset_name or "asset").strip("._") or "asset"
    target_h = float(profile.get("target_height_m") or 1.75)
    ground_y = profile.get("pivot", "bottom_center") == "bottom_center"

    normalized_glb = _normalize_glb_for_profile(glb_bytes, target_h, ground_y)
    stats_before = glb._glb_stats(normalized_glb)

    blender_exe = find_blender_executable() if use_blender else None
    needs_blender = bool(
        blender_exe
        and (
            export_fbx
            or generate_lods
            or int(stats_before.get("triangles", 0)) > int(profile.get("max_triangles", 999999))
        )
    )

    blender_used = False
    blender_note = ""
    lod_glbs: list[tuple[str, bytes]] = []
    fbx_bytes: Optional[bytes] = None

    if needs_blender and blender_exe is not None:
        bres = _run_blender_process(
            blender_exe,
            normalized_glb,
            profile,
            asset_name=safe_name,
            generate_lods=generate_lods,
            export_fbx=export_fbx,
        )
        if bres.get("ok"):
            blender_used = True
            lod_glbs = bres.get("lods", [])
            fbx_bytes = bres.get("fbx_bytes")
        else:
            blender_note = bres.get("error", "Blender processing fell back to pure-Python output.")
            logger.warning(f"[game_profiles] {blender_note}")

    if not lod_glbs:
        lod_glbs = [("LOD0", normalized_glb)]

    max_tex = int(profile.get("texture_size") or 2048)
    final_lods: list[tuple[str, bytes]] = []
    tex_resize_info: dict[str, Any] = {"resized_count": 0, "max_size": max_tex}
    for idx, (label, data) in enumerate(lod_glbs):
        resized_data, info = resize_glb_textures(data, max_tex)
        if idx == 0:
            tex_resize_info = info
        final_lods.append((label, resized_data))

    primary_glb = final_lods[0][1]
    stats_after = glb._glb_stats(primary_glb)
    packed_textures = pack_engine_pbr_maps(primary_glb, profile) if pack_textures else []

    warnings: list[str] = []
    if export_fbx and fbx_bytes is None:
        warnings.append("FBX export requires Blender installed locally (export skipped; GLB produced).")
    if generate_lods and len(final_lods) <= 1:
        warnings.append("Multi-LOD generation requires Blender installed locally (produced LOD0 only).")
    if blender_note:
        warnings.append(blender_note)

    max_tris = int(profile.get("max_triangles") or 0)
    tris = int(stats_after.get("triangles") or 0)
    within_budget = (max_tris <= 0) or (tris <= max_tris)
    if not within_budget:
        warnings.append(f"Triangle count {tris:,} exceeds profile budget of {max_tris:,}.")
    uv_ok = (not profile.get("require_uvs", True)) or bool(stats_after.get("has_uvs"))
    if not uv_ok:
        warnings.append("Mesh is missing TEXCOORD_0 UVs.")
    tex_ok = (not profile.get("require_textures", False)) or bool(stats_after.get("textures", 0) > 0 or stats_after.get("is_textured"))
    if not tex_ok:
        warnings.append("Mesh is missing embedded PBR textures.")

    passed = within_budget and uv_ok and tex_ok
    report = {
        "profile_id": profile["id"],
        "profile_name": profile["name"],
        "engine": profile["engine"],
        "passed": passed,
        "within_triangle_budget": within_budget,
        "has_uvs": bool(stats_after.get("has_uvs")),
        "has_textures": bool(stats_after.get("textures", 0) > 0),
        "triangles": tris,
        "max_triangles": max_tris,
        "vertices": int(stats_after.get("vertices") or 0),
        "bones": stats_after.get("nodes", 0) if stats_after.get("skins", 0) else 0,
        "skins": int(stats_after.get("skins") or 0),
        "animations": int(stats_after.get("animations") or 0),
        "texture_size_limit": max_tex,
        "textures_resized": tex_resize_info.get("resized_count", 0),
        "pbr_packing": profile.get("pbr_packing"),
        "normal_format": profile.get("normal_format"),
        "packed_texture_names": [n for n, _ in packed_textures],
        "lod_count": len(final_lods),
        "fbx_exported": fbx_bytes is not None,
        "blender_used": blender_used,
        "warnings": warnings,
    }

    return {
        "glb_bytes": primary_glb,
        "lods": final_lods,
        "fbx_bytes": fbx_bytes,
        "packed_textures": packed_textures,
        "report": report,
    }
