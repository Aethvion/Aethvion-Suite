"""
core/threed/rigging_engine.py
Built-in zero-download Humanoid Auto-Rigger, landmark estimator, procedural animation
generator, and glTF 2.0 skeleton/animation inspector (NumPy + SciPy).
"""
from __future__ import annotations

import copy
import math
import struct
from typing import Any, Optional

import numpy as np
from scipy import sparse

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

_HANDLES_ORDER = (
    "hips", "spine", "chest", "neck", "head", "head_top",
    "left_shoulder", "left_elbow", "left_wrist",
    "right_shoulder", "right_elbow", "right_wrist",
    "left_hip", "left_knee", "left_ankle",
    "right_hip", "right_knee", "right_ankle",
)

_TORSO_BONES = {"hips", "spine", "chest", "upper_chest", "neck", "head"}
_LEFT_ARM_BONES = {"left_shoulder", "left_upper_arm", "left_lower_arm", "left_hand"}
_RIGHT_ARM_BONES = {"right_shoulder", "right_upper_arm", "right_lower_arm", "right_hand"}
_LEFT_LEG_BONES = {"left_upper_leg", "left_lower_leg", "left_foot", "left_toes"}
_RIGHT_LEG_BONES = {"right_upper_leg", "right_lower_leg", "right_foot", "right_toes"}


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
        if not (0 <= idx < len(nodes)):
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
# Humanoid Landmark Estimation
# ---------------------------------------------------------------------------

def estimate_humanoid_landmarks(glb_bytes: bytes) -> dict[str, Any]:
    """Analyze a GLB silhouette and estimate 18 symmetric humanoid joint landmarks."""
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
    cx = float(0.5 * (bmin[0] + bmax[0]))
    cz = float(0.5 * (bmin[2] + bmax[2]))
    y0 = float(bmin[1])
    h = float(ext[1])
    half_w = float(0.5 * ext[0])

    # Inspect slice statistics along Y to measure realistic shoulder/wrist reach & ankle width
    def _band_x_extent(y_lo_frac: float, y_hi_frac: float) -> tuple[float, float]:
        if len(pts) == 0:
            return cx - half_w * 0.5, cx + half_w * 0.5
        mask = (pts[:, 1] >= y0 + y_lo_frac * h) & (pts[:, 1] <= y0 + y_hi_frac * h)
        band = pts[mask]
        if len(band) < 4:
            return cx - half_w * 0.4, cx + half_w * 0.4
        return float(np.percentile(band[:, 0], 2)), float(np.percentile(band[:, 0], 98))

    arm_xmin, arm_xmax = _band_x_extent(0.62, 0.80)
    shoulder_half = max(0.08 * h, min(0.18 * h, (arm_xmax - arm_xmin) * 0.16))
    arm_reach_l = max(shoulder_half + 0.12 * h, arm_xmax - cx)
    arm_reach_r = max(shoulder_half + 0.12 * h, cx - arm_xmin)
    # Symmetrize slightly while honoring real extent
    arm_reach = 0.5 * (arm_reach_l + arm_reach_r)
    if (arm_xmax - arm_xmin) < 0.30 * h:
        # Tight arms-down pose -> keep modest lateral offset
        arm_reach = max(shoulder_half + 0.08 * h, half_w * 0.85)
    elbow_x = shoulder_half + 0.50 * max(0.06 * h, arm_reach - shoulder_half)
    wrist_x = shoulder_half + 0.90 * max(0.08 * h, arm_reach - shoulder_half)

    leg_xmin, leg_xmax = _band_x_extent(0.05, 0.42)
    hip_x = max(0.045 * h, min(0.11 * h, 0.24 * (leg_xmax - leg_xmin)))
    ankle_x = max(hip_x * 0.85, min(0.14 * h, 0.30 * (leg_xmax - leg_xmin)))

    # A-pose vs T-pose slight arm drop based on vertical spread in outer arm regions
    elbow_y = y0 + 0.72 * h
    wrist_y = y0 + 0.62 * h
    if len(pts) > 10:
        outer = pts[np.abs(pts[:, 0] - cx) > shoulder_half * 1.45]
        if len(outer) >= 8:
            mid_arm_y = float(np.median(outer[:, 1]))
            wrist_y = max(y0 + 0.46 * h, min(y0 + 0.84 * h, mid_arm_y))
            elbow_y = 0.5 * ((y0 + 0.79 * h) + wrist_y)

    landmarks = {
        "hips": [round(cx, 5), round(y0 + 0.51 * h, 5), round(cz, 5)],
        "spine": [round(cx, 5), round(y0 + 0.60 * h, 5), round(cz, 5)],
        "chest": [round(cx, 5), round(y0 + 0.73 * h, 5), round(cz, 5)],
        "neck": [round(cx, 5), round(y0 + 0.84 * h, 5), round(cz, 5)],
        "head": [round(cx, 5), round(y0 + 0.89 * h, 5), round(cz, 5)],
        "head_top": [round(cx, 5), round(y0 + 0.99 * h, 5), round(cz, 5)],
        "left_shoulder": [round(cx + shoulder_half, 5), round(y0 + 0.80 * h, 5), round(cz, 5)],
        "left_elbow": [round(cx + elbow_x, 5), round(elbow_y, 5), round(cz, 5)],
        "left_wrist": [round(cx + wrist_x, 5), round(wrist_y, 5), round(cz, 5)],
        "right_shoulder": [round(cx - shoulder_half, 5), round(y0 + 0.80 * h, 5), round(cz, 5)],
        "right_elbow": [round(cx - elbow_x, 5), round(elbow_y, 5), round(cz, 5)],
        "right_wrist": [round(cx - wrist_x, 5), round(wrist_y, 5), round(cz, 5)],
        "left_hip": [round(cx + hip_x, 5), round(y0 + 0.48 * h, 5), round(cz, 5)],
        "left_knee": [round(cx + 0.5 * (hip_x + ankle_x), 5), round(y0 + 0.27 * h, 5), round(cz + 0.015 * h, 5)],
        "left_ankle": [round(cx + ankle_x, 5), round(y0 + 0.055 * h, 5), round(cz - 0.01 * h, 5)],
        "right_hip": [round(cx - hip_x, 5), round(y0 + 0.48 * h, 5), round(cz, 5)],
        "right_knee": [round(cx - 0.5 * (hip_x + ankle_x), 5), round(y0 + 0.27 * h, 5), round(cz + 0.015 * h, 5)],
        "right_ankle": [round(cx - ankle_x, 5), round(y0 + 0.055 * h, 5), round(cz - 0.01 * h, 5)],
    }

    return {
        "landmarks": landmarks,
        "bounds": {
            "min": [round(float(v), 5) for v in bmin],
            "max": [round(float(v), 5) for v in bmax],
            "size": [round(float(v), 5) for v in ext],
        },
        "stats": stats,
    }


def _resolve_full_landmarks(landmarks: dict[str, list[float]]) -> dict[str, np.ndarray]:
    lm = {k: np.array(v, dtype=np.float64) for k, v in landmarks.items()}
    height = max(0.2, float(lm["head_top"][1] - lm["left_ankle"][1]))
    # Derive tip landmarks cleanly from hands & feet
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
        y_ground = max(0.0, float(ankle[1] - 0.055 * height))
        toe = np.array([ankle[0], y_ground + 0.012 * height, ankle[2] + 0.08 * height], dtype=np.float64)
        toe_tip = np.array([ankle[0], y_ground + 0.008 * height, ankle[2] + 0.13 * height], dtype=np.float64)
        lm[f"_{side}_toe"] = toe
        lm[f"_{side}_toe_tip"] = toe_tip
    return lm


def build_bone_specs(landmarks: dict[str, list[float]], bone_naming: str = "unity_humanoid") -> list[dict[str, Any]]:
    """Build 22 skeletal bone definitions with world head/tail and selected engine names."""
    naming = BONE_CONVENTIONS.get(bone_naming, BONE_CONVENTIONS["unity_humanoid"])
    lm = _resolve_full_landmarks(landmarks)
    specs: list[dict[str, Any]] = []
    for canonical, parent_c, head_k, tail_k in BONE_TREE:
        head = lm[head_k]
        tail = lm[tail_k]
        if canonical == "chest":
            tail = 0.5 * (lm["chest"] + lm["neck"])
        elif canonical == "upper_chest":
            head = 0.5 * (lm["chest"] + lm["neck"])
            tail = lm["neck"]
        specs.append({
            "canonical": canonical,
            "name": naming.get(canonical, canonical),
            "parent": parent_c,
            "head": [float(v) for v in head],
            "tail": [float(v) for v in tail],
        })
    return specs


# ---------------------------------------------------------------------------
# Skinning Weight Computation & glTF Mesh Baking
# ---------------------------------------------------------------------------

def _capsule_distances(pts: np.ndarray, bone_heads: np.ndarray, bone_tails: np.ndarray) -> np.ndarray:
    """Return distance matrix (N_verts, N_bones) from each vertex to each bone line segment."""
    ab = bone_tails - bone_heads  # (B, 3)
    ab_len2 = np.sum(ab * ab, axis=1, keepdims=True).T  # (1, B)
    ab_len2_safe = np.maximum(ab_len2, 1e-10)

    # Vectorized over bones: B=22, N<=150k -> process in vertex chunks to keep memory <30MB
    n_pts = len(pts)
    n_bones = len(bone_heads)
    dists = np.empty((n_pts, n_bones), dtype=np.float64)
    chunk = 16384
    for start in range(0, n_pts, chunk):
        p = pts[start: start + chunk, None, :]  # (C, 1, 3)
        ap = p - bone_heads[None, :, :]          # (C, B, 3)
        t = np.sum(ap * ab[None, :, :], axis=2) / ab_len2_safe
        t = np.clip(t, 0.0, 1.0)
        proj = bone_heads[None, :, :] + t[:, :, None] * ab[None, :, :]
        dists[start: start + chunk] = np.linalg.norm(p - proj, axis=2)
    return dists


def _compute_skin_weights(
    pts: np.ndarray,
    faces: np.ndarray,
    specs: list[dict[str, Any]],
    landmarks: dict[str, np.ndarray],
    smooth_iterations: int = 2,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute anatomical capsule skin weights + edge-Laplacian smoothing, top-4 normalized."""
    n_pts = len(pts)
    if n_pts == 0:
        return np.zeros((0, 4), dtype=np.uint16), np.zeros((0, 4), dtype=np.float32)

    heads = np.array([b["head"] for b in specs], dtype=np.float64)
    tails = np.array([b["tail"] for b in specs], dtype=np.float64)
    dists = _capsule_distances(pts, heads, tails)

    cx = float(landmarks["hips"][0])
    hips_y = float(landmarks["hips"][1])
    sh_y = float(landmarks["left_shoulder"][1])
    sh_l_x = float(landmarks["left_shoulder"][0])
    sh_r_x = float(landmarks["right_shoulder"][0])
    left_sign = 1.0 if (sh_l_x - cx) >= 0 else -1.0
    char_h = max(0.2, float(landmarks["head_top"][1] - landmarks["left_ankle"][1]))
    mid_tol = 0.015 * char_h

    x_rel = (pts[:, 0] - cx) * left_sign  # positive on character left side, negative on right side
    y = pts[:, 1]
    sh_lat = abs(sh_l_x - cx) * 0.72

    for bi, b in enumerate(specs):
        can = b["canonical"]
        if can in _LEFT_ARM_BONES:
            bad = (x_rel < -mid_tol) | (y < hips_y - 0.12 * char_h)
            dists[bad, bi] += char_h * 1.5
        elif can in _RIGHT_ARM_BONES:
            bad = (x_rel > mid_tol) | (y < hips_y - 0.12 * char_h)
            dists[bad, bi] += char_h * 1.5
        elif can in _LEFT_LEG_BONES:
            bad = (x_rel < -mid_tol) | (y > hips_y + 0.08 * char_h)
            dists[bad, bi] += char_h * 1.5
        elif can in _RIGHT_LEG_BONES:
            bad = (x_rel > mid_tol) | (y > hips_y + 0.08 * char_h)
            dists[bad, bi] += char_h * 1.5
        elif can in _TORSO_BONES:
            # Penalize torso bones for outer arm vertices so raised/outstretched arms cleanly bind to arm bones
            outer_arm = (np.abs(x_rel) > sh_lat * 1.35) & (y > hips_y - 0.08 * char_h) & (y < sh_y + 0.12 * char_h)
            dists[outer_arm, bi] += char_h * 0.75

    eps = 0.012 * char_h
    raw_w = 1.0 / np.power(dists + eps, 4.0)
    row_sum = np.maximum(raw_w.sum(axis=1, keepdims=True), 1e-12)
    weights = raw_w / row_sum

    if smooth_iterations > 0 and len(faces) > 0:
        valid = (faces[:, 0] < n_pts) & (faces[:, 1] < n_pts) & (faces[:, 2] < n_pts)
        f = faces[valid]
        if len(f) > 0:
            r = np.concatenate([f[:, 0], f[:, 1], f[:, 1], f[:, 2], f[:, 2], f[:, 0]])
            c = np.concatenate([f[:, 1], f[:, 0], f[:, 2], f[:, 1], f[:, 0], f[:, 2]])
            adj = sparse.coo_matrix((np.ones(len(r), dtype=np.float64), (r, c)), shape=(n_pts, n_pts)).tocsr()
            deg = np.asarray(adj.sum(axis=1)).ravel()
            inv_deg = np.where(deg > 0, 1.0 / deg, 0.0)
            adj_norm = sparse.diags(inv_deg) @ adj
            has_nbr = (deg > 0)[:, None]
            for _ in range(int(smooth_iterations)):
                nbr_avg = adj_norm @ weights
                weights = np.where(has_nbr, 0.45 * weights + 0.55 * nbr_avg, weights)

    # Top-4 weights per vertex, normalized strictly to 1.0
    top4_idx = np.argpartition(weights, -4, axis=1)[:, -4:]
    top4_val = np.take_along_axis(weights, top4_idx, axis=1)
    order = np.argsort(-top4_val, axis=1)
    joints_out = np.take_along_axis(top4_idx, order, axis=1).astype(np.uint16)
    w_sorted = np.take_along_axis(top4_val, order, axis=1)
    w_sorted = np.maximum(w_sorted, 0.0)
    w_sum = w_sorted.sum(axis=1, keepdims=True)
    zero_rows = w_sum[:, 0] <= 1e-12
    if np.any(zero_rows):
        w_sorted[zero_rows] = np.array([1.0, 0.0, 0.0, 0.0])
        joints_out[zero_rows] = np.array([0, 0, 0, 0], dtype=np.uint16)
        w_sum = w_sorted.sum(axis=1, keepdims=True)
    weights_out = (w_sorted / w_sum).astype(np.float32)
    # Fix any tiny float32 drift in component 0 so exact float sum is ~1.0
    diff = 1.0 - weights_out.sum(axis=1)
    weights_out[:, 0] += diff
    return joints_out, weights_out


def _bake_mesh_node_transforms(gltf: dict[str, Any], bin_chunk: bytes) -> tuple[dict[str, Any], bytes]:
    """Bake scene node world transforms into vertex data and reset mesh nodes to identity."""
    gltf = copy.deepcopy(gltf)
    buf = bytearray(bin_chunk)
    world_mats = _compute_world_matrices(gltf)
    nodes = gltf.get("nodes", [])
    meshes = gltf.get("meshes", [])
    accessors = gltf.get("accessors", [])
    views = gltf.get("bufferViews", [])

    # Check if any mesh node has a non-identity matrix
    mesh_mats: dict[int, np.ndarray] = {}
    for n_idx, nd in enumerate(nodes):
        m_idx = nd.get("mesh")
        if isinstance(m_idx, int) and m_idx < len(meshes) and m_idx not in mesh_mats:
            mat = world_mats.get(n_idx, np.eye(4, dtype=np.float64))
            if not np.allclose(mat, np.eye(4), atol=1e-5):
                mesh_mats[m_idx] = mat
        # Clear transforms on mesh nodes cleanly (we only keep skinned mesh nodes)
        if isinstance(m_idx, int):
            for k in ("matrix", "translation", "rotation", "scale"):
                nd.pop(k, None)

    if not mesh_mats:
        return gltf, bytes(buf)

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
    return gltf, bytes(buf)


# ---------------------------------------------------------------------------
# Procedural Animation Keyframe Builder (glTF 2.0)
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


def _build_procedural_clips(hips_rest: list[float], char_h: float) -> list[dict[str, Any]]:
    """Return 6 procedural animation specs using canonical bone ids."""
    hx, hy, hz = hips_rest
    amp = 0.028 * char_h

    def _quat_track(times, angles_list):
        return {
            "times": times,
            "path": "rotation",
            "values": [_euler_deg_to_quat(*ang) for ang in angles_list],
        }

    def _pos_track(times, offsets):
        return {
            "times": times,
            "path": "translation",
            "values": [[hx + ox, hy + oy, hz + oz] for ox, oy, oz in offsets],
        }

    # Note glTF arms start in A-pose (~35-45 deg down from T). Positive/negative Z pitches arms up/down.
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
    ]


# ---------------------------------------------------------------------------
# Main Auto-Rigging & GLB Inspection Functions
# ---------------------------------------------------------------------------

def rig_humanoid_glb(
    glb_bytes: bytes,
    landmarks: Optional[dict[str, list[float]]] = None,
    *,
    bone_naming: str = "unity_humanoid",
    bake_test_clips: bool = True,
    smooth_iterations: int = 2,
) -> tuple[bytes, dict[str, Any]]:
    """Auto-rig an unrigged GLB with a 22-bone humanoid armature and procedural test animations."""
    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    gltf, bin_chunk = _bake_mesh_node_transforms(gltf, bin_chunk)

    baked_bytes = glb.build_glb(gltf, bin_chunk)
    est = estimate_humanoid_landmarks(baked_bytes)
    if landmarks:
        merged_lm = dict(est["landmarks"])
        for k, v in landmarks.items():
            if isinstance(v, (list, tuple)) and len(v) == 3:
                merged_lm[k] = [float(x) for x in v]
    else:
        merged_lm = est["landmarks"]

    full_lm = _resolve_full_landmarks(merged_lm)
    specs = build_bone_specs(merged_lm, bone_naming=bone_naming)
    head_by_can = {b["canonical"]: np.array(b["head"], dtype=np.float64) for b in specs}
    char_h = max(0.2, float(full_lm["head_top"][1] - full_lm["left_ankle"][1]))

    buf = bytearray(bin_chunk)

    def _append_bv(data_bytes: bytes, *, target: Optional[int] = None) -> int:
        while len(buf) % 4 != 0:
            buf.append(0)
        off = len(buf)
        buf.extend(data_bytes)
        while len(buf) % 4 != 0:
            buf.append(0)
        bv = {"buffer": 0, "byteOffset": off, "byteLength": len(data_bytes)}
        if target is not None:
            bv["target"] = target
        views = gltf.setdefault("bufferViews", [])
        views.append(bv)
        return len(views) - 1

    accessors = gltf.setdefault("accessors", [])

    def _append_acc(bv_idx: int, comp_type: int, count: int, acc_type: str,
                    *, min_v=None, max_v=None) -> int:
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
        accessors.append(acc)
        return len(accessors) - 1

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
                idx_acc = prim.get("indices")
                if isinstance(idx_acc, int):
                    raw_i = _read_accessor_array(gltf, bytes(buf), idx_acc).reshape(-1)
                    tri_count = (len(raw_i) // 3) * 3
                    faces = raw_i[:tri_count].reshape((-1, 3)).astype(np.int64)
                else:
                    n_tri = (len(pts) // 3) * 3
                    faces = np.arange(n_tri, dtype=np.int64).reshape((-1, 3))
                joints_arr, weights_arr = _compute_skin_weights(
                    pts, faces, specs, full_lm, smooth_iterations=smooth_iterations
                )
                j_bv = _append_bv(joints_arr.astype("<u2").tobytes(), target=34962)
                w_bv = _append_bv(weights_arr.astype("<f4").tobytes(), target=34962)
                j_acc = _append_acc(j_bv, 5123, len(pts), "VEC4")
                w_acc = _append_acc(w_bv, 5126, len(pts), "VEC4")
                pos_skin_cache[pos_idx] = (j_acc, w_acc)
            j_acc, w_acc = pos_skin_cache[pos_idx]
            attrs["JOINTS_0"] = j_acc
            attrs["WEIGHTS_0"] = w_acc

    # Build joint nodes + hierarchy + column-major inverseBindMatrices
    nodes = gltf.setdefault("nodes", [])
    joint_node_by_can: dict[str, int] = {}
    joint_node_indices: list[int] = []
    ibms: list[bytes] = []

    for b in specs:
        can = b["canonical"]
        parent_c = b["parent"]
        world_p = head_by_can[can]
        if parent_c and parent_c in head_by_can:
            local_t = world_p - head_by_can[parent_c]
        else:
            local_t = world_p
        node_idx = len(nodes)
        nodes.append({
            "name": b["name"],
            "translation": [round(float(v), 6) for v in local_t],
        })
        joint_node_by_can[can] = node_idx
        joint_node_indices.append(node_idx)

        # Column-major MAT4 inverse bind matrix (rest rotation = I, so translation col = -world_p)
        m = np.eye(4, dtype=np.float32)
        m[0:3, 3] = (-world_p).astype(np.float32)
        ibms.append(m.T.astype("<f4").tobytes())

    for b in specs:
        parent_c = b["parent"]
        if parent_c and parent_c in joint_node_by_can:
            p_node = nodes[joint_node_by_can[parent_c]]
            p_node.setdefault("children", []).append(joint_node_by_can[b["canonical"]])

    ibm_bv = _append_bv(b"".join(ibms))
    ibm_acc = _append_acc(ibm_bv, 5126, len(specs), "MAT4")

    root_joint_node = joint_node_by_can["hips"]
    gltf["skins"] = [{
        "name": "HumanoidRig",
        "skeleton": root_joint_node,
        "joints": joint_node_indices,
        "inverseBindMatrices": ibm_acc,
    }]

    # Ensure every mesh node binds skin 0 and is listed in the active scene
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
    scene_nodes = list(dict.fromkeys(mesh_node_indices + [root_joint_node]))
    scenes[scene_idx]["nodes"] = scene_nodes

    # Add procedural test animation clips
    anim_names: list[str] = []
    if bake_test_clips:
        hips_rest = [float(v) for v in head_by_can["hips"]]
        clips = _build_procedural_clips(hips_rest, char_h)
        gltf_anims = gltf.setdefault("animations", [])
        for clip in clips:
            samplers = []
            channels = []
            for canonical, track in clip["tracks"].items():
                if canonical not in joint_node_by_can:
                    continue
                node_idx = joint_node_by_can[canonical]
                times = [float(t) for t in track["times"]]
                t_bytes = np.array(times, dtype="<f4").tobytes()
                t_bv = _append_bv(t_bytes)
                t_acc = _append_acc(
                    t_bv,
                    5126,
                    len(times),
                    "SCALAR",
                    min_v=[round(min(times), 6)],
                    max_v=[round(max(times), 6)],
                )

                path_type = track["path"]
                vals = np.array(track["values"], dtype="<f4")
                v_bv = _append_bv(vals.tobytes())
                v_type = "VEC4" if path_type == "rotation" else "VEC3"
                v_acc = _append_acc(v_bv, 5126, len(times), v_type)

                s_idx = len(samplers)
                samplers.append({"input": t_acc, "interpolation": "LINEAR", "output": v_acc})
                channels.append({"sampler": s_idx, "target": {"node": node_idx, "path": path_type}})
            if channels:
                gltf_anims.append({"name": clip["name"], "samplers": samplers, "channels": channels})
                anim_names.append(clip["name"])

    out_bytes = glb.build_glb(gltf, bytes(buf))
    info = {
        "bone_count": len(specs),
        "bone_naming": bone_naming,
        "bones": [
            {
                "index": idx,
                "canonical": specs[idx]["canonical"],
                "name": specs[idx]["name"],
                "parent_index": next(
                    (pi for pi, pb in enumerate(specs) if pb["canonical"] == specs[idx]["parent"]),
                    -1,
                ),
            }
            for idx in range(len(specs))
        ],
        "animations": anim_names,
        "landmarks": merged_lm,
    }
    return out_bytes, info


def inspect_rig_glb(glb_bytes: bytes) -> dict[str, Any]:
    """Return full skeleton bones, skin count, animation clips, and mesh stats for a GLB."""
    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    stats = glb._glb_stats(glb_bytes)
    nodes = gltf.get("nodes", [])
    accessors = gltf.get("accessors", [])
    skins = gltf.get("skins", []) or []

    bones: list[dict[str, Any]] = []
    if skins:
        joint_ids = list(skins[0].get("joints", []) or [])
        node_to_bone = {nid: idx for idx, nid in enumerate(joint_ids)}
        parent_of: dict[int, int] = {}
        for nid, nd in enumerate(nodes):
            for c in nd.get("children", []) or []:
                parent_of[c] = nid
        for b_idx, nid in enumerate(joint_ids):
            if not (0 <= nid < len(nodes)):
                continue
            nd = nodes[nid]
            p_nid = parent_of.get(nid)
            bones.append({
                "index": b_idx,
                "node_index": nid,
                "name": nd.get("name") or f"Bone_{b_idx}",
                "parent_index": node_to_bone.get(p_nid, -1) if p_nid is not None else -1,
                "translation": nd.get("translation") or [0.0, 0.0, 0.0],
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
        "stats": stats,
    }
