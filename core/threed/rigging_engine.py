"""
core/threed/rigging_engine.py
Built-in zero-download Humanoid Auto-Rigger, geometry-aware landmark estimator,
topology-aware geodesic/capsule skin weighting, custom bone & painted-weight baking,
procedural MMD stress-test animation generator, and glTF 2.0 skeleton inspector.
"""
from __future__ import annotations

import base64
import copy
import math
import struct
from typing import Any, Optional

import numpy as np
from scipy import sparse
from scipy.sparse.csgraph import dijkstra
from scipy.spatial import cKDTree

from core.modelhub import glb

# 22-bone standard humanoid hierarchy: (canonical_id, parent_canonical_id, head_lm, tail_lm)
BONE_TREE: list[tuple[str, Optional[str], str, str]] = [
    ("hips", None, "hips", "spine"),
    ("spine", "hips", "spine", "chest"),
    ("chest", "spine", "chest", "neck"),
    ("upper_chest", "chest", "chest", "neck"),
    ("neck", "upper_chest", "neck", "head"),
    ("head", "neck", "head", "head_top"),
    ("left_shoulder", "upper_chest", "chest", "left_shoulder"),
    ("left_upper_arm", "left_shoulder", "left_shoulder", "left_elbow"),
    ("left_lower_arm", "left_upper_arm", "left_elbow", "left_wrist"),
    ("left_hand", "left_lower_arm", "left_wrist", "_left_hand_tip"),
    ("right_shoulder", "upper_chest", "chest", "right_shoulder"),
    ("right_upper_arm", "right_shoulder", "right_shoulder", "right_elbow"),
    ("right_lower_arm", "right_upper_arm", "right_elbow", "right_wrist"),
    ("right_hand", "right_lower_arm", "right_wrist", "_right_hand_tip"),
    ("left_upper_leg", "hips", "left_hip", "left_knee"),
    ("left_lower_leg", "left_upper_leg", "left_knee", "left_ankle"),
    ("left_foot", "left_lower_leg", "left_ankle", "_left_toe"),
    ("left_toes", "left_foot", "_left_toe", "_left_toe_tip"),
    ("right_upper_leg", "hips", "right_hip", "right_knee"),
    ("right_lower_leg", "right_upper_leg", "right_knee", "right_ankle"),
    ("right_foot", "right_lower_leg", "right_ankle", "_right_toe"),
    ("right_toes", "right_foot", "_right_toe", "_right_toe_tip"),
]

BONE_CONVENTIONS: dict[str, dict[str, str]] = {
    "unity_humanoid": {
        "hips": "Hips",
        "spine": "Spine",
        "chest": "Chest",
        "upper_chest": "UpperChest",
        "neck": "Neck",
        "head": "Head",
        "left_shoulder": "LeftShoulder",
        "left_upper_arm": "LeftUpperArm",
        "left_lower_arm": "LeftLowerArm",
        "left_hand": "LeftHand",
        "right_shoulder": "RightShoulder",
        "right_upper_arm": "RightUpperArm",
        "right_lower_arm": "RightLowerArm",
        "right_hand": "RightHand",
        "left_upper_leg": "LeftUpperLeg",
        "left_lower_leg": "LeftLowerLeg",
        "left_foot": "LeftFoot",
        "left_toes": "LeftToes",
        "right_upper_leg": "RightUpperLeg",
        "right_lower_leg": "RightLowerLeg",
        "right_foot": "RightFoot",
        "right_toes": "RightToes",
    },
    "mixamo": {
        "hips": "mixamorig:Hips",
        "spine": "mixamorig:Spine",
        "chest": "mixamorig:Spine1",
        "upper_chest": "mixamorig:Spine2",
        "neck": "mixamorig:Neck",
        "head": "mixamorig:Head",
        "left_shoulder": "mixamorig:LeftShoulder",
        "left_upper_arm": "mixamorig:LeftArm",
        "left_lower_arm": "mixamorig:LeftForeArm",
        "left_hand": "mixamorig:LeftHand",
        "right_shoulder": "mixamorig:RightShoulder",
        "right_upper_arm": "mixamorig:RightArm",
        "right_lower_arm": "mixamorig:RightForeArm",
        "right_hand": "mixamorig:RightHand",
        "left_upper_leg": "mixamorig:LeftUpLeg",
        "left_lower_leg": "mixamorig:LeftLeg",
        "left_foot": "mixamorig:LeftFoot",
        "left_toes": "mixamorig:LeftToeBase",
        "right_upper_leg": "mixamorig:RightUpLeg",
        "right_lower_leg": "mixamorig:RightLeg",
        "right_foot": "mixamorig:RightFoot",
        "right_toes": "mixamorig:RightToeBase",
    },
    "unreal_mannequin": {
        "hips": "pelvis",
        "spine": "spine_01",
        "chest": "spine_02",
        "upper_chest": "spine_03",
        "neck": "neck_01",
        "head": "head",
        "left_shoulder": "clavicle_l",
        "left_upper_arm": "upperarm_l",
        "left_lower_arm": "lowerarm_l",
        "left_hand": "hand_l",
        "right_shoulder": "clavicle_r",
        "right_upper_arm": "upperarm_r",
        "right_lower_arm": "lowerarm_r",
        "right_hand": "hand_r",
        "left_upper_leg": "thigh_l",
        "left_lower_leg": "calf_l",
        "left_foot": "foot_l",
        "left_toes": "ball_l",
        "right_upper_leg": "thigh_r",
        "right_lower_leg": "calf_r",
        "right_foot": "foot_r",
        "right_toes": "ball_r",
    },
}

_CANONICAL_SET: set[str] = {b[0] for b in BONE_TREE}
_NAME_TO_CANONICAL: dict[str, str] = {}
_NORM_TO_CANONICAL: dict[str, str] = {}
for _conv in BONE_CONVENTIONS.values():
    for _can, _bname in _conv.items():
        _NAME_TO_CANONICAL[_bname] = _can
        _NORM_TO_CANONICAL["".join(c for c in _bname.lower() if c.isalnum())] = _can
        _NORM_TO_CANONICAL["".join(c for c in _can.lower() if c.isalnum())] = _can

_TORSO_BONES = {"hips", "spine", "chest", "upper_chest", "neck", "head"}
_LEFT_ARM_BONES = {"left_shoulder", "left_upper_arm", "left_lower_arm", "left_hand"}
_RIGHT_ARM_BONES = {"right_shoulder", "right_upper_arm", "right_lower_arm", "right_hand"}
_LEFT_LEG_BONES = {"left_upper_leg", "left_lower_leg", "left_foot", "left_toes"}
_RIGHT_LEG_BONES = {"right_upper_leg", "right_lower_leg", "right_foot", "right_toes"}


def _infer_canonical(name: str, explicit: Optional[str] = None) -> Optional[str]:
    if explicit and explicit in _CANONICAL_SET:
        return explicit
    if name in _NAME_TO_CANONICAL:
        return _NAME_TO_CANONICAL[name]
    norm = "".join(c for c in name.lower() if c.isalnum())
    return _NORM_TO_CANONICAL.get(norm)


# ---------------------------------------------------------------------------
# Node Transforms & World-Space Mesh Extraction
# ---------------------------------------------------------------------------

def _quat_to_mat4(q: list[float]) -> np.ndarray:
    x, y, z, w = [float(v) for v in q]
    xx, yy, zz = x * x, y * y, z * z
    xy, xz, yz = x * y, x * z, y * z
    wx, wy, wz = w * x, w * y, w * z
    return np.array([
        [1.0 - 2.0 * (yy + zz), 2.0 * (xy - wz),       2.0 * (xz + wy),       0.0],
        [2.0 * (xy + wz),       1.0 - 2.0 * (xx + zz), 2.0 * (yz - wx),       0.0],
        [2.0 * (xz - wy),       2.0 * (yz + wx),       1.0 - 2.0 * (xx + yy), 0.0],
        [0.0,                   0.0,                   0.0,                   1.0],
    ], dtype=np.float64)


def _node_local_matrix(node: dict[str, Any]) -> np.ndarray:
    if isinstance(node.get("matrix"), list) and len(node["matrix"]) == 16:
        # glTF matrices are column-major -> reshape(4,4).T gives standard row-vector math M * [x,y,z,1]^T
        return np.array(node["matrix"], dtype=np.float64).reshape((4, 4)).T
    m = np.eye(4, dtype=np.float64)
    if isinstance(node.get("scale"), list) and len(node["scale"]) == 3:
        sx, sy, sz = [float(v) for v in node["scale"]]
        m = np.diag([sx, sy, sz, 1.0]) @ m
    if isinstance(node.get("rotation"), list) and len(node["rotation"]) == 4:
        m = _quat_to_mat4(node["rotation"]) @ m
    if isinstance(node.get("translation"), list) and len(node["translation"]) == 3:
        t = np.eye(4, dtype=np.float64)
        t[0:3, 3] = [float(v) for v in node["translation"]]
        m = t @ m
    return m


def _compute_world_matrices(gltf: dict[str, Any]) -> dict[int, np.ndarray]:
    nodes = gltf.get("nodes", [])
    scenes = gltf.get("scenes", [])
    roots = list(scenes[gltf.get("scene", 0) or 0].get("nodes", [])) if scenes else list(range(len(nodes)))
    if not roots and nodes:
        roots = [0]

    world: dict[int, np.ndarray] = {}

    def _visit(idx: int, parent_m: np.ndarray) -> None:
        if not (0 <= idx < len(nodes)) or idx in world:
            return
        cur = parent_m @ _node_local_matrix(nodes[idx])
        world[idx] = cur
        for child in nodes[idx].get("children", []) or []:
            _visit(child, cur)

    ident = np.eye(4, dtype=np.float64)
    for r in roots:
        _visit(r, ident)
    for i in range(len(nodes)):
        if i not in world:
            world[i] = _node_local_matrix(nodes[i])
    return world


def _read_accessor_array(gltf: dict[str, Any], bin_chunk: bytes, acc_idx: int) -> np.ndarray:
    accessors = gltf.get("accessors", [])
    views = gltf.get("bufferViews", [])
    acc = accessors[acc_idx]
    bv = views[acc["bufferView"]]
    comp_map = {5120: "i1", 5121: "u1", 5122: "i2", 5123: "u2", 5125: "u4", 5126: "f4"}
    type_counts = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}
    dt = np.dtype("<" + comp_map[acc["componentType"]])
    n_comp = type_counts[acc["type"]]
    count = int(acc["count"])
    stride = int(bv.get("byteStride") or (dt.itemsize * n_comp))
    base = int(bv.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))

    if stride == dt.itemsize * n_comp:
        arr = np.frombuffer(bin_chunk, dtype=dt, count=count * n_comp, offset=base)
        return arr.reshape((count, n_comp)) if n_comp > 1 else arr.copy()

    out = np.empty((count, n_comp), dtype=dt)
    for i in range(count):
        off = base + i * stride
        out[i] = np.frombuffer(bin_chunk, dtype=dt, count=n_comp, offset=off)
    return out if n_comp > 1 else out.reshape((count,))


def _extract_world_positions(gltf: dict[str, Any], bin_chunk: bytes) -> np.ndarray:
    world_mats = _compute_world_matrices(gltf)
    nodes = gltf.get("nodes", [])
    meshes = gltf.get("meshes", [])
    chunks: list[np.ndarray] = []

    mesh_to_mat: dict[int, np.ndarray] = {}
    for n_idx, nd in enumerate(nodes):
        m_idx = nd.get("mesh")
        if isinstance(m_idx, int) and m_idx not in mesh_to_mat:
            mesh_to_mat[m_idx] = world_mats.get(n_idx, np.eye(4, dtype=np.float64))

    for m_idx, mesh in enumerate(meshes):
        mat = mesh_to_mat.get(m_idx, np.eye(4, dtype=np.float64))
        for prim in mesh.get("primitives", []):
            pos_idx = prim.get("attributes", {}).get("POSITION")
            if not isinstance(pos_idx, int):
                continue
            pts = _read_accessor_array(gltf, bin_chunk, pos_idx).astype(np.float64)
            homog = np.hstack([pts, np.ones((len(pts), 1), dtype=np.float64)])
            world_pts = (homog @ mat.T)[:, :3]
            chunks.append(world_pts)

    return np.vstack(chunks) if chunks else np.zeros((0, 3), dtype=np.float64)


# ---------------------------------------------------------------------------
# Geometry-Aware Humanoid Landmark Estimation
# ---------------------------------------------------------------------------

def estimate_humanoid_landmarks(glb_bytes: bytes) -> dict[str, Any]:
    """Analyze actual GLB silhouette & slice centroids to estimate humanoid landmarks."""
    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    pts = _extract_world_positions(gltf, bin_chunk)
    stats = glb._glb_stats(glb_bytes)

    if len(pts) == 0:
        bmin = np.array([-0.5, 0.0, -0.2], dtype=np.float64)
        bmax = np.array([0.5, 1.75, 0.2], dtype=np.float64)
    else:
        bmin = pts.min(axis=0)
        bmax = pts.max(axis=0)

    ext = np.maximum(bmax - bmin, np.array([0.1, 0.1, 0.1]))
    y0 = float(bmin[1])
    h = float(ext[1])
    half_w = float(0.5 * ext[0])

    # Estimate torso X centerline robustly from core upper body so asymmetric poses/props don't skew it
    cx = float(0.5 * (bmin[0] + bmax[0]))
    cz_global = float(0.5 * (bmin[2] + bmax[2]))
    if len(pts) > 20:
        core_mask = (pts[:, 1] >= y0 + 0.55 * h) & (pts[:, 1] <= y0 + 0.96 * h)
        core = pts[core_mask]
        if len(core) >= 8:
            x15, x85 = np.percentile(core[:, 0], [15, 85])
            trimmed = core[(core[:, 0] >= x15) & (core[:, 0] <= x85)]
            if len(trimmed) >= 4:
                cx = float(np.median(trimmed[:, 0]))
            cz_global = float(np.median(core[:, 2]))

    def _slice_pts(
        y_lo: float,
        y_hi: float,
        x_lo: Optional[float] = None,
        x_hi: Optional[float] = None,
    ) -> np.ndarray:
        if len(pts) == 0:
            return np.zeros((0, 3), dtype=np.float64)
        mask = (pts[:, 1] >= y0 + y_lo * h) & (pts[:, 1] <= y0 + y_hi * h)
        if x_lo is not None:
            mask &= pts[:, 0] >= x_lo
        if x_hi is not None:
            mask &= pts[:, 0] <= x_hi
        return pts[mask]

    def _slice_median_xz(
        y_lo: float,
        y_hi: float,
        x_lo: Optional[float] = None,
        x_hi: Optional[float] = None,
        fallback_x: Optional[float] = None,
        fallback_z: Optional[float] = None,
    ) -> tuple[float, float, int]:
        band = _slice_pts(y_lo, y_hi, x_lo, x_hi)
        if len(band) < 3:
            return (
                float(cx if fallback_x is None else fallback_x),
                float(cz_global if fallback_z is None else fallback_z),
                len(band),
            )
        return float(np.median(band[:, 0])), float(np.median(band[:, 2])), len(band)

    # Detect character forward axis (+Z vs -Z) from foot protrusion relative to ankle center
    ankle_all = _slice_pts(0.06, 0.12)
    foot_all = _slice_pts(0.0, 0.048)
    ankle_all_z = float(np.median(ankle_all[:, 2])) if len(ankle_all) >= 4 else cz_global
    forward_sign = 1.0
    if len(foot_all) >= 6:
        z5, z95 = np.percentile(foot_all[:, 2], [5, 95])
        pos_protrusion = float(z95 - ankle_all_z)
        neg_protrusion = float(ankle_all_z - z5)
        if neg_protrusion > pos_protrusion * 1.18:
            forward_sign = -1.0

    # Per-slice torso & head Z centroids inside core cylinder so capes/hair do not pull spine back
    _, hips_z, _ = _slice_median_xz(0.48, 0.55, cx - 0.16 * h, cx + 0.16 * h, fallback_z=cz_global)
    _, spine_z, _ = _slice_median_xz(0.57, 0.64, cx - 0.16 * h, cx + 0.16 * h, fallback_z=hips_z)
    _, chest_z, _ = _slice_median_xz(0.69, 0.77, cx - 0.16 * h, cx + 0.16 * h, fallback_z=spine_z)
    _, neck_z, _ = _slice_median_xz(0.81, 0.86, cx - 0.10 * h, cx + 0.10 * h, fallback_z=chest_z)
    _, head_z, _ = _slice_median_xz(0.87, 0.95, cx - 0.14 * h, cx + 0.14 * h, fallback_z=neck_z)

    # Core torso half-width to prevent wide skirts from pushing hips outward
    waist_core = _slice_pts(0.48, 0.60, cx - 0.25 * h, cx + 0.25 * h)
    torso_half = (
        max(0.07 * h, float(np.percentile(np.abs(waist_core[:, 0] - cx), 85)))
        if len(waist_core) >= 6
        else 0.12 * h
    )

    # Separate Left (+X) and Right (-X) leg slice analysis
    leg_margin = 0.004 * h
    l_ank_x, l_ank_z, l_ank_n = _slice_median_xz(0.04, 0.11, cx + leg_margin, None, fallback_x=cx + 0.065 * h, fallback_z=hips_z)
    r_ank_x, r_ank_z, r_ank_n = _slice_median_xz(0.04, 0.11, None, cx - leg_margin, fallback_x=cx - 0.065 * h, fallback_z=hips_z)
    l_kne_x, l_kne_z, l_kne_n = _slice_median_xz(0.24, 0.31, cx + leg_margin, None, fallback_x=l_ank_x, fallback_z=hips_z)
    r_kne_x, r_kne_z, r_kne_n = _slice_median_xz(0.24, 0.31, None, cx - leg_margin, fallback_x=r_ank_x, fallback_z=hips_z)
    l_thi_x, l_thi_z, l_thi_n = _slice_median_xz(0.38, 0.46, cx + leg_margin, cx + 0.22 * h, fallback_x=cx + 0.065 * h, fallback_z=hips_z)
    r_thi_x, r_thi_z, r_thi_n = _slice_median_xz(0.38, 0.46, cx - 0.22 * h, cx - leg_margin, fallback_x=cx - 0.065 * h, fallback_z=hips_z)

    def _sym_mag(l_val: float, r_val: float, l_n: int, r_n: int, lo: float, hi: float, default: float) -> float:
        mags = []
        if l_n >= 3:
            mags.append(abs(l_val - cx))
        if r_n >= 3:
            mags.append(abs(cx - r_val))
        mag = float(np.mean(mags)) if mags else default
        return max(lo, min(hi, mag))

    hip_x_mag = _sym_mag(l_thi_x, r_thi_x, l_thi_n, r_thi_n, 0.045 * h, min(0.105 * h, 0.72 * torso_half), 0.065 * h)
    knee_x_mag = _sym_mag(l_kne_x, r_kne_x, l_kne_n, r_kne_n, 0.035 * h, 0.13 * h, hip_x_mag)
    ankle_x_mag = _sym_mag(l_ank_x, r_ank_x, l_ank_n, r_ank_n, 0.035 * h, 0.15 * h, hip_x_mag)

    l_knee_z = (l_kne_z if l_kne_n >= 3 else r_kne_z) + 0.006 * forward_sign * h
    r_knee_z = (r_kne_z if r_kne_n >= 3 else l_kne_z) + 0.006 * forward_sign * h
    l_ankle_z = l_ank_z if l_ank_n >= 3 else (r_ank_z if r_ank_n >= 3 else hips_z)
    r_ankle_z = r_ank_z if r_ank_n >= 3 else l_ankle_z

    def _foot_toe_z(x_lo: Optional[float], x_hi: Optional[float], ank_z: float) -> float:
        band = _slice_pts(0.0, 0.048, x_lo, x_hi)
        if len(band) >= 4:
            target = float(np.percentile(band[:, 2], 82 if forward_sign > 0 else 18))
            offset = (target - ank_z) * forward_sign
            offset = max(0.04 * h, min(0.12 * h, offset))
            return ank_z + forward_sign * offset
        return ank_z + forward_sign * 0.08 * h

    l_toe_z = _foot_toe_z(cx + leg_margin, None, l_ankle_z)
    r_toe_z = _foot_toe_z(None, cx - leg_margin, r_ankle_z)

    # Shoulder half-width from ribcage/armpit band (0.68..0.77*h)
    rib_band = _slice_pts(0.68, 0.77, cx - 0.20 * h, cx + 0.20 * h)
    if len(rib_band) >= 6:
        sh_est = float(np.percentile(np.abs(rib_band[:, 0] - cx), 75))
        shoulder_half = max(0.085 * h, min(0.145 * h, sh_est))
    else:
        shoulder_half = max(0.085 * h, min(0.145 * h, half_w * 0.32))

    # Radial-bucket arm tracing (handles A-pose, T-pose, raised arms while ignoring skirts/capes)
    def _trace_arm(side_sign: float) -> tuple[float, float, float, float, float, bool]:
        if len(pts) < 10:
            w_d = max(shoulder_half + 0.16 * h, half_w * 0.85)
            return 0.5 * (shoulder_half + w_d), y0 + 0.71 * h, chest_z, w_d, y0 + 0.61 * h, chest_z, False  # type: ignore[return-value]
        arm_band = _slice_pts(0.40, 0.88)
        if side_sign > 0:
            side_pts = arm_band[arm_band[:, 0] > cx + shoulder_half * 1.05]
        else:
            side_pts = arm_band[arm_band[:, 0] < cx - shoulder_half * 1.05]

        if len(side_pts) < 8:
            w_d = max(shoulder_half + 0.14 * h, half_w * 0.78)
            return (
                0.5 * (shoulder_half + w_d),
                y0 + 0.70 * h,
                chest_z,
                w_d,
                y0 + 0.58 * h,
                chest_z,
                False,
            )

        lat = np.abs(side_pts[:, 0] - cx)
        max_lat = float(np.percentile(lat, 96))
        if max_lat <= shoulder_half + 0.06 * h:
            w_d = shoulder_half + 0.10 * h
            return (
                0.5 * (shoulder_half + w_d),
                y0 + 0.68 * h,
                chest_z,
                w_d,
                y0 + 0.54 * h,
                chest_z,
                False,
            )

        edges = np.linspace(shoulder_half * 1.05, max_lat, 9)
        prev_y = y0 + 0.79 * h
        traced_chunks: list[np.ndarray] = []
        bucket_stats: list[tuple[float, float, float]] = []
        for bi in range(8):
            in_b = side_pts[(lat >= edges[bi]) & (lat <= edges[bi + 1])]
            if len(in_b) == 0:
                continue
            close_y = in_b[np.abs(in_b[:, 1] - prev_y) <= 0.18 * h]
            use_pts = close_y if len(close_y) >= 2 else in_b
            prev_y = float(np.median(use_pts[:, 1]))
            bucket_stats.append((
                float(0.5 * (edges[bi] + edges[bi + 1])),
                prev_y,
                float(np.median(use_pts[:, 2])),
            ))
            traced_chunks.append(use_pts)

        if not traced_chunks:
            w_d = max(shoulder_half + 0.14 * h, max_lat)
            return 0.5 * (shoulder_half + w_d), y0 + 0.70 * h, chest_z, w_d, y0 + 0.58 * h, chest_z, False

        traced = np.vstack(traced_chunks)
        t_lat = np.abs(traced[:, 0] - cx)
        wrist_dist = max(shoulder_half + 0.08 * h, float(np.percentile(t_lat, 90)))
        span = max(0.08 * h, wrist_dist - shoulder_half)
        elbow_dist = shoulder_half + 0.48 * span

        near_wrist = traced[(t_lat >= shoulder_half + 0.78 * span) & (t_lat <= shoulder_half + 0.96 * span)]
        if len(near_wrist) >= 2:
            w_y = float(np.median(near_wrist[:, 1]))
            w_z = float(np.median(near_wrist[:, 2]))
        else:
            w_y = bucket_stats[-1][1]
            w_z = bucket_stats[-1][2]

        near_elbow = traced[np.abs(t_lat - elbow_dist) <= 0.15 * span]
        if len(near_elbow) >= 2:
            e_y = float(np.median(near_elbow[:, 1]))
            e_z = float(np.median(near_elbow[:, 2]))
        else:
            e_y = 0.5 * ((y0 + 0.79 * h) + w_y)
            e_z = 0.5 * (chest_z + w_z)

        return elbow_dist, e_y, e_z, wrist_dist, w_y, w_z, True

    l_ed, l_ey, l_ez, l_wd, l_wy, l_wz, l_ok = _trace_arm(1.0)
    r_ed, r_ey, r_ez, r_wd, r_wy, r_wz, r_ok = _trace_arm(-1.0)

    if l_ok and r_ok:
        wrist_x = 0.5 * (l_wd + r_wd)
        elbow_x = 0.5 * (l_ed + r_ed)
        l_wy = r_wy = 0.5 * (l_wy + r_wy)
        l_ey = r_ey = 0.5 * (l_ey + r_ey)
        arm_z_e = 0.5 * (l_ez + r_ez)
        arm_z_w = 0.5 * (l_wz + r_wz)
    elif l_ok:
        wrist_x, elbow_x = l_wd, l_ed
        r_wy, r_ey = l_wy, l_ey
        arm_z_e, arm_z_w = l_ez, l_wz
    elif r_ok:
        wrist_x, elbow_x = r_wd, r_ed
        l_wy, l_ey = r_wy, r_ey
        arm_z_e, arm_z_w = r_ez, r_wz
    else:
        wrist_x = max(shoulder_half + 0.14 * h, half_w * 0.85)
        elbow_x = 0.5 * (shoulder_half + wrist_x)
        l_ey = r_ey = y0 + 0.70 * h
        l_wy = r_wy = y0 + 0.58 * h
        arm_z_e = arm_z_w = chest_z

    toe_y = y0 + 0.014 * h
    ankle_y = y0 + 0.055 * h

    landmarks = {
        "hips": [round(cx, 5), round(y0 + 0.51 * h, 5), round(hips_z, 5)],
        "spine": [round(cx, 5), round(y0 + 0.60 * h, 5), round(spine_z, 5)],
        "chest": [round(cx, 5), round(y0 + 0.73 * h, 5), round(chest_z, 5)],
        "neck": [round(cx, 5), round(y0 + 0.825 * h, 5), round(neck_z, 5)],
        "head": [round(cx, 5), round(y0 + 0.872 * h, 5), round(head_z, 5)],
        "head_top": [round(cx, 5), round(y0 + 0.99 * h, 5), round(head_z, 5)],
        "left_shoulder": [round(cx + shoulder_half, 5), round(y0 + 0.79 * h, 5), round(chest_z, 5)],
        "left_elbow": [round(cx + elbow_x, 5), round(l_ey, 5), round(arm_z_e, 5)],
        "left_wrist": [round(cx + wrist_x, 5), round(l_wy, 5), round(arm_z_w, 5)],
        "right_shoulder": [round(cx - shoulder_half, 5), round(y0 + 0.79 * h, 5), round(chest_z, 5)],
        "right_elbow": [round(cx - elbow_x, 5), round(r_ey, 5), round(arm_z_e, 5)],
        "right_wrist": [round(cx - wrist_x, 5), round(r_wy, 5), round(arm_z_w, 5)],
        "left_hip": [round(cx + hip_x_mag, 5), round(y0 + 0.48 * h, 5), round(hips_z, 5)],
        "left_knee": [round(cx + knee_x_mag, 5), round(y0 + 0.275 * h, 5), round(l_knee_z, 5)],
        "left_ankle": [round(cx + ankle_x_mag, 5), round(ankle_y, 5), round(l_ankle_z, 5)],
        "left_toe": [round(cx + ankle_x_mag, 5), round(toe_y, 5), round(l_toe_z, 5)],
        "right_hip": [round(cx - hip_x_mag, 5), round(y0 + 0.48 * h, 5), round(hips_z, 5)],
        "right_knee": [round(cx - knee_x_mag, 5), round(y0 + 0.275 * h, 5), round(r_knee_z, 5)],
        "right_ankle": [round(cx - ankle_x_mag, 5), round(ankle_y, 5), round(r_ankle_z, 5)],
        "right_toe": [round(cx - ankle_x_mag, 5), round(toe_y, 5), round(r_toe_z, 5)],
    }

    return {
        "landmarks": landmarks,
        "bounds": {
            "min": [round(float(v), 5) for v in bmin],
            "max": [round(float(v), 5) for v in bmax],
            "size": [round(float(v), 5) for v in ext],
        },
        "stats": stats,
        "forward_sign": float(forward_sign),
    }


def _resolve_full_landmarks(
    landmarks: dict[str, list[float]],
    *,
    bmin_y: Optional[float] = None,
    forward_sign: float = 1.0,
) -> dict[str, np.ndarray]:
    lm = {k: np.array(v, dtype=np.float64) for k, v in landmarks.items()}
    height = max(0.2, float(lm["head_top"][1] - lm["left_ankle"][1]))
    f_sign = -1.0 if float(forward_sign) < 0 else 1.0

    for side in ("left", "right"):
        elbow = lm[f"{side}_elbow"]
        wrist = lm[f"{side}_wrist"]
        arm_dir = wrist - elbow
        norm = float(np.linalg.norm(arm_dir))
        if norm > 1e-6:
            arm_dir = arm_dir / norm
        else:
            arm_dir = np.array([1.0 if side == "left" else -1.0, -0.3, 0.0])
        lm[f"_{side}_hand_tip"] = wrist + arm_dir * (0.08 * height)

        ankle = lm[f"{side}_ankle"]
        toe_key = f"{side}_toe"
        if toe_key in lm:
            toe = lm[toe_key].copy()
            toe_dir = toe[2] - ankle[2]
            dz = 0.05 * height if toe_dir >= 0 else -0.05 * height
            toe_tip = np.array([toe[0], toe[1] - 0.004 * height, toe[2] + dz], dtype=np.float64)
        else:
            # Never clamp to 0.0 — ungrounded meshes often start around Y = -1.0!
            if bmin_y is not None and float(bmin_y) <= float(ankle[1]):
                y_ground = float(bmin_y)
            else:
                y_ground = float(ankle[1] - 0.055 * height)
            toe = np.array(
                [ankle[0], y_ground + 0.014 * height, ankle[2] + f_sign * 0.08 * height],
                dtype=np.float64,
            )
            toe_tip = np.array(
                [ankle[0], y_ground + 0.010 * height, ankle[2] + f_sign * 0.13 * height],
                dtype=np.float64,
            )
        lm[f"_{side}_toe"] = toe
        lm[f"_{side}_toe_tip"] = toe_tip
    return lm


def build_bone_specs(
    landmarks: dict[str, list[float]],
    bone_naming: str = "unity_humanoid",
    *,
    bmin_y: Optional[float] = None,
    forward_sign: float = 1.0,
) -> list[dict[str, Any]]:
    """Build 22 skeletal bone definitions with world head/tail and selected engine names."""
    naming = BONE_CONVENTIONS.get(bone_naming, BONE_CONVENTIONS["unity_humanoid"])
    lm = _resolve_full_landmarks(landmarks, bmin_y=bmin_y, forward_sign=forward_sign)
    specs: list[dict[str, Any]] = []
    uc_head = 0.5 * (lm["chest"] + lm["neck"])
    cx_chest = float(lm["chest"][0])
    cz_chest = float(lm["chest"][2])
    collar_y = float(uc_head[1] + 0.30 * (lm["neck"][1] - uc_head[1]))
    for canonical, parent_c, head_k, tail_k in BONE_TREE:
        head = lm[head_k]
        tail = lm[tail_k]
        if canonical == "chest":
            tail = uc_head
        elif canonical == "upper_chest":
            head = uc_head
            tail = lm["neck"]
        elif canonical == "left_shoulder":
            head = np.array([
                cx_chest + 0.40 * (float(lm["left_shoulder"][0]) - cx_chest),
                collar_y,
                cz_chest,
            ], dtype=np.float64)
        elif canonical == "right_shoulder":
            head = np.array([
                cx_chest + 0.40 * (float(lm["right_shoulder"][0]) - cx_chest),
                collar_y,
                cz_chest,
            ], dtype=np.float64)
        specs.append({
            "id": canonical,
            "canonical": canonical,
            "name": naming.get(canonical, canonical),
            "parent": parent_c,
            "head": [float(v) for v in head],
            "tail": [float(v) for v in tail],
        })
    return specs


def build_custom_bone_specs(custom_bones: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Validate, resolve parents, and topologically order user-defined bone hierarchies."""
    if not custom_bones:
        raise ValueError("custom_bones list cannot be empty.")

    raw_items: list[dict[str, Any]] = []
    seen_names: set[str] = set()
    by_lookup: dict[str, dict[str, Any]] = {}

    for idx, b in enumerate(custom_bones):
        bname = str(b.get("name") or b.get("canonical") or b.get("id") or f"Bone_{idx}").strip()
        while bname in seen_names:
            bname = f"{bname}_{idx}"
        seen_names.add(bname)

        bid = str(b.get("id") or b.get("canonical") or bname)
        can = _infer_canonical(bname, b.get("canonical"))
        head_raw = b.get("head") or [0.0, 0.0, 0.0]
        tail_raw = b.get("tail")
        head = [float(head_raw[0]), float(head_raw[1]), float(head_raw[2])]
        if isinstance(tail_raw, (list, tuple)) and len(tail_raw) == 3:
            tail = [float(tail_raw[0]), float(tail_raw[1]), float(tail_raw[2])]
        else:
            tail = [head[0], head[1] + 0.08, head[2]]

        item = {
            "id": bid,
            "canonical": can,
            "name": bname,
            "parent_raw": b.get("parent"),
            "parent": None,
            "head": head,
            "tail": tail,
        }
        raw_items.append(item)
        by_lookup[bid] = item
        by_lookup[bname] = item
        if can and can not in by_lookup:
            by_lookup[can] = item

    # Resolve valid parent IDs without self-loops
    for item in raw_items:
        p_raw = item["parent_raw"]
        if p_raw:
            p_item = by_lookup.get(str(p_raw))
            if p_item is not None and p_item is not item:
                item["parent"] = p_item["id"]

    # Fill tiny tails using first child head if available
    children_of: dict[str, list[dict[str, Any]]] = {}
    for item in raw_items:
        if item["parent"]:
            children_of.setdefault(item["parent"], []).append(item)
    for item in raw_items:
        hx, hy, hz = item["head"]
        tx, ty, tz = item["tail"]
        if (tx - hx) ** 2 + (ty - hy) ** 2 + (tz - hz) ** 2 < 1e-8:
            ch = children_of.get(item["id"])
            if ch:
                c0 = ch[0]["head"]
                if sum((c0[k] - item["head"][k]) ** 2 for k in range(3)) > 1e-8:
                    item["tail"] = list(c0)
                else:
                    item["tail"] = [hx, hy + 0.08, hz]
            else:
                item["tail"] = [hx, hy + 0.08, hz]

    # Cycle-safe topological sort (parents always precede children)
    ordered: list[dict[str, Any]] = []
    added: set[str] = set()
    remaining = list(raw_items)
    while remaining:
        progressed = False
        next_rem: list[dict[str, Any]] = []
        for item in remaining:
            pid = item["parent"]
            if pid is None or pid in added:
                added.add(item["id"])
                ordered.append({
                    "id": item["id"],
                    "canonical": item["canonical"],
                    "name": item["name"],
                    "parent": pid,
                    "head": item["head"],
                    "tail": item["tail"],
                })
                progressed = True
            else:
                next_rem.append(item)
        if not progressed:
            # Break cycles cleanly by detaching remaining root
            brk = next_rem.pop(0)
            added.add(brk["id"])
            ordered.append({
                "id": brk["id"],
                "canonical": brk["canonical"],
                "name": brk["name"],
                "parent": None,
                "head": brk["head"],
                "tail": brk["tail"],
            })
        remaining = next_rem

    return ordered


# ---------------------------------------------------------------------------
# Skinning Weight Computation & glTF Mesh Baking
# ---------------------------------------------------------------------------

def _capsule_distances(pts: np.ndarray, bone_heads: np.ndarray, bone_tails: np.ndarray) -> np.ndarray:
    """Return distance matrix (N_verts, N_bones) from each vertex to each bone line segment."""
    ab = bone_tails - bone_heads
    ab_len2 = np.sum(ab * ab, axis=1, keepdims=True).T
    ab_len2_safe = np.maximum(ab_len2, 1e-10)

    n_pts = len(pts)
    n_bones = len(bone_heads)
    dists = np.empty((n_pts, n_bones), dtype=np.float64)
    chunk = 16384
    for start in range(0, n_pts, chunk):
        p = pts[start: start + chunk, None, :]
        ap = p - bone_heads[None, :, :]
        t = np.sum(ap * ab[None, :, :], axis=2) / ab_len2_safe
        t = np.clip(t, 0.0, 1.0)
        proj = bone_heads[None, :, :] + t[:, :, None] * ab[None, :, :]
        dists[start: start + chunk] = np.linalg.norm(p - proj, axis=2)
    return dists


def _weld_positions(pts: np.ndarray, char_h: float) -> tuple[np.ndarray, np.ndarray]:
    """Weld coincident UV-seam vertices by quantized 3D position -> (unique_pts, orig_to_unique)."""
    if len(pts) == 0:
        return pts, np.zeros((0,), dtype=np.int64)
    tol = max(1e-5, float(char_h) * 5e-5)
    q = np.round(pts / tol).astype(np.int64)
    _, u_idx, inv = np.unique(q, axis=0, return_index=True, return_inverse=True)
    return pts[u_idx], inv


def _build_edge_adjacency(
    pts: np.ndarray,
    faces: np.ndarray,
) -> tuple[Optional[sparse.csr_matrix], Optional[np.ndarray], Optional[sparse.csr_matrix]]:
    """Build edge-length-weighted normalized adjacency AND Euclidean edge-length CSR graph."""
    n_pts = len(pts)
    if n_pts == 0 or len(faces) == 0:
        return None, None, None
    valid = (
        (faces[:, 0] < n_pts)
        & (faces[:, 1] < n_pts)
        & (faces[:, 2] < n_pts)
        & (faces[:, 0] != faces[:, 1])
        & (faces[:, 1] != faces[:, 2])
        & (faces[:, 2] != faces[:, 0])
    )
    f = faces[valid]
    if len(f) == 0:
        return None, None, None
    r = np.concatenate([f[:, 0], f[:, 1], f[:, 1], f[:, 2], f[:, 2], f[:, 0]])
    c = np.concatenate([f[:, 1], f[:, 0], f[:, 2], f[:, 1], f[:, 0], f[:, 2]])
    elen = np.maximum(np.linalg.norm(pts[r] - pts[c], axis=1), 1e-6)
    ew = 1.0 / np.maximum(elen, 1e-4)
    adj = sparse.coo_matrix((ew, (r, c)), shape=(n_pts, n_pts)).tocsr()
    deg = np.asarray(adj.sum(axis=1)).ravel()
    inv_deg = np.where(deg > 0, 1.0 / deg, 0.0)
    adj_norm = sparse.diags(inv_deg) @ adj
    has_nbr = (deg > 0)[:, None]
    len_graph = sparse.csr_matrix((elen, (r, c)), shape=(n_pts, n_pts))
    return adj_norm, has_nbr, len_graph


def _pack_top4_weights(weights: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Keep top-4 weights per vertex, handle <4 bone edge case, and normalize strictly to 1.0."""
    n_pts, n_bones = weights.shape
    if n_bones <= 4:
        order = np.argsort(-weights, axis=1)
        j_sub = order.astype(np.uint16)
        w_sub = np.maximum(np.take_along_axis(weights, order, axis=1), 0.0)
        joints_out = np.zeros((n_pts, 4), dtype=np.uint16)
        w_sorted = np.zeros((n_pts, 4), dtype=np.float64)
        joints_out[:, :n_bones] = j_sub
        w_sorted[:, :n_bones] = w_sub
    else:
        top4_idx = np.argpartition(weights, -4, axis=1)[:, -4:]
        top4_val = np.take_along_axis(weights, top4_idx, axis=1)
        order = np.argsort(-top4_val, axis=1)
        joints_out = np.take_along_axis(top4_idx, order, axis=1).astype(np.uint16)
        w_sorted = np.maximum(np.take_along_axis(top4_val, order, axis=1), 0.0)

    w_sum = w_sorted.sum(axis=1, keepdims=True)
    zero_rows = w_sum[:, 0] <= 1e-12
    if np.any(zero_rows):
        w_sorted[zero_rows] = np.array([1.0, 0.0, 0.0, 0.0])
        joints_out[zero_rows] = np.array([0, 0, 0, 0], dtype=np.uint16)
        w_sum = w_sorted.sum(axis=1, keepdims=True)
    weights_out = (w_sorted / w_sum).astype(np.float32)
    diff = 1.0 - weights_out.sum(axis=1)
    weights_out[:, 0] += diff
    return joints_out, weights_out


def _infer_anatomical_frame(pts: np.ndarray, specs: list[dict[str, Any]]) -> dict[str, float]:
    spec_by_can = {b.get("canonical"): b for b in specs if b.get("canonical")}
    hips = spec_by_can.get("hips") or specs[0]
    cx = float(hips["head"][0])
    hips_y = float(hips["head"][1])

    if len(pts):
        char_h = max(0.2, float(pts[:, 1].max() - pts[:, 1].min()))
    else:
        ys = [float(b["head"][1]) for b in specs] + [float(b["tail"][1]) for b in specs]
        char_h = max(0.2, (max(ys) - min(ys)) if ys else 1.75)

    # Read shoulder lateral span from LeftUpperArm head (or LeftShoulder tail), never LeftShoulder head
    ua_l = spec_by_can.get("left_upper_arm")
    sh_l = spec_by_can.get("left_shoulder")
    if ua_l is not None:
        ua_l_x = float(ua_l["head"][0])
        sh_y = float(ua_l["head"][1])
        left_sign = 1.0 if (ua_l_x - cx) >= 0 else -1.0
        sh_lat = max(abs(ua_l_x - cx), 0.08 * char_h)
    elif sh_l is not None:
        ua_l_x = float(sh_l["tail"][0])
        sh_y = float(sh_l["tail"][1])
        left_sign = 1.0 if (ua_l_x - cx) >= 0 else -1.0
        sh_lat = max(abs(ua_l_x - cx), 0.08 * char_h)
    else:
        left_sign = 1.0
        sh_y = hips_y + 0.30 * char_h
        sh_lat = 0.10 * char_h

    chest_b = spec_by_can.get("chest")
    neck_b = spec_by_can.get("neck")
    head_b = spec_by_can.get("head")
    chest_y = float(chest_b["head"][1]) if chest_b is not None else (hips_y + 0.24 * char_h)
    neck_y = float(neck_b["head"][1]) if neck_b is not None else (hips_y + 0.36 * char_h)
    head_y = float(head_b["head"][1]) if head_b is not None else (hips_y + 0.44 * char_h)

    l_hand = spec_by_can.get("left_hand") or spec_by_can.get("left_lower_arm")
    r_hand = spec_by_can.get("right_hand") or spec_by_can.get("right_lower_arm")
    hand_ys = []
    if l_hand is not None:
        hand_ys.append(float(l_hand["head"][1] if "hand" in str(l_hand.get("canonical")) else l_hand["tail"][1]))
    if r_hand is not None:
        hand_ys.append(float(r_hand["head"][1] if "hand" in str(r_hand.get("canonical")) else r_hand["tail"][1]))
    wrist_y = min(hand_ys) if hand_ys else hips_y

    return {
        "cx": cx,
        "hips_y": hips_y,
        "chest_y": chest_y,
        "neck_y": neck_y,
        "head_y": head_y,
        "sh_y": sh_y,
        "sh_lat": sh_lat,
        "wrist_y": wrist_y,
        "left_sign": left_sign,
        "char_h": char_h,
    }


def _compute_skin_weights(
    pts: np.ndarray,
    faces: np.ndarray,
    specs: list[dict[str, Any]],
    *,
    weight_mode: str = "geodesic",
    smooth_iterations: int = 2,
    falloff: float = 4.5,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute welded, topology-aware surface geodesic/capsule skin weights, top-4 normalized."""
    n_pts = len(pts)
    if n_pts == 0:
        return np.zeros((0, 4), dtype=np.uint16), np.zeros((0, 4), dtype=np.float32)

    frame = _infer_anatomical_frame(pts, specs)
    cx = frame["cx"]
    hips_y = frame["hips_y"]
    chest_y = frame["chest_y"]
    neck_y = frame["neck_y"]
    head_y = frame["head_y"]
    sh_y = frame["sh_y"]
    sh_lat = frame["sh_lat"]
    wrist_y = frame["wrist_y"]
    left_sign = frame["left_sign"]
    char_h = frame["char_h"]
    mid_tol = 0.012 * char_h

    # Weld coincident UV-seam vertices so every seam partner always receives identical weights
    u_pts, inv = _weld_positions(pts, char_h)
    u_faces = inv[faces] if len(faces) else faces
    n_u = len(u_pts)

    heads = np.array([b["head"] for b in specs], dtype=np.float64)
    tails = np.array([b["tail"] for b in specs], dtype=np.float64)
    dists = _capsule_distances(u_pts, heads, tails)

    x_rel = (u_pts[:, 0] - cx) * left_sign
    y = u_pts[:, 1]
    arm_low_y = min(wrist_y, hips_y) - 0.10 * char_h

    for bi, b in enumerate(specs):
        can = b.get("canonical")
        if not can:
            continue
        if can in {"left_upper_arm", "left_lower_arm", "left_hand"}:
            bad = (x_rel < sh_lat * 0.78) | (y < arm_low_y) | (y > neck_y + 0.04 * char_h)
            dists[bad, bi] += char_h * 1.6
        elif can in {"right_upper_arm", "right_lower_arm", "right_hand"}:
            bad = (x_rel > -sh_lat * 0.78) | (y < arm_low_y) | (y > neck_y + 0.04 * char_h)
            dists[bad, bi] += char_h * 1.6
        elif can == "left_shoulder":
            bad = (x_rel < -mid_tol) | (y < chest_y - 0.04 * char_h) | (y > neck_y + 0.03 * char_h)
            dists[bad, bi] += char_h * 1.4
        elif can == "right_shoulder":
            bad = (x_rel > mid_tol) | (y < chest_y - 0.04 * char_h) | (y > neck_y + 0.03 * char_h)
            dists[bad, bi] += char_h * 1.4
        elif can in _LEFT_LEG_BONES:
            bad = (x_rel < -mid_tol) | (y > hips_y + 0.05 * char_h)
            dists[bad, bi] += char_h * 1.6
        elif can in _RIGHT_LEG_BONES:
            bad = (x_rel > mid_tol) | (y > hips_y + 0.05 * char_h)
            dists[bad, bi] += char_h * 1.6
        elif can in {"hips", "spine", "chest", "upper_chest"}:
            outer_arm = (np.abs(x_rel) > sh_lat * 1.02) & (y > min(wrist_y, hips_y) - 0.08 * char_h) & (y < sh_y + 0.08 * char_h)
            dists[outer_arm, bi] += char_h * 1.4
            if can in {"hips", "spine", "chest"}:
                dists[y > neck_y + 0.02 * char_h, bi] += char_h * 1.2
            else:
                dists[y > head_y + 0.02 * char_h, bi] += char_h * 1.2
        elif can in {"neck", "head"}:
            dists[(np.abs(x_rel) > sh_lat * 1.05) | (y < chest_y), bi] += char_h * 1.4

    adj_norm, has_nbr, len_graph = _build_edge_adjacency(u_pts, u_faces)
    d_eff = dists.copy()
    if weight_mode == "geodesic" and len_graph is not None and n_u > 0:
        best_bone = np.argmin(dists, axis=1)
        for bi in range(len(specs)):
            owned = np.where(best_bone == bi)[0]
            if len(owned) >= 8:
                d_own = dists[owned, bi]
                thresh = np.percentile(d_own, 35)
                seeds = owned[d_own <= thresh]
                if len(seeds) > 250:
                    seeds = seeds[np.linspace(0, len(seeds) - 1, 250, dtype=np.int64)]
            else:
                k = min(24, n_u)
                seeds = np.argpartition(dists[:, bi], k - 1)[:k]
            if len(seeds):
                d_geo = dijkstra(len_graph, directed=False, indices=seeds, min_only=True)
                fin = np.isfinite(d_geo)
                d_eff[fin, bi] = 0.25 * dists[fin, bi] + 0.75 * d_geo[fin]

    eps = 0.014 * char_h
    p_exp = max(1.5, min(8.0, float(falloff or 4.5)))
    raw_w = 1.0 / np.power(d_eff + eps, p_exp)
    weights = raw_w / np.maximum(raw_w.sum(axis=1, keepdims=True), 1e-12)

    if adj_norm is not None and has_nbr is not None:
        if weight_mode == "geodesic":
            n_smooth = max(3, int(smooth_iterations or 2) + 2)
        else:
            n_smooth = max(0, int(smooth_iterations or 0))
        for _ in range(n_smooth):
            weights = np.where(has_nbr, 0.45 * weights + 0.55 * (adj_norm @ weights), weights)

    j_u, w_u = _pack_top4_weights(weights)
    return j_u[inv], w_u[inv]


def _extract_prim_faces(gltf: dict[str, Any], bin_chunk: bytes, prim: dict[str, Any], n_pts: int) -> np.ndarray:
    idx_acc = prim.get("indices")
    if isinstance(idx_acc, int):
        raw_i = _read_accessor_array(gltf, bin_chunk, idx_acc).reshape(-1)
        tri_count = (len(raw_i) // 3) * 3
        return raw_i[:tri_count].reshape((-1, 3)).astype(np.int64)
    n_tri = (n_pts // 3) * 3
    return np.arange(n_tri, dtype=np.int64).reshape((-1, 3))


def _bake_mesh_node_transforms(gltf: dict[str, Any], bin_chunk: bytes) -> tuple[dict[str, Any], bytes]:
    """Bake scene node world transforms into vertex data and strip any prior skin/joint nodes."""
    gltf = copy.deepcopy(gltf)
    buf = bytearray(bin_chunk)
    world_mats = _compute_world_matrices(gltf)
    nodes = gltf.get("nodes", [])
    meshes = gltf.get("meshes", [])
    accessors = gltf.get("accessors", [])
    views = gltf.get("bufferViews", [])

    mesh_mats: dict[int, np.ndarray] = {}
    kept_mesh_nodes: list[dict[str, Any]] = []

    for n_idx, nd in enumerate(nodes):
        m_idx = nd.get("mesh")
        if isinstance(m_idx, int) and 0 <= m_idx < len(meshes):
            if m_idx not in mesh_mats:
                mat = world_mats.get(n_idx, np.eye(4, dtype=np.float64))
                if not np.allclose(mat, np.eye(4), atol=1e-5):
                    mesh_mats[m_idx] = mat
            clean_nd = {"name": nd.get("name") or f"Mesh_{len(kept_mesh_nodes)}", "mesh": m_idx}
            kept_mesh_nodes.append(clean_nd)

    if mesh_mats:
        transformed_pos: set[int] = set()
        transformed_nrm: set[int] = set()
        for m_idx, mat in mesh_mats.items():
            rot3 = mat[:3, :3]
            try:
                nrm_mat = np.linalg.inv(rot3).T
            except np.linalg.LinAlgError:
                nrm_mat = rot3
            for prim in meshes[m_idx].get("primitives", []):
                attrs = prim.get("attributes", {})
                p_idx = attrs.get("POSITION")
                if isinstance(p_idx, int) and p_idx not in transformed_pos:
                    transformed_pos.add(p_idx)
                    acc = accessors[p_idx]
                    if acc.get("componentType") == 5126 and acc.get("type") == "VEC3":
                        pts = _read_accessor_array(gltf, bytes(buf), p_idx).astype(np.float64)
                        new_pts = ((np.hstack([pts, np.ones((len(pts), 1))]) @ mat.T)[:, :3]).astype(np.float32)
                        bv = views[acc["bufferView"]]
                        stride = int(bv.get("byteStride") or 12)
                        base = int(bv.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
                        if stride == 12:
                            buf[base: base + len(new_pts) * 12] = new_pts.tobytes()
                        else:
                            for i, row in enumerate(new_pts):
                                struct.pack_into("<fff", buf, base + i * stride, float(row[0]), float(row[1]), float(row[2]))
                        if len(new_pts):
                            acc["min"] = [round(float(v), 6) for v in new_pts.min(axis=0)]
                            acc["max"] = [round(float(v), 6) for v in new_pts.max(axis=0)]
                n_idx_acc = attrs.get("NORMAL")
                if isinstance(n_idx_acc, int) and n_idx_acc not in transformed_nrm:
                    transformed_nrm.add(n_idx_acc)
                    acc = accessors[n_idx_acc]
                    if acc.get("componentType") == 5126 and acc.get("type") == "VEC3":
                        nrms = _read_accessor_array(gltf, bytes(buf), n_idx_acc).astype(np.float64)
                        new_n = nrms @ nrm_mat.T
                        norms = np.maximum(np.linalg.norm(new_n, axis=1, keepdims=True), 1e-8)
                        new_n = (new_n / norms).astype(np.float32)
                        bv = views[acc["bufferView"]]
                        stride = int(bv.get("byteStride") or 12)
                        base = int(bv.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
                        if stride == 12:
                            buf[base: base + len(new_n) * 12] = new_n.tobytes()
                        else:
                            for i, row in enumerate(new_n):
                                struct.pack_into("<fff", buf, base + i * stride, float(row[0]), float(row[1]), float(row[2]))

    gltf["nodes"] = kept_mesh_nodes
    gltf["skins"] = []
    gltf["animations"] = []
    return gltf, bytes(buf)


def _shift_mesh_positions_y(gltf: dict[str, Any], buf: bytearray, dy: float) -> None:
    """Translate all POSITION accessors in buffer by (0, dy, 0)."""
    accessors = gltf.get("accessors", [])
    views = gltf.get("bufferViews", [])
    shifted: set[int] = set()
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            p_idx = prim.get("attributes", {}).get("POSITION")
            if not isinstance(p_idx, int) or p_idx in shifted:
                continue
            shifted.add(p_idx)
            acc = accessors[p_idx]
            if acc.get("componentType") != 5126 or acc.get("type") != "VEC3":
                continue
            pts = _read_accessor_array(gltf, bytes(buf), p_idx).astype(np.float64)
            pts[:, 1] += float(dy)
            new_pts = pts.astype(np.float32)
            bv = views[acc["bufferView"]]
            stride = int(bv.get("byteStride") or 12)
            base = int(bv.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
            if stride == 12:
                buf[base: base + len(new_pts) * 12] = new_pts.tobytes()
            else:
                for i, row in enumerate(new_pts):
                    struct.pack_into("<fff", buf, base + i * stride, float(row[0]), float(row[1]), float(row[2]))
            if len(new_pts):
                acc["min"] = [round(float(v), 6) for v in new_pts.min(axis=0)]
                acc["max"] = [round(float(v), 6) for v in new_pts.max(axis=0)]


# ---------------------------------------------------------------------------
# Procedural Animation Keyframe Builder (glTF 2.0) + MMD Stress Test
# ---------------------------------------------------------------------------

def _euler_deg_to_quat(rx: float, ry: float, rz: float) -> list[float]:
    """Convert XYZ Euler angles (degrees) into normalized glTF quaternion [x, y, z, w]."""
    hx = math.radians(rx) * 0.5
    hy = math.radians(ry) * 0.5
    hz = math.radians(rz) * 0.5
    cx, sx = math.cos(hx), math.sin(hx)
    cy, sy = math.cos(hy), math.sin(hy)
    cz, sz = math.cos(hz), math.sin(hz)
    qx = sx * cy * cz + cx * sy * sz
    qy = cx * sy * cz - sx * cy * sz
    qz = cx * cy * sz + sx * sy * cz
    qw = cx * cy * cz - sx * sy * sz
    norm = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw) or 1.0
    return [qx / norm, qy / norm, qz / norm, qw / norm]


def _align_quats(quats: list[list[float]]) -> list[list[float]]:
    if not quats:
        return quats
    out = [list(quats[0])]
    for q in quats[1:]:
        p = out[-1]
        cur = list(q)
        if p[0] * cur[0] + p[1] * cur[1] + p[2] * cur[2] + p[3] * cur[3] < 0.0:
            cur = [-v for v in cur]
        out.append(cur)
    return out


def _build_procedural_clips(hips_rest: list[float], char_h: float) -> list[dict[str, Any]]:
    """Return 7 procedural animation specs including the MMD rough-motion stress test."""
    hx, hy, hz = hips_rest
    amp = 0.028 * char_h

    def _quat_track(times, angles_list):
        return {
            "times": times,
            "path": "rotation",
            "values": _align_quats([_euler_deg_to_quat(*ang) for ang in angles_list]),
        }

    def _pos_track(times, offsets):
        return {
            "times": times,
            "path": "translation",
            "values": [[hx + ox, hy + oy, hz + oz] for ox, oy, oz in offsets],
        }

    return [
        {
            "name": "Idle",
            "tracks": {
                "upper_chest": _quat_track([0.0, 1.0, 2.0], [(0, 0, 0), (3.0, 0, 0), (0, 0, 0)]),
                "head": _quat_track([0.0, 1.0, 2.0], [(0, -3, 0), (0, 3, 0), (0, -3, 0)]),
                "left_upper_arm": _quat_track([0.0, 1.0, 2.0], [(0, 0, -4), (0, 0, -1), (0, 0, -4)]),
                "right_upper_arm": _quat_track([0.0, 1.0, 2.0], [(0, 0, 4), (0, 0, 1), (0, 0, 4)]),
                "hips": _pos_track([0.0, 1.0, 2.0], [(0, 0, 0), (0, amp * 0.25, 0), (0, 0, 0)]),
            },
        },
        {
            "name": "Walk",
            "tracks": {
                "hips": _pos_track([0.0, 0.25, 0.5, 0.75, 1.0], [(0, 0, 0), (0, amp * 0.6, 0), (0, 0, 0), (0, amp * 0.6, 0), (0, 0, 0)]),
                "spine": _quat_track([0.0, 0.5, 1.0], [(0, 5, 0), (0, -5, 0), (0, 5, 0)]),
                "left_upper_leg": _quat_track([0.0, 0.5, 1.0], [(-25, 0, 0), (22, 0, 0), (-25, 0, 0)]),
                "right_upper_leg": _quat_track([0.0, 0.5, 1.0], [(22, 0, 0), (-25, 0, 0), (22, 0, 0)]),
                "left_lower_leg": _quat_track([0.0, 0.25, 0.5, 0.75, 1.0], [(8, 0, 0), (32, 0, 0), (6, 0, 0), (14, 0, 0), (8, 0, 0)]),
                "right_lower_leg": _quat_track([0.0, 0.25, 0.5, 0.75, 1.0], [(6, 0, 0), (14, 0, 0), (8, 0, 0), (32, 0, 0), (6, 0, 0)]),
                "left_upper_arm": _quat_track([0.0, 0.5, 1.0], [(18, 0, -5), (-16, 0, -5), (18, 0, -5)]),
                "right_upper_arm": _quat_track([0.0, 0.5, 1.0], [(-16, 0, 5), (18, 0, 5), (-16, 0, 5)]),
            },
        },
        {
            "name": "Run",
            "tracks": {
                "hips": _pos_track([0.0, 0.175, 0.35, 0.525, 0.7], [(0, 0, 0), (0, amp * 1.4, 0), (0, 0, 0), (0, amp * 1.4, 0), (0, 0, 0)]),
                "spine": _quat_track([0.0, 0.35, 0.7], [(12, 8, 0), (12, -8, 0), (12, 8, 0)]),
                "left_upper_leg": _quat_track([0.0, 0.35, 0.7], [(-48, 0, 0), (35, 0, 0), (-48, 0, 0)]),
                "right_upper_leg": _quat_track([0.0, 0.35, 0.7], [(35, 0, 0), (-48, 0, 0), (35, 0, 0)]),
                "left_lower_leg": _quat_track([0.0, 0.175, 0.35, 0.525, 0.7], [(15, 0, 0), (65, 0, 0), (12, 0, 0), (35, 0, 0), (15, 0, 0)]),
                "right_lower_leg": _quat_track([0.0, 0.175, 0.35, 0.525, 0.7], [(12, 0, 0), (35, 0, 0), (15, 0, 0), (65, 0, 0), (12, 0, 0)]),
                "left_upper_arm": _quat_track([0.0, 0.35, 0.7], [(35, 0, -8), (-38, 0, -8), (35, 0, -8)]),
                "right_upper_arm": _quat_track([0.0, 0.35, 0.7], [(-38, 0, 8), (35, 0, 8), (-38, 0, 8)]),
                "left_lower_arm": _quat_track([0.0, 0.7], [(-40, 20, 0), (-40, 20, 0)]),
                "right_lower_arm": _quat_track([0.0, 0.7], [(-40, -20, 0), (-40, -20, 0)]),
            },
        },
        {
            "name": "Jump",
            "tracks": {
                "hips": _pos_track([0.0, 0.2, 0.55, 0.9, 1.1], [(0, 0, 0), (0, -amp * 1.4, 0), (0, char_h * 0.18, 0), (0, -amp, 0), (0, 0, 0)]),
                "left_upper_leg": _quat_track([0.0, 0.2, 0.55, 0.9, 1.1], [(0, 0, 0), (-30, 0, 0), (-45, 0, 0), (-20, 0, 0), (0, 0, 0)]),
                "right_upper_leg": _quat_track([0.0, 0.2, 0.55, 0.9, 1.1], [(0, 0, 0), (-30, 0, 0), (-45, 0, 0), (-20, 0, 0), (0, 0, 0)]),
                "left_lower_leg": _quat_track([0.0, 0.2, 0.55, 0.9, 1.1], [(0, 0, 0), (50, 0, 0), (70, 0, 0), (35, 0, 0), (0, 0, 0)]),
                "right_lower_leg": _quat_track([0.0, 0.2, 0.55, 0.9, 1.1], [(0, 0, 0), (50, 0, 0), (70, 0, 0), (35, 0, 0), (0, 0, 0)]),
                "left_upper_arm": _quat_track([0.0, 0.2, 0.55, 1.1], [(0, 0, 0), (20, 0, -10), (0, 0, 55), (0, 0, 0)]),
                "right_upper_arm": _quat_track([0.0, 0.2, 0.55, 1.1], [(0, 0, 0), (20, 0, 10), (0, 0, -55), (0, 0, 0)]),
            },
        },
        {
            "name": "Wave",
            "tracks": {
                "right_upper_arm": _quat_track([0.0, 0.4, 1.2, 1.6], [(0, 0, 0), (0, 0, -105), (0, 0, -105), (0, 0, 0)]),
                "right_lower_arm": _quat_track([0.0, 0.4, 0.6, 0.8, 1.0, 1.2, 1.6], [(0, 0, 0), (0, 0, -35), (0, 0, -10), (0, 0, -40), (0, 0, -10), (0, 0, -35), (0, 0, 0)]),
                "head": _quat_track([0.0, 0.6, 1.2, 1.6], [(0, 0, 0), (0, -8, -5), (0, -8, -5), (0, 0, 0)]),
            },
        },
        {
            "name": "T-Pose",
            "tracks": {
                "left_upper_arm": _quat_track([0.0, 0.5], [(0, 0, 35), (0, 0, 35)]),
                "right_upper_arm": _quat_track([0.0, 0.5], [(0, 0, -35), (0, 0, -35)]),
                "hips": _quat_track([0.0, 0.5], [(0, 0, 0), (0, 0, 0)]),
            },
        },
        {
            "name": "MMD_StressTest",
            "tracks": {
                # 8.0s high-ROM stress test: hip sways, deep squat, high kicks, 360 spin jump, extreme arm crosses & lunge
                "hips": {
                    "times": [0.0, 0.6, 1.2, 1.8, 2.4, 3.1, 3.8, 4.15, 4.5, 4.85, 5.2, 6.0, 6.6, 7.2, 8.0],
                    "path": "translation",
                    "values": [
                        [hx, hy, hz],
                        [hx + 0.05 * char_h, hy - 0.02 * char_h, hz],
                        [hx - 0.05 * char_h, hy - 0.02 * char_h, hz],
                        [hx, hy - 0.22 * char_h, hz - 0.03 * char_h],
                        [hx, hy - 0.01 * char_h, hz],
                        [hx - 0.04 * char_h, hy + 0.01 * char_h, hz],
                        [hx, hy - 0.08 * char_h, hz],
                        [hx, hy + 0.16 * char_h, hz],
                        [hx, hy + 0.20 * char_h, hz],
                        [hx, hy + 0.15 * char_h, hz],
                        [hx, hy - 0.05 * char_h, hz],
                        [hx + 0.04 * char_h, hy, hz],
                        [hx, hy, hz],
                        [hx, hy - 0.14 * char_h, hz + 0.06 * char_h],
                        [hx, hy, hz],
                    ],
                },
                "hips_rot_alias": None,
                "spine": _quat_track(
                    [0.0, 0.6, 1.2, 1.8, 2.4, 3.1, 3.8, 5.2, 5.9, 6.6, 7.2, 8.0],
                    [(0, 0, 0), (5, 22, 8), (5, -22, -8), (24, 0, 0), (-10, -15, 0), (-12, 18, 0), (15, 0, 0), (-8, 0, 0), (-22, 18, 0), (20, -18, 0), (18, 0, 0), (0, 0, 0)],
                ),
                "upper_chest": _quat_track(
                    [0.0, 0.6, 1.2, 1.8, 2.4, 3.8, 5.9, 6.6, 8.0],
                    [(0, 0, 0), (0, 18, 6), (0, -18, -6), (14, 0, 0), (-12, 0, 0), (10, 0, 0), (-18, 12, 0), (16, -12, 0), (0, 0, 0)],
                ),
                "head": _quat_track(
                    [0.0, 0.6, 1.2, 1.8, 2.4, 5.9, 6.6, 7.2, 8.0],
                    [(0, 0, 0), (-10, -18, 0), (-10, 18, 0), (-18, 0, 0), (8, 0, 0), (-22, 20, -10), (18, -20, 10), (-10, 0, 0), (0, 0, 0)],
                ),
                "left_upper_arm": _quat_track(
                    [0.0, 0.6, 1.2, 1.8, 2.4, 3.1, 3.8, 5.2, 5.9, 6.6, 7.2, 8.0],
                    [(0, 0, 0), (25, 0, 110), (-20, 0, -10), (-15, 0, 130), (30, -35, 35), (-35, 0, 85), (10, 0, 120), (45, 70, -15), (-55, -25, 115), (30, 0, 45), (0, 0, 90), (0, 0, 0)],
                ),
                "right_upper_arm": _quat_track(
                    [0.0, 0.6, 1.2, 1.8, 2.4, 3.1, 3.8, 5.2, 5.9, 6.6, 7.2, 8.0],
                    [(0, 0, 0), (-20, 0, 10), (25, 0, -110), (-15, 0, -130), (-35, 0, -85), (30, 35, -35), (10, 0, -120), (45, -70, 15), (-55, 25, -115), (30, 0, -45), (0, 0, -90), (0, 0, 0)],
                ),
                "left_lower_arm": _quat_track(
                    [0.0, 0.6, 1.2, 1.8, 3.8, 5.2, 5.9, 6.6, 8.0],
                    [(0, 0, 0), (-70, 0, 0), (-25, 0, 0), (-95, 0, 0), (-45, 0, 0), (-115, 15, 0), (-95, 0, 0), (-30, 0, 0), (0, 0, 0)],
                ),
                "right_lower_arm": _quat_track(
                    [0.0, 0.6, 1.2, 1.8, 3.8, 5.2, 5.9, 6.6, 8.0],
                    [(0, 0, 0), (-25, 0, 0), (-70, 0, 0), (-95, 0, 0), (-45, 0, 0), (-115, -15, 0), (-95, 0, 0), (-30, 0, 0), (0, 0, 0)],
                ),
                "left_upper_leg": _quat_track(
                    [0.0, 0.6, 1.2, 1.8, 2.4, 3.1, 3.8, 4.5, 5.2, 6.6, 7.2, 8.0],
                    [(0, 0, 0), (0, 0, 12), (0, 0, -5), (-85, 0, 12), (-102, 0, 10), (12, 0, 5), (-15, 0, 5), (-72, 0, 8), (-20, 0, 8), (0, 0, 0), (-78, 0, 8), (0, 0, 0)],
                ),
                "right_upper_leg": _quat_track(
                    [0.0, 0.6, 1.2, 1.8, 2.4, 3.1, 3.8, 4.5, 5.2, 6.6, 7.2, 8.0],
                    [(0, 0, 0), (0, 0, 5), (0, 0, -12), (-85, 0, -12), (12, 0, -5), (-92, 0, -30), (-15, 0, -5), (-72, 0, -8), (-20, 0, -8), (0, 0, 0), (42, 0, -6), (0, 0, 0)],
                ),
                "left_lower_leg": _quat_track(
                    [0.0, 1.8, 2.4, 3.1, 3.8, 4.5, 5.2, 7.2, 8.0],
                    [(0, 0, 0), (112, 0, 0), (10, 0, 0), (15, 0, 0), (20, 0, 0), (105, 0, 0), (25, 0, 0), (88, 0, 0), (0, 0, 0)],
                ),
                "right_lower_leg": _quat_track(
                    [0.0, 1.8, 2.4, 3.1, 3.8, 4.5, 5.2, 7.2, 8.0],
                    [(0, 0, 0), (112, 0, 0), (15, 0, 0), (12, 0, 0), (20, 0, 0), (105, 0, 0), (25, 0, 0), (35, 0, 0), (0, 0, 0)],
                ),
                "left_foot": _quat_track(
                    [0.0, 1.8, 2.4, 4.5, 7.2, 8.0],
                    [(0, 0, 0), (-25, 0, 0), (30, 0, 0), (35, 0, 0), (-15, 0, 0), (0, 0, 0)],
                ),
                "right_foot": _quat_track(
                    [0.0, 1.8, 3.1, 4.5, 7.2, 8.0],
                    [(0, 0, 0), (-25, 0, 0), (30, 0, 0), (35, 0, 0), (-25, 0, 0), (0, 0, 0)],
                ),
            },
        },
    ]


# Handle both hips position AND hips 360-spin rotation on the MMD_StressTest clip cleanly
def _finalize_clips(clips: list[dict[str, Any]]) -> list[dict[str, Any]]:
    hips_spin_times = [0.0, 0.6, 1.2, 1.8, 2.4, 3.8, 4.15, 4.5, 4.85, 5.2, 6.6, 7.2, 8.0]
    hips_spin_angles = [
        (0, 0, 0),
        (0, -10, -8),
        (0, 10, 8),
        (10, 0, 0),
        (-5, 0, 0),
        (0, 0, 0),
        (0, 90, 0),
        (0, 180, 0),
        (0, 270, 0),
        (0, 360, 0),
        (0, 360, 0),
        (6, 360, 0),
        (0, 360, 0),
    ]
    for clip in clips:
        tracks = clip["tracks"]
        if "hips_rot_alias" in tracks:
            tracks.pop("hips_rot_alias", None)
            quats = _align_quats([_euler_deg_to_quat(*a) for a in hips_spin_angles])
            tracks["hips_rotation"] = {
                "target_canonical": "hips",
                "times": hips_spin_times,
                "path": "rotation",
                "values": quats,
            }
    return clips


# ---------------------------------------------------------------------------
# Main Auto-Rigging, Skin Re-Weighting & GLB Inspection Functions
# ---------------------------------------------------------------------------

def _compact_glb_buffers(gltf: dict[str, Any], buf: bytes | bytearray) -> tuple[dict[str, Any], bytes]:
    """Garbage-collect unreferenced accessors/bufferViews and repack BIN payload compactly."""
    accessors = gltf.get("accessors", []) or []
    buffer_views = gltf.get("bufferViews", []) or []
    old_buf = memoryview(buf)

    acc_map: dict[int, int] = {}

    def _keep_acc(idx: Any) -> Optional[int]:
        if not isinstance(idx, int) or idx < 0 or idx >= len(accessors):
            return None
        if idx not in acc_map:
            acc_map[idx] = len(acc_map)
        return acc_map[idx]

    for mesh in gltf.get("meshes", []) or []:
        for prim in mesh.get("primitives", []) or []:
            if "indices" in prim:
                prim["indices"] = _keep_acc(prim["indices"])
            attrs = prim.get("attributes") or {}
            for k in list(attrs.keys()):
                mapped = _keep_acc(attrs[k])
                if mapped is None:
                    del attrs[k]
                else:
                    attrs[k] = mapped
            for tgt in prim.get("targets", []) or []:
                for k in list(tgt.keys()):
                    mapped = _keep_acc(tgt[k])
                    if mapped is None:
                        del tgt[k]
                    else:
                        tgt[k] = mapped

    for skin in gltf.get("skins", []) or []:
        if "inverseBindMatrices" in skin:
            skin["inverseBindMatrices"] = _keep_acc(skin["inverseBindMatrices"])

    for anim in gltf.get("animations", []) or []:
        for smp in anim.get("samplers", []) or []:
            if "input" in smp:
                smp["input"] = _keep_acc(smp["input"])
            if "output" in smp:
                smp["output"] = _keep_acc(smp["output"])

    # Order kept accessors by new index
    kept_old_accs = sorted(acc_map.keys(), key=lambda k: acc_map[k])
    new_accessors = [copy.deepcopy(accessors[k]) for k in kept_old_accs]

    bv_map: dict[int, int] = {}

    def _keep_bv(idx: Any) -> Optional[int]:
        if not isinstance(idx, int) or idx < 0 or idx >= len(buffer_views):
            return None
        if idx not in bv_map:
            bv_map[idx] = len(bv_map)
        return bv_map[idx]

    for acc in new_accessors:
        if "bufferView" in acc:
            acc["bufferView"] = _keep_bv(acc["bufferView"])
        sparse_obj = acc.get("sparse")
        if isinstance(sparse_obj, dict):
            s_idx = sparse_obj.get("indices")
            if isinstance(s_idx, dict) and "bufferView" in s_idx:
                s_idx["bufferView"] = _keep_bv(s_idx["bufferView"])
            s_val = sparse_obj.get("values")
            if isinstance(s_val, dict) and "bufferView" in s_val:
                s_val["bufferView"] = _keep_bv(s_val["bufferView"])

    for img in gltf.get("images", []) or []:
        if "bufferView" in img:
            img["bufferView"] = _keep_bv(img["bufferView"])

    kept_old_bvs = sorted(bv_map.keys(), key=lambda k: bv_map[k])
    new_bvs: list[dict[str, Any]] = []
    new_buf = bytearray()
    for old_idx in kept_old_bvs:
        bv = copy.deepcopy(buffer_views[old_idx])
        old_off = int(bv.get("byteOffset", 0) or 0)
        old_len = int(bv.get("byteLength", 0) or 0)
        while len(new_buf) % 4 != 0:
            new_buf.append(0)
        new_off = len(new_buf)
        slice_bytes = bytes(old_buf[old_off: old_off + old_len])
        new_buf.extend(slice_bytes)
        bv["buffer"] = 0
        bv["byteOffset"] = new_off
        bv["byteLength"] = len(slice_bytes)
        new_bvs.append(bv)

    while len(new_buf) % 4 != 0:
        new_buf.append(0)

    gltf["accessors"] = new_accessors
    gltf["bufferViews"] = new_bvs
    gltf["buffers"] = [{"byteLength": len(new_buf)}]
    return gltf, bytes(new_buf)


def _append_bv(gltf: dict[str, Any], buf: bytearray, data_bytes: bytes, *, target: Optional[int] = None) -> int:
    while len(buf) % 4 != 0:
        buf.append(0)
    off = len(buf)
    buf.extend(data_bytes)
    while len(buf) % 4 != 0:
        buf.append(0)
    bv: dict[str, Any] = {"buffer": 0, "byteOffset": off, "byteLength": len(data_bytes)}
    if target is not None:
        bv["target"] = target
    views = gltf.setdefault("bufferViews", [])
    views.append(bv)
    return len(views) - 1


def _append_acc(
    gltf: dict[str, Any],
    bv_idx: int,
    comp_type: int,
    count: int,
    acc_type: str,
    *,
    min_v=None,
    max_v=None,
) -> int:
    acc: dict[str, Any] = {
        "bufferView": bv_idx,
        "componentType": comp_type,
        "count": int(count),
        "type": acc_type,
    }
    if min_v is not None:
        acc["min"] = min_v
    if max_v is not None:
        acc["max"] = max_v
    accessors = gltf.setdefault("accessors", [])
    accessors.append(acc)
    return len(accessors) - 1


def rig_humanoid_glb(
    glb_bytes: bytes,
    landmarks: Optional[dict[str, list[float]]] = None,
    *,
    custom_bones: Optional[list[dict[str, Any]]] = None,
    bone_naming: str = "unity_humanoid",
    bake_test_clips: bool = True,
    smooth_iterations: int = 2,
    weight_mode: str = "geodesic",
    falloff: float = 4.0,
    auto_ground: bool = True,
) -> tuple[bytes, dict[str, Any]]:
    """Auto-rig an unrigged or already-rigged GLB with humanoid or custom bones + test clips."""
    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    gltf, bin_chunk = _bake_mesh_node_transforms(gltf, bin_chunk)
    buf = bytearray(bin_chunk)

    baked_bytes = glb.build_glb(gltf, bytes(buf))
    raw_pts = _extract_world_positions(gltf, bytes(buf))
    raw_bmin_y = float(raw_pts[:, 1].min()) if len(raw_pts) else 0.0

    # Ground ungrounded meshes (e.g. raw Hunyuan Y in [-1, 1]) smoothly to Y = 0
    ground_dy = 0.0
    if auto_ground and len(raw_pts) and abs(raw_bmin_y) > 0.01:
        ground_dy = -raw_bmin_y
        _shift_mesh_positions_y(gltf, buf, ground_dy)
        baked_bytes = glb.build_glb(gltf, bytes(buf))
        raw_bmin_y = 0.0

    est = estimate_humanoid_landmarks(baked_bytes)
    merged_lm = dict(est["landmarks"])
    if landmarks:
        for k, v in landmarks.items():
            if isinstance(v, (list, tuple)) and len(v) == 3:
                merged_lm[k] = [float(v[0]), float(v[1]) + ground_dy, float(v[2])]

    if custom_bones:
        shifted_custom = []
        for cb in custom_bones:
            cb_copy = copy.deepcopy(cb)
            if isinstance(cb_copy.get("head"), (list, tuple)) and len(cb_copy["head"]) == 3:
                cb_copy["head"] = [float(cb_copy["head"][0]), float(cb_copy["head"][1]) + ground_dy, float(cb_copy["head"][2])]
            if isinstance(cb_copy.get("tail"), (list, tuple)) and len(cb_copy["tail"]) == 3:
                cb_copy["tail"] = [float(cb_copy["tail"][0]), float(cb_copy["tail"][1]) + ground_dy, float(cb_copy["tail"][2])]
            shifted_custom.append(cb_copy)
        specs = build_custom_bone_specs(shifted_custom)
    else:
        specs = build_bone_specs(
            merged_lm,
            bone_naming=bone_naming,
            bmin_y=raw_bmin_y,
            forward_sign=est.get("forward_sign", 1.0),
        )

    head_by_id = {b["id"]: np.array(b["head"], dtype=np.float64) for b in specs}
    ys = [float(b["head"][1]) for b in specs] + [float(b["tail"][1]) for b in specs]
    char_h = max(0.2, (max(ys) - min(ys)) if ys else 1.75)

    # Compute skinning per distinct POSITION accessor referenced by primitives
    pos_skin_cache: dict[int, tuple[int, int]] = {}
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            attrs = prim.setdefault("attributes", {})
            pos_idx = attrs.get("POSITION")
            if not isinstance(pos_idx, int):
                continue
            if pos_idx not in pos_skin_cache:
                pts = _read_accessor_array(gltf, bytes(buf), pos_idx).astype(np.float64)
                faces = _extract_prim_faces(gltf, bytes(buf), prim, len(pts))
                joints_arr, weights_arr = _compute_skin_weights(
                    pts,
                    faces,
                    specs,
                    weight_mode=weight_mode,
                    smooth_iterations=smooth_iterations,
                    falloff=falloff,
                )
                j_bv = _append_bv(gltf, buf, joints_arr.astype("<u2").tobytes(), target=34962)
                w_bv = _append_bv(gltf, buf, weights_arr.astype("<f4").tobytes(), target=34962)
                j_acc = _append_acc(gltf, j_bv, 5123, len(pts), "VEC4")
                w_acc = _append_acc(gltf, w_bv, 5126, len(pts), "VEC4")
                pos_skin_cache[pos_idx] = (j_acc, w_acc)
            j_acc, w_acc = pos_skin_cache[pos_idx]
            attrs["JOINTS_0"] = j_acc
            attrs["WEIGHTS_0"] = w_acc

    # Build joint nodes + hierarchy + column-major inverseBindMatrices
    nodes = gltf.setdefault("nodes", [])
    joint_node_by_id: dict[str, int] = {}
    joint_node_by_can: dict[str, int] = {}
    joint_node_indices: list[int] = []
    root_joint_nodes: list[int] = []
    ibms: list[bytes] = []

    for b in specs:
        bid = b["id"]
        can = b.get("canonical")
        parent_id = b.get("parent")
        world_p = head_by_id[bid]
        if parent_id and parent_id in head_by_id:
            local_t = world_p - head_by_id[parent_id]
        else:
            local_t = world_p
        node_idx = len(nodes)
        nodes.append({
            "name": b["name"],
            "translation": [round(float(v), 6) for v in local_t],
        })
        joint_node_by_id[bid] = node_idx
        if can and can not in joint_node_by_can:
            joint_node_by_can[can] = node_idx
        joint_node_indices.append(node_idx)
        if not parent_id or parent_id not in head_by_id:
            root_joint_nodes.append(node_idx)

        m = np.eye(4, dtype=np.float32)
        m[0:3, 3] = (-world_p).astype(np.float32)
        ibms.append(m.T.astype("<f4").tobytes())

    for b in specs:
        parent_id = b.get("parent")
        if parent_id and parent_id in joint_node_by_id:
            p_node = nodes[joint_node_by_id[parent_id]]
            p_node.setdefault("children", []).append(joint_node_by_id[b["id"]])

    ibm_bv = _append_bv(gltf, buf, b"".join(ibms))
    ibm_acc = _append_acc(gltf, ibm_bv, 5126, len(specs), "MAT4")

    primary_root_node = root_joint_nodes[0] if root_joint_nodes else joint_node_indices[0]
    gltf["skins"] = [{
        "name": "HumanoidRig",
        "skeleton": primary_root_node,
        "joints": joint_node_indices,
        "inverseBindMatrices": ibm_acc,
    }]

    mesh_node_indices = []
    for n_idx, nd in enumerate(nodes):
        if isinstance(nd.get("mesh"), int):
            nd["skin"] = 0
            mesh_node_indices.append(n_idx)
    if not mesh_node_indices and gltf.get("meshes"):
        n_idx = len(nodes)
        nodes.append({"name": "CharacterMesh", "mesh": 0, "skin": 0})
        mesh_node_indices.append(n_idx)

    scene_idx = gltf.get("scene", 0) or 0
    scenes = gltf.setdefault("scenes", [{"nodes": []}])
    if scene_idx >= len(scenes):
        scenes.append({"nodes": []})
    scenes[scene_idx]["nodes"] = list(dict.fromkeys(mesh_node_indices + (root_joint_nodes or [primary_root_node])))

    # Add procedural test animation clips (mapped by canonical id across both standard & custom skeletons)
    anim_names: list[str] = []
    if bake_test_clips:
        hips_spec = next((b for b in specs if b.get("canonical") == "hips"), specs[0])
        hips_rest = [float(v) for v in hips_spec["head"]]
        clips = _finalize_clips(_build_procedural_clips(hips_rest, char_h))
        gltf_anims = gltf.setdefault("animations", [])
        for clip in clips:
            samplers = []
            channels = []
            for track_key, track in clip["tracks"].items():
                if not track:
                    continue
                target_can = track.get("target_canonical") or track_key
                node_idx = joint_node_by_can.get(target_can) or joint_node_by_id.get(target_can)
                if node_idx is None:
                    continue
                times = [float(t) for t in track["times"]]
                t_bytes = np.array(times, dtype="<f4").tobytes()
                t_bv = _append_bv(gltf, buf, t_bytes)
                t_acc = _append_acc(
                    gltf,
                    t_bv,
                    5126,
                    len(times),
                    "SCALAR",
                    min_v=[round(min(times), 6)],
                    max_v=[round(max(times), 6)],
                )

                path_type = track["path"]
                vals = np.array(track["values"], dtype="<f4")
                v_bv = _append_bv(gltf, buf, vals.tobytes())
                v_type = "VEC4" if path_type == "rotation" else "VEC3"
                v_acc = _append_acc(gltf, v_bv, 5126, len(times), v_type)

                s_idx = len(samplers)
                samplers.append({"input": t_acc, "interpolation": "LINEAR", "output": v_acc})
                channels.append({"sampler": s_idx, "target": {"node": node_idx, "path": path_type}})
            if channels:
                gltf_anims.append({"name": clip["name"], "samplers": samplers, "channels": channels})
                anim_names.append(clip["name"])

    gltf, compact_buf = _compact_glb_buffers(gltf, buf)
    out_bytes = glb.build_glb(gltf, compact_buf)
    parent_idx_by_id = {specs[idx]["id"]: idx for idx in range(len(specs))}
    info = {
        "bone_count": len(specs),
        "bone_naming": bone_naming,
        "bones": [
            {
                "index": idx,
                "canonical": specs[idx].get("canonical"),
                "name": specs[idx]["name"],
                "parent_index": parent_idx_by_id.get(specs[idx].get("parent") or "", -1),
                "head": specs[idx]["head"],
                "tail": specs[idx]["tail"],
            }
            for idx in range(len(specs))
        ],
        "animations": anim_names,
        "landmarks": merged_lm,
        "grounded_dy": round(ground_dy, 5),
    }
    return out_bytes, info


def recompute_skin_weights_glb(
    glb_bytes: bytes,
    *,
    method: str = "geodesic",
    smooth_iterations: int = 3,
    falloff: float = 4.0,
) -> tuple[bytes, dict[str, Any]]:
    """Recompute or smooth skin weights on an already-rigged GLB without changing skeleton/clips."""
    insp = inspect_rig_glb(glb_bytes)
    if not insp.get("has_rig"):
        raise ValueError("Target mesh must be rigged before computing automatic weights.")

    bones = insp["bones"]
    specs: list[dict[str, Any]] = []
    for b in bones:
        p_idx = int(b.get("parent_index", -1))
        parent_id = bones[p_idx]["name"] if 0 <= p_idx < len(bones) else None
        specs.append({
            "id": b["name"],
            "canonical": b.get("canonical") or _infer_canonical(b["name"]),
            "name": b["name"],
            "parent": parent_id,
            "head": b["head"],
            "tail": b["tail"],
        })

    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    gltf = copy.deepcopy(gltf)
    buf = bytearray(bin_chunk)
    world_mats = _compute_world_matrices(gltf)

    mesh_mats: dict[int, np.ndarray] = {}
    for n_idx, nd in enumerate(gltf.get("nodes", [])):
        m_idx = nd.get("mesh")
        if isinstance(m_idx, int) and m_idx not in mesh_mats:
            mesh_mats[m_idx] = world_mats.get(n_idx, np.eye(4, dtype=np.float64))

    n_bones = len(specs)
    pos_skin_cache: dict[int, tuple[int, int]] = {}
    for m_idx, mesh in enumerate(gltf.get("meshes", [])):
        mat = mesh_mats.get(m_idx, np.eye(4, dtype=np.float64))
        for prim in mesh.get("primitives", []):
            attrs = prim.setdefault("attributes", {})
            pos_idx = attrs.get("POSITION")
            if not isinstance(pos_idx, int):
                continue
            pts = _read_accessor_array(gltf, bytes(buf), pos_idx).astype(np.float64)
            homog = np.hstack([pts, np.ones((len(pts), 1), dtype=np.float64)])
            world_pts = (homog @ mat.T)[:, :3]
            faces = _extract_prim_faces(gltf, bytes(buf), prim, len(pts))

            use_smooth_existing = (
                method == "smooth_only"
                and isinstance(attrs.get("JOINTS_0"), int)
                and isinstance(attrs.get("WEIGHTS_0"), int)
            )
            if use_smooth_existing:
                j_old = _read_accessor_array(gltf, bytes(buf), attrs["JOINTS_0"]).astype(np.int64)
                w_old = _read_accessor_array(gltf, bytes(buf), attrs["WEIGHTS_0"]).astype(np.float64)
                dense = np.zeros((len(pts), n_bones), dtype=np.float64)
                row_idx = np.arange(len(pts))[:, None]
                np.add.at(dense, (row_idx, np.clip(j_old, 0, n_bones - 1)), np.maximum(w_old, 0.0))

                # Weld UV-seam coincident vertices so smoothing heals seam splits cleanly
                char_h = max(0.2, float(world_pts[:, 1].max() - world_pts[:, 1].min())) if len(world_pts) else 1.75
                u_pts, inv = _weld_positions(world_pts, char_h)
                u_faces = inv[faces] if len(faces) else faces
                u_dense = np.zeros((len(u_pts), n_bones), dtype=np.float64)
                u_counts = np.bincount(inv, minlength=len(u_pts))[:, None]
                np.add.at(u_dense, inv, dense)
                u_dense /= np.maximum(u_counts, 1)

                adj_norm, has_nbr, _ = _build_edge_adjacency(u_pts, u_faces)
                if adj_norm is not None and has_nbr is not None:
                    for _ in range(max(2, int(smooth_iterations or 1))):
                        u_dense = np.where(has_nbr, 0.45 * u_dense + 0.55 * (adj_norm @ u_dense), u_dense)
                j_u, w_u = _pack_top4_weights(u_dense)
                joints_arr, weights_arr = j_u[inv], w_u[inv]
                j_bv = _append_bv(gltf, buf, joints_arr.astype("<u2").tobytes(), target=34962)
                w_bv = _append_bv(gltf, buf, weights_arr.astype("<f4").tobytes(), target=34962)
                attrs["JOINTS_0"] = _append_acc(gltf, j_bv, 5123, len(pts), "VEC4")
                attrs["WEIGHTS_0"] = _append_acc(gltf, w_bv, 5126, len(pts), "VEC4")
            else:
                cache_key = (pos_idx, m_idx)  # per mesh instance matrix
                if cache_key not in pos_skin_cache:
                    w_mode = "capsule" if method == "capsule" else "geodesic"
                    joints_arr, weights_arr = _compute_skin_weights(
                        world_pts,
                        faces,
                        specs,
                        weight_mode=w_mode,
                        smooth_iterations=smooth_iterations,
                        falloff=falloff,
                    )
                    j_bv = _append_bv(gltf, buf, joints_arr.astype("<u2").tobytes(), target=34962)
                    w_bv = _append_bv(gltf, buf, weights_arr.astype("<f4").tobytes(), target=34962)
                    j_acc = _append_acc(gltf, j_bv, 5123, len(pts), "VEC4")
                    w_acc = _append_acc(gltf, w_bv, 5126, len(pts), "VEC4")
                    pos_skin_cache[cache_key] = (j_acc, w_acc)
                j_acc, w_acc = pos_skin_cache[cache_key]
                attrs["JOINTS_0"] = j_acc
                attrs["WEIGHTS_0"] = w_acc

    gltf, compact_buf = _compact_glb_buffers(gltf, buf)
    out_bytes = glb.build_glb(gltf, compact_buf)
    return out_bytes, inspect_rig_glb(out_bytes)


def transfer_skin_weights_glb(
    target_glb_bytes: bytes,
    source_glb_bytes: bytes,
) -> tuple[bytes, dict[str, Any]]:
    """Transfer skin weights from *source_glb_bytes* onto *target_glb_bytes* via welded 3D KD-tree.

    Preserves target mesh topology, vertex count, materials, skeleton hierarchy, and all animation clips.
    """
    tgt_insp = inspect_rig_glb(target_glb_bytes)
    src_insp = inspect_rig_glb(source_glb_bytes)
    if not tgt_insp.get("has_rig"):
        raise ValueError("Target mesh must be rigged before transferring skin weights.")
    if not src_insp.get("has_rig"):
        raise ValueError("Source mesh has no rig / skin weights to transfer.")

    tgt_bones = tgt_insp["bones"]
    tgt_by_name = {b["name"]: b["index"] for b in tgt_bones}
    tgt_by_can = {}
    for b in tgt_bones:
        can = b.get("canonical") or _infer_canonical(b["name"])
        if can and can not in tgt_by_can:
            tgt_by_can[can] = b["index"]

    src_bones = src_insp["bones"]
    src_to_tgt: list[int] = []
    for sb in src_bones:
        t_idx = tgt_by_name.get(sb["name"])
        if t_idx is None:
            can = sb.get("canonical") or _infer_canonical(sb["name"])
            if can is not None:
                t_idx = tgt_by_can.get(can)
        src_to_tgt.append(int(t_idx) if t_idx is not None else 0)
    src_to_tgt_arr = np.array(src_to_tgt, dtype=np.int64)
    n_tgt_bones = len(tgt_bones)

    src_gltf, src_bin = glb.parse_glb(source_glb_bytes)
    src_world_mats = _compute_world_matrices(src_gltf)
    src_mesh_mats: dict[int, np.ndarray] = {}
    for n_idx, nd in enumerate(src_gltf.get("nodes", [])):
        m_idx = nd.get("mesh")
        if isinstance(m_idx, int) and m_idx not in src_mesh_mats:
            src_mesh_mats[m_idx] = src_world_mats.get(n_idx, np.eye(4, dtype=np.float64))

    src_pts_chunks: list[np.ndarray] = []
    src_dense_chunks: list[np.ndarray] = []
    for m_idx, mesh in enumerate(src_gltf.get("meshes", [])):
        mat = src_mesh_mats.get(m_idx, np.eye(4, dtype=np.float64))
        for prim in mesh.get("primitives", []):
            attrs = prim.get("attributes", {})
            pos_idx = attrs.get("POSITION")
            j_idx = attrs.get("JOINTS_0")
            w_idx = attrs.get("WEIGHTS_0")
            if not (isinstance(pos_idx, int) and isinstance(j_idx, int) and isinstance(w_idx, int)):
                continue
            pts_s = _read_accessor_array(src_gltf, src_bin, pos_idx).astype(np.float64)
            world_s = (np.hstack([pts_s, np.ones((len(pts_s), 1), dtype=np.float64)]) @ mat.T)[:, :3]
            j_s = _read_accessor_array(src_gltf, src_bin, j_idx).astype(np.int64)
            w_s = np.maximum(_read_accessor_array(src_gltf, src_bin, w_idx).astype(np.float64), 0.0)
            mapped_j = src_to_tgt_arr[np.clip(j_s, 0, len(src_to_tgt_arr) - 1)]
            dense_s = np.zeros((len(pts_s), n_tgt_bones), dtype=np.float64)
            rows_s = np.arange(len(pts_s))[:, None]
            np.add.at(dense_s, (rows_s, mapped_j), w_s)
            src_pts_chunks.append(world_s)
            src_dense_chunks.append(dense_s)

    if not src_pts_chunks:
        raise ValueError("Source mesh contains no skinned vertex weights.")

    src_all_pts = np.vstack(src_pts_chunks)
    src_all_dense = np.vstack(src_dense_chunks)
    tree = cKDTree(src_all_pts)

    tgt_gltf, tgt_bin = glb.parse_glb(target_glb_bytes)
    tgt_gltf = copy.deepcopy(tgt_gltf)
    buf = bytearray(tgt_bin)
    tgt_world_mats = _compute_world_matrices(tgt_gltf)
    tgt_mesh_mats: dict[int, np.ndarray] = {}
    for n_idx, nd in enumerate(tgt_gltf.get("nodes", [])):
        m_idx = nd.get("mesh")
        if isinstance(m_idx, int) and m_idx not in tgt_mesh_mats:
            tgt_mesh_mats[m_idx] = tgt_world_mats.get(n_idx, np.eye(4, dtype=np.float64))

    skin_cache: dict[tuple[int, int], tuple[int, int]] = {}
    for m_idx, mesh in enumerate(tgt_gltf.get("meshes", [])):
        mat = tgt_mesh_mats.get(m_idx, np.eye(4, dtype=np.float64))
        for prim in mesh.get("primitives", []):
            attrs = prim.setdefault("attributes", {})
            pos_idx = attrs.get("POSITION")
            if not isinstance(pos_idx, int):
                continue
            cache_key = (pos_idx, m_idx)
            if cache_key not in skin_cache:
                pts_t = _read_accessor_array(tgt_gltf, bytes(buf), pos_idx).astype(np.float64)
                world_t = (np.hstack([pts_t, np.ones((len(pts_t), 1), dtype=np.float64)]) @ mat.T)[:, :3]
                char_h = max(0.2, float(world_t[:, 1].max() - world_t[:, 1].min())) if len(world_t) else 1.75
                u_pts, inv = _weld_positions(world_t, char_h)
                _, nn_idx = tree.query(u_pts)
                u_dense = src_all_dense[nn_idx]
                j_u, w_u = _pack_top4_weights(u_dense)
                j_arr, w_arr = j_u[inv], w_u[inv]
                j_bv = _append_bv(tgt_gltf, buf, j_arr.astype("<u2").tobytes(), target=34962)
                w_bv = _append_bv(tgt_gltf, buf, w_arr.astype("<f4").tobytes(), target=34962)
                skin_cache[cache_key] = (
                    _append_acc(tgt_gltf, j_bv, 5123, len(pts_t), "VEC4"),
                    _append_acc(tgt_gltf, w_bv, 5126, len(pts_t), "VEC4"),
                )
            attrs["JOINTS_0"], attrs["WEIGHTS_0"] = skin_cache[cache_key]

    tgt_gltf, compact_buf = _compact_glb_buffers(tgt_gltf, buf)
    out_bytes = glb.build_glb(tgt_gltf, compact_buf)
    return out_bytes, inspect_rig_glb(out_bytes)


def update_skin_weights_glb(
    glb_bytes: bytes,
    primitive_weights: list[dict[str, Any]],
) -> tuple[bytes, dict[str, Any]]:
    """Bake user-painted per-primitive JOINTS_0 / WEIGHTS_0 buffers directly into a rigged GLB."""
    insp = inspect_rig_glb(glb_bytes)
    if not insp.get("has_rig"):
        raise ValueError("Target mesh must be rigged before saving painted weights.")
    bone_count = int(insp["bone_count"])

    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    gltf = copy.deepcopy(gltf)
    buf = bytearray(bin_chunk)
    accessors = gltf.get("accessors", [])

    by_idx = {int(item["primitive_index"]): item for item in (primitive_weights or []) if "primitive_index" in item}
    if not by_idx:
        raise ValueError("No primitive weight updates provided.")

    prim_idx = 0
    updated = 0
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            item = by_idx.get(prim_idx)
            prim_idx += 1
            if item is None:
                continue
            attrs = prim.setdefault("attributes", {})
            pos_idx = attrs.get("POSITION")
            if not isinstance(pos_idx, int):
                continue
            n_verts = int(accessors[pos_idx]["count"])

            j_raw = base64.b64decode(item["joints_u16_b64"])
            w_raw = base64.b64decode(item["weights_f32_b64"])
            j_arr = np.frombuffer(j_raw, dtype="<u2")
            w_arr = np.frombuffer(w_raw, dtype="<f4")
            if len(j_arr) != n_verts * 4 or len(w_arr) != n_verts * 4:
                raise ValueError(
                    f"Primitive {prim_idx - 1}: expected {n_verts * 4} entries, got joints={len(j_arr)} weights={len(w_arr)}"
                )

            j_arr = np.clip(j_arr.reshape((n_verts, 4)), 0, max(0, bone_count - 1)).astype("<u2")
            w_f64 = np.maximum(w_arr.reshape((n_verts, 4)).astype(np.float64), 0.0)
            sums = w_f64.sum(axis=1, keepdims=True)
            zero_rows = sums[:, 0] <= 1e-12
            if np.any(zero_rows):
                w_f64[zero_rows] = np.array([1.0, 0.0, 0.0, 0.0])
                j_arr[zero_rows] = np.array([0, 0, 0, 0], dtype="<u2")
                sums = w_f64.sum(axis=1, keepdims=True)
            w_norm = (w_f64 / sums).astype("<f4")
            w_norm[:, 0] += (1.0 - w_norm.sum(axis=1))

            j_bv = _append_bv(gltf, buf, j_arr.tobytes(), target=34962)
            w_bv = _append_bv(gltf, buf, w_norm.tobytes(), target=34962)
            attrs["JOINTS_0"] = _append_acc(gltf, j_bv, 5123, n_verts, "VEC4")
            attrs["WEIGHTS_0"] = _append_acc(gltf, w_bv, 5126, n_verts, "VEC4")
            updated += 1

    if updated == 0:
        raise ValueError("No matching mesh primitives were updated.")

    gltf, compact_buf = _compact_glb_buffers(gltf, buf)
    out_bytes = glb.build_glb(gltf, compact_buf)
    return out_bytes, inspect_rig_glb(out_bytes)


def inspect_rig_glb(glb_bytes: bytes) -> dict[str, Any]:
    """Return full skeleton bones (with world heads/tails), animations, prim counts & bounds."""
    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    stats = glb._glb_stats(glb_bytes)
    nodes = gltf.get("nodes", [])
    accessors = gltf.get("accessors", [])
    skins = gltf.get("skins", []) or []
    world_mats = _compute_world_matrices(gltf)

    pts = _extract_world_positions(gltf, bin_chunk)
    if len(pts):
        bmin = pts.min(axis=0)
        bmax = pts.max(axis=0)
        ext = np.maximum(bmax - bmin, np.array([0.05, 0.05, 0.05]))
        bounds = {
            "min": [round(float(v), 5) for v in bmin],
            "max": [round(float(v), 5) for v in bmax],
            "size": [round(float(v), 5) for v in ext],
        }
    else:
        bounds = {"min": [0.0, 0.0, 0.0], "max": [0.0, 0.0, 0.0], "size": [0.0, 0.0, 0.0]}

    prim_vcounts: list[int] = []
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            pos_idx = prim.get("attributes", {}).get("POSITION")
            prim_vcounts.append(int(accessors[pos_idx]["count"]) if isinstance(pos_idx, int) else 0)

    bones: list[dict[str, Any]] = []
    if skins:
        joint_ids = list(skins[0].get("joints", []) or [])
        node_to_bone = {nid: idx for idx, nid in enumerate(joint_ids)}
        parent_of: dict[int, int] = {}
        children_of: dict[int, list[int]] = {}
        for nid, nd in enumerate(nodes):
            for c in nd.get("children", []) or []:
                parent_of[c] = nid
                if c in node_to_bone and nid in node_to_bone:
                    children_of.setdefault(nid, []).append(c)

        head_world: dict[int, np.ndarray] = {}
        for nid in joint_ids:
            if 0 <= nid < len(nodes):
                mat = world_mats.get(nid, np.eye(4, dtype=np.float64))
                head_world[nid] = mat[:3, 3].copy()

        for b_idx, nid in enumerate(joint_ids):
            if not (0 <= nid < len(nodes)):
                continue
            nd = nodes[nid]
            bname = nd.get("name") or f"Bone_{b_idx}"
            p_nid = parent_of.get(nid)
            p_bidx = node_to_bone.get(p_nid, -1) if p_nid is not None else -1
            h_vec = head_world.get(nid, np.zeros(3, dtype=np.float64))

            ch_nids = children_of.get(nid, [])
            if ch_nids:
                t_vec = np.mean([head_world[cid] for cid in ch_nids if cid in head_world], axis=0)
                if np.linalg.norm(t_vec - h_vec) < 1e-4:
                    t_vec = h_vec + np.array([0.0, 0.08, 0.0])
            elif p_nid is not None and p_nid in head_world:
                d = h_vec - head_world[p_nid]
                nrm = float(np.linalg.norm(d))
                t_vec = h_vec + (d / nrm) * 0.08 if nrm > 1e-5 else h_vec + np.array([0.0, 0.08, 0.0])
            else:
                t_vec = h_vec + np.array([0.0, 0.08, 0.0])

            bones.append({
                "index": b_idx,
                "node_index": nid,
                "name": bname,
                "canonical": _infer_canonical(bname),
                "parent_index": p_bidx,
                "translation": nd.get("translation") or [0.0, 0.0, 0.0],
                "head": [round(float(v), 5) for v in h_vec],
                "tail": [round(float(v), 5) for v in t_vec],
            })

    animations: list[dict[str, Any]] = []
    for a_idx, anim in enumerate(gltf.get("animations", []) or []):
        samplers = anim.get("samplers", []) or []
        dur = 0.0
        for s in samplers:
            inp = s.get("input")
            if isinstance(inp, int) and 0 <= inp < len(accessors):
                mx = accessors[inp].get("max")
                if isinstance(mx, list) and mx:
                    dur = max(dur, float(mx[0]))
                else:
                    arr = _read_accessor_array(gltf, bin_chunk, inp)
                    if len(arr):
                        dur = max(dur, float(arr.max()))
        animations.append({
            "index": a_idx,
            "name": anim.get("name") or f"Clip_{a_idx}",
            "duration_sec": round(dur, 3),
            "channels": len(anim.get("channels", []) or []),
        })

    return {
        "has_rig": len(bones) > 0,
        "skins_count": len(skins),
        "bone_count": len(bones),
        "bones": bones,
        "animations": animations,
        "primitive_vertex_counts": prim_vcounts,
        "bounds": bounds,
        "stats": stats,
    }
