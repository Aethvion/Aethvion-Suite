"""
core/threed/mesh_thumbnail.py
Pure-Python GLB software 3D preview renderer & deterministic 3D asset metadata extractor.
"""
from __future__ import annotations

import io
import math
from typing import Any, Optional

import numpy as np
from PIL import Image, ImageDraw

from core.modelhub import glb
from core.threed.rigging_engine import _compute_world_matrices, _read_accessor_array


def inspect_mesh_metadata(
    data: bytes,
    *,
    ext: str = "glb",
    extra_meta: Optional[dict[str, Any]] = None,
    tags: Optional[list[str]] = None,
) -> dict[str, Any]:
    """Extract clean normalized 3D flags & stats without ever raising on non-GLB payloads."""
    ext_clean = (ext or "glb").lower().lstrip(".")
    tag_set = {str(t).strip().lower() for t in (tags or []) if str(t).strip()}
    em = extra_meta or {}

    profile_id = str(em.get("profile_id") or (em.get("report") or {}).get("profile_id") or "")
    weight_painted = "weight-painted" in tag_set
    game_ready = ("game-ready" in tag_set) or bool(profile_id)
    normalized = "normalized" in tag_set

    info: dict[str, Any] = {
        "format": ext_clean,
        "triangles": 0,
        "vertices": 0,
        "textured": bool(em.get("textured")) or ("textured" in tag_set),
        "has_pbr": "pbr" in tag_set,
        "has_uvs": False,
        "texture_count": 0,
        "rigged": ("rigged" in tag_set),
        "bone_count": int(em.get("bone_count") or 0),
        "animated": ("animated" in tag_set),
        "animation_count": int(em.get("animation_count") or 0),
        "weight_painted": weight_painted,
        "game_ready": game_ready,
        "normalized": normalized,
        "profile_id": profile_id,
        "size": None,
    }

    if ext_clean != "glb" or not data or len(data) < 20 or data[:4] != b"glTF":
        return info

    try:
        gltf, _ = glb.parse_glb(data)
        stats = glb._glb_stats(data)
    except Exception:
        return info

    materials = gltf.get("materials", []) or []
    skins = gltf.get("skins", []) or []
    animations = gltf.get("animations", []) or []

    has_pbr = False
    for mat in materials:
        pbr = mat.get("pbrMetallicRoughness") or {}
        if "metallicRoughnessTexture" in pbr or "normalTexture" in mat or "occlusionTexture" in mat:
            has_pbr = True
            break

    tex_count = int(stats.get("textures") or 0)
    is_tex = bool(stats.get("is_textured") or tex_count > 0)
    bone_count = len(skins[0].get("joints", [])) if skins else 0
    anim_count = len(animations)

    info.update({
        "triangles": int(stats.get("triangles") or 0),
        "vertices": int(stats.get("vertices") or 0),
        "textured": is_tex,
        "has_pbr": has_pbr,
        "has_uvs": bool(stats.get("has_uvs")),
        "texture_count": tex_count,
        "rigged": bool(skins) or ("rigged" in tag_set),
        "bone_count": bone_count,
        "animated": anim_count > 0 or ("animated" in tag_set),
        "animation_count": anim_count,
        "size": stats.get("size"),
    })
    return info


def _studio_bg(size: int) -> Image.Image:
    """Create a dark studio gradient backdrop (256x256 RGB)."""
    top = np.array([22, 32, 50], dtype=np.float32)
    bot = np.array([9, 13, 20], dtype=np.float32)
    t = np.linspace(0.0, 1.0, size, dtype=np.float32)[:, None, None]
    grad = np.broadcast_to((top * (1.0 - t) + bot * t), (size, size, 3)).astype(np.uint8)
    return Image.fromarray(grad, mode="RGB")


def _load_material_textures(gltf: dict[str, Any], bin_chunk: bytes) -> dict[int, tuple[Optional[np.ndarray], tuple[float, float, float]]]:
    """Decode baseColor textures & baseColorFactors keyed by material index."""
    materials = gltf.get("materials", []) or []
    textures = gltf.get("textures", []) or []
    images = gltf.get("images", []) or []
    views = gltf.get("bufferViews", []) or []

    tex_arr_cache: dict[int, Optional[np.ndarray]] = {}

    def _decode_img(img_idx: int) -> Optional[np.ndarray]:
        if img_idx in tex_arr_cache:
            return tex_arr_cache[img_idx]
        arr: Optional[np.ndarray] = None
        if 0 <= img_idx < len(images):
            bv_idx = images[img_idx].get("bufferView")
            if isinstance(bv_idx, int) and 0 <= bv_idx < len(views):
                v = views[bv_idx]
                start = int(v.get("byteOffset", 0))
                blob = bin_chunk[start: start + int(v.get("byteLength", 0))]
                if blob:
                    try:
                        im = Image.open(io.BytesIO(blob)).convert("RGB")
                        if max(im.size) > 256:
                            im.thumbnail((256, 256), Image.BILINEAR)
                        arr = np.asarray(im, dtype=np.float32)
                    except Exception:
                        arr = None
        tex_arr_cache[img_idx] = arr
        return arr

    out: dict[int, tuple[Optional[np.ndarray], tuple[float, float, float]]] = {}
    for m_idx, mat in enumerate(materials):
        pbr = mat.get("pbrMetallicRoughness") or {}
        fac = pbr.get("baseColorFactor") or [1.0, 1.0, 1.0, 1.0]
        base_col = (
            float(fac[0]) * 225.0 if len(fac) >= 1 else 210.0,
            float(fac[1]) * 225.0 if len(fac) >= 2 else 214.0,
            float(fac[2]) * 225.0 if len(fac) >= 3 else 222.0,
        )
        tex_arr = None
        bct = pbr.get("baseColorTexture")
        if isinstance(bct, dict) and isinstance(bct.get("index"), int):
            t_idx = bct["index"]
            if 0 <= t_idx < len(textures):
                src_idx = textures[t_idx].get("source")
                if isinstance(src_idx, int):
                    tex_arr = _decode_img(src_idx)
        out[m_idx] = (tex_arr, base_col)
    return out


def render_glb_thumbnail(glb_bytes: bytes, size: int = 256) -> Optional[bytes]:
    """Render a clean 3/4 isometric studio preview PNG for a binary GLB in < 100ms."""
    if not glb_bytes or len(glb_bytes) < 20 or glb_bytes[:4] != b"glTF":
        return None
    try:
        gltf, bin_chunk = glb.parse_glb(glb_bytes)
    except Exception:
        return None

    meshes = gltf.get("meshes", []) or []
    nodes = gltf.get("nodes", []) or []
    if not meshes:
        return None

    world_mats = _compute_world_matrices(gltf)
    mesh_to_mat: dict[int, np.ndarray] = {}
    for n_idx, nd in enumerate(nodes):
        m_idx = nd.get("mesh")
        if isinstance(m_idx, int) and m_idx not in mesh_to_mat:
            mesh_to_mat[m_idx] = world_mats.get(n_idx, np.eye(4, dtype=np.float64))

    mat_textures = _load_material_textures(gltf, bin_chunk)
    default_rgb = np.array([202.0, 212.0, 224.0], dtype=np.float32)

    all_tris_v: list[np.ndarray] = []
    all_tris_c: list[np.ndarray] = []

    for m_idx, mesh in enumerate(meshes):
        xform = mesh_to_mat.get(m_idx, np.eye(4, dtype=np.float64))
        for prim in mesh.get("primitives", []) or []:
            if prim.get("mode", 4) != 4:
                continue
            attrs = prim.get("attributes") or {}
            pos_idx = attrs.get("POSITION")
            if not isinstance(pos_idx, int):
                continue
            try:
                pts = _read_accessor_array(gltf, bin_chunk, pos_idx).astype(np.float64)
            except Exception:
                continue
            if len(pts) < 3:
                continue

            homog = np.hstack([pts, np.ones((len(pts), 1), dtype=np.float64)])
            world_pts = (homog @ xform.T)[:, :3].astype(np.float32)

            idx_acc = prim.get("indices")
            if isinstance(idx_acc, int):
                raw_i = _read_accessor_array(gltf, bin_chunk, idx_acc).reshape(-1)
                tri_cnt = (len(raw_i) // 3) * 3
                if tri_cnt == 0:
                    continue
                faces = raw_i[:tri_cnt].reshape((-1, 3)).astype(np.int64)
            else:
                tri_cnt = (len(world_pts) // 3) * 3
                if tri_cnt == 0:
                    continue
                faces = np.arange(tri_cnt, dtype=np.int64).reshape((-1, 3))

            valid = (faces[:, 0] < len(world_pts)) & (faces[:, 1] < len(world_pts)) & (faces[:, 2] < len(world_pts))
            faces = faces[valid]
            if len(faces) == 0:
                continue

            tri_v = world_pts[faces]  # (F, 3, 3)

            # Determine base RGB per triangle (texture lookup -> material factor -> neutral clay)
            mat_idx = prim.get("material")
            tex_arr, mat_factor = mat_textures.get(mat_idx, (None, tuple(default_rgb)))
            uv_idx = attrs.get("TEXCOORD_0")
            if tex_arr is not None and isinstance(uv_idx, int):
                try:
                    uvs = _read_accessor_array(gltf, bin_chunk, uv_idx).astype(np.float32)
                    face_uv = uvs[faces].mean(axis=1)  # (F, 2)
                    th, tw = tex_arr.shape[0], tex_arr.shape[1]
                    u_px = np.clip((face_uv[:, 0] % 1.0) * (tw - 1), 0, tw - 1).astype(np.int32)
                    v_px = np.clip((face_uv[:, 1] % 1.0) * (th - 1), 0, th - 1).astype(np.int32)
                    face_rgb = tex_arr[v_px, u_px]
                except Exception:
                    face_rgb = np.broadcast_to(np.array(mat_factor, dtype=np.float32), (len(faces), 3)).copy()
            elif isinstance(mat_idx, int) and mat_idx in mat_textures:
                face_rgb = np.broadcast_to(np.array(mat_factor, dtype=np.float32), (len(faces), 3)).copy()
            else:
                face_rgb = np.broadcast_to(default_rgb, (len(faces), 3)).copy()

            all_tris_v.append(tri_v)
            all_tris_c.append(face_rgb)

    if not all_tris_v:
        return None

    tri_v = np.concatenate(all_tris_v, axis=0)
    tri_c = np.concatenate(all_tris_c, axis=0)

    # Fit inside normalized cube centered at origin
    pts_flat = tri_v.reshape(-1, 3)
    bmin = pts_flat.min(axis=0)
    bmax = pts_flat.max(axis=0)
    center = 0.5 * (bmin + bmax)
    max_ext = float(np.max(bmax - bmin))
    if max_ext < 1e-6:
        return None
    scale = 1.62 / max_ext
    tri_v = (tri_v - center[None, None, :]) * scale

    # Rotate 3/4 hero view: yaw = -24 deg around Y, pitch = +10 deg around X
    yaw = math.radians(-24.0)
    pitch = math.radians(10.0)
    cy, sy = math.cos(yaw), math.sin(yaw)
    cp, sp = math.cos(pitch), math.sin(pitch)
    rot_y = np.array([[cy, 0.0, sy], [0.0, 1.0, 0.0], [-sy, 0.0, cy]], dtype=np.float32)
    rot_x = np.array([[1.0, 0.0, 0.0], [0.0, cp, -sp], [0.0, sp, cp]], dtype=np.float32)
    rot = rot_x @ rot_y
    tri_v = tri_v @ rot.T

    # Compute face normals and backface-cull
    e1 = tri_v[:, 1] - tri_v[:, 0]
    e2 = tri_v[:, 2] - tri_v[:, 0]
    norms = np.cross(e1, e2)
    nlen = np.linalg.norm(norms, axis=1, keepdims=True)
    valid_n = nlen[:, 0] > 1e-9
    tri_v = tri_v[valid_n]
    tri_c = tri_c[valid_n]
    norms = norms[valid_n] / nlen[valid_n]

    front = norms[:, 2] >= -0.15
    if np.any(front):
        tri_v = tri_v[front]
        tri_c = tri_c[front]
        norms = norms[front]

    # Deterministic stride subsample if huge mesh (>14k visible faces) for <90ms render time
    max_faces = 14000
    if len(tri_v) > max_faces:
        step = max(2, len(tri_v) // max_faces)
        idx_sub = np.arange(0, len(tri_v), step, dtype=np.int64)[:max_faces]
        tri_v = tri_v[idx_sub]
        tri_c = tri_c[idx_sub]
        norms = norms[idx_sub]

    # Depth sort painter's order (far -> near)
    z_order = np.argsort(tri_v[:, :, 2].mean(axis=1))
    tri_v = tri_v[z_order]
    tri_c = tri_c[z_order]
    norms = norms[z_order]

    # Dual studio lighting (key + cyan rim)
    key_dir = np.array([0.45, 0.55, 0.70], dtype=np.float32)
    key_dir /= np.linalg.norm(key_dir)
    rim_dir = np.array([-0.65, 0.35, -0.55], dtype=np.float32)
    rim_dir /= np.linalg.norm(rim_dir)

    diff = np.maximum(0.0, norms @ key_dir)[:, None]
    rim = (np.maximum(0.0, np.abs(norms @ rim_dir) * 0.65 - 0.15))[:, None] * 0.32
    shade = 0.28 + 0.72 * diff
    rim_col = np.array([45.0, 120.0, 165.0], dtype=np.float32)[None, :]
    shaded = np.clip(tri_c * shade + rim_col * rim, 0, 255).astype(np.uint8)

    # Orthographic projection onto Canvas
    sx = size * (0.5 + tri_v[:, :, 0] * 0.44)
    sy = size * (0.50 - tri_v[:, :, 1] * 0.44)

    img = _studio_bg(size)
    draw = ImageDraw.Draw(img, "RGBA")

    # Subtle ground shadow ellipse under lowest projected vertex
    y_bot = min(float(size * 0.92), float(sy.max()) + size * 0.015)
    draw.ellipse(
        [size * 0.24, y_bot - size * 0.04, size * 0.76, y_bot + size * 0.045],
        fill=(6, 9, 15, 165),
    )

    sx_l = sx.tolist()
    sy_l = sy.tolist()
    cols = shaded.tolist()
    poly = draw.polygon
    for i in range(len(cols)):
        px = sx_l[i]
        py = sy_l[i]
        rgb = cols[i]
        poly([(px[0], py[0]), (px[1], py[1]), (px[2], py[2])], fill=(rgb[0], rgb[1], rgb[2], 255))

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def render_fallback_mesh_icon(ext: str = "3D", size: int = 256) -> bytes:
    """Render a crisp isometric wireframe cube badge for non-GLB meshes (FBX/OBJ/etc.)."""
    img = _studio_bg(size)
    draw = ImageDraw.Draw(img, "RGBA")
    cx, cy = size * 0.5, size * 0.47
    r = size * 0.25

    top = (cx, cy - r)
    ur = (cx + r * 0.87, cy - r * 0.5)
    ul = (cx - r * 0.87, cy - r * 0.5)
    mid = (cx, cy)
    lr = (cx + r * 0.87, cy + r * 0.5)
    ll = (cx - r * 0.87, cy + r * 0.5)
    bot = (cx, cy + r)

    draw.polygon([top, ur, mid, ul], fill=(56, 189, 248, 52), outline=(56, 189, 248, 220))
    draw.polygon([ul, mid, bot, ll], fill=(34, 211, 238, 32), outline=(56, 189, 248, 190))
    draw.polygon([mid, ur, lr, bot], fill=(14, 116, 144, 42), outline=(56, 189, 248, 190))

    label = (ext or "3D").upper().lstrip(".")[:6]
    draw.rounded_rectangle(
        [size * 0.30, size * 0.78, size * 0.70, size * 0.90],
        radius=max(4, size // 32),
        fill=(15, 23, 42, 220),
        outline=(56, 189, 248, 150),
    )
    try:
        draw.text((size * 0.5, size * 0.84), label, fill=(186, 230, 253, 255), anchor="mm")
    except TypeError:
        draw.text((size * 0.42, size * 0.80), label, fill=(186, 230, 253, 255))

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()
