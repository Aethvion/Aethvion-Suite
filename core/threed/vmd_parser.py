"""
core/threed/vmd_parser.py
Binary MMD (.vmd) motion parser, humanoid retargeter, and glTF 2.0 animation baker.
"""
from __future__ import annotations

import copy
import math
import struct
from typing import Any

import numpy as np

from core.modelhub import glb

# Standard Japanese MMD / PMX bone names -> 22 canonical humanoid bone IDs
VMD_BONE_TO_CANONICAL: dict[str, str] = {
    "センター": "hips",
    "グルーブ": "hips",
    "全ての親": "hips",
    "下半身": "hips",
    "上半身": "spine",
    "上半身2": "chest",
    "首": "neck",
    "頭": "head",
    "左肩": "left_shoulder",
    "左腕": "left_upper_arm",
    "左ひじ": "left_lower_arm",
    "左手首": "left_hand",
    "右肩": "right_shoulder",
    "右腕": "right_upper_arm",
    "右ひじ": "right_lower_arm",
    "右手首": "right_hand",
    "左足": "left_upper_leg",
    "左足D": "left_upper_leg",
    "左ひざ": "left_lower_leg",
    "左ひざD": "left_lower_leg",
    "左足首": "left_foot",
    "左足首D": "left_foot",
    "左つま先": "left_toes",
    "左足先EX": "left_toes",
    "右足": "right_upper_leg",
    "右足D": "right_upper_leg",
    "右ひざ": "right_lower_leg",
    "右ひざD": "right_lower_leg",
    "右足首": "right_foot",
    "右足首D": "right_foot",
    "右つま先": "right_toes",
    "右足先EX": "right_toes",
}

VMD_TRANSLATION_BONES: set[str] = {"センター", "グルーブ", "全ての親"}

_HIPS_TRANS_PRIORITY = ("センター", "グルーブ", "全ての親")
_HIPS_ROT_PRIORITY = ("下半身", "センター", "グルーブ", "全ての親")

_KEYFRAME_STRUCT = struct.Struct("<15sIfffffff64s")


def _norm_bone_key(name: str) -> str:
    return "".join(ch for ch in name.lower() if ch.isalnum())


def parse_vmd(vmd_bytes: bytes) -> dict[str, Any]:
    """Parse a binary MMD .vmd motion file (v1 or v2) into per-bone keyframes."""
    if not isinstance(vmd_bytes, (bytes, bytearray)) or len(vmd_bytes) < 44:
        raise ValueError("File is too small to be a valid VMD motion file.")

    if vmd_bytes.startswith(b"Vocaloid Motion Data 0002"):
        version = 2
        header_size = 50  # 30 magic + 20 model_name
    elif vmd_bytes.startswith(b"Vocaloid Motion Data file"):
        version = 1
        header_size = 40  # 30 magic + 10 model_name
    else:
        raise ValueError("Invalid VMD header (expected 'Vocaloid Motion Data 0002' or v1).")

    if len(vmd_bytes) < header_size + 4:
        raise ValueError("Truncated VMD header.")

    model_name = vmd_bytes[30:header_size].split(b"\x00", 1)[0].decode("cp932", errors="replace").strip()
    frame_count = struct.unpack_from("<I", vmd_bytes, header_size)[0]
    offset = header_size + 4

    max_possible = max(0, (len(vmd_bytes) - offset) // _KEYFRAME_STRUCT.size)
    if frame_count > max_possible:
        raise ValueError(
            f"Truncated VMD bone keyframes (expected {frame_count}, buffer has space for {max_possible})."
        )

    bones_by_frame: dict[str, dict[int, dict[str, Any]]] = {}
    max_frame = 0
    for i in range(frame_count):
        raw_name, f_num, px, py, pz, qx, qy, qz, qw, _interp = _KEYFRAME_STRUCT.unpack_from(
            vmd_bytes, offset + i * _KEYFRAME_STRUCT.size
        )
        b_name = raw_name.split(b"\x00", 1)[0].decode("cp932", errors="replace").strip()
        if not b_name:
            continue
        f_int = max(0, int(f_num))
        if f_int > max_frame:
            max_frame = f_int
        bones_by_frame.setdefault(b_name, {})[f_int] = {
            "frame": f_int,
            "pos": [float(px), float(py), float(pz)],
            "quat": [float(qx), float(qy), float(qz), float(qw)],
        }

    bones: dict[str, list[dict[str, Any]]] = {
        b_name: [frames[f] for f in sorted(frames)]
        for b_name, frames in bones_by_frame.items()
    }
    duration_sec = round(max_frame / 30.0, 4)

    return {
        "version": version,
        "model_name": model_name,
        "frame_count": int(frame_count),
        "max_frame": int(max_frame),
        "duration_sec": duration_sec,
        "bones": bones,
    }


def _convert_vmd_pos(pos: list[float], scale: float, flip_z: bool) -> list[float]:
    px, py, pz = float(pos[0]), float(pos[1]), float(pos[2])
    if flip_z:
        return [-px * scale, py * scale, pz * scale]
    return [px * scale, py * scale, -pz * scale]


def _convert_vmd_quat(quat: list[float], flip_z: bool) -> list[float]:
    qx, qy, qz, qw = float(quat[0]), float(quat[1]), float(quat[2]), float(quat[3])
    if flip_z:
        out = [qx, -qy, -qz, qw]
    else:
        out = [-qx, -qy, qz, qw]
    norm = math.sqrt(out[0] ** 2 + out[1] ** 2 + out[2] ** 2 + out[3] ** 2)
    if norm < 1e-6:
        return [0.0, 0.0, 0.0, 1.0]
    return [v / norm for v in out]


def _enforce_quat_continuity(quats: list[list[float]]) -> list[list[float]]:
    if not quats:
        return quats
    out = [list(quats[0])]
    for i in range(1, len(quats)):
        prev = out[-1]
        cur = list(quats[i])
        dot = prev[0] * cur[0] + prev[1] * cur[1] + prev[2] * cur[2] + prev[3] * cur[3]
        if dot < 0.0:
            cur = [-v for v in cur]
        out.append(cur)
    return out


def _prune_keyframes(times: list[float], values: list[list[float]], eps: float = 1e-4) -> tuple[list[float], list[list[float]]]:
    if len(times) <= 2:
        return times, values
    kept_t = [times[0]]
    kept_v = [values[0]]
    for i in range(1, len(times) - 1):
        prev_v = kept_v[-1]
        cur_v = values[i]
        next_v = values[i + 1]
        d_prev = max(abs(cur_v[k] - prev_v[k]) for k in range(len(cur_v)))
        d_next = max(abs(next_v[k] - cur_v[k]) for k in range(len(cur_v)))
        if d_prev <= eps and d_next <= eps:
            continue
        kept_t.append(times[i])
        kept_v.append(cur_v)
    kept_t.append(times[-1])
    kept_v.append(values[-1])
    return kept_t, kept_v


def _build_target_bone_lookup(
    target_bones: list[dict[str, Any]],
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    from core.threed.rigging_engine import BONE_CONVENTIONS  # noqa: PLC0415

    name_to_canonical: dict[str, str] = {}
    norm_to_canonical: dict[str, str] = {}
    for conv_map in BONE_CONVENTIONS.values():
        for can, bname in conv_map.items():
            name_to_canonical[bname] = can
            norm_to_canonical[_norm_bone_key(bname)] = can
            norm_to_canonical[_norm_bone_key(can)] = can

    by_canonical: dict[str, dict[str, Any]] = {}
    by_exact_name: dict[str, dict[str, Any]] = {}
    by_norm_name: dict[str, dict[str, Any]] = {}

    for idx, b in enumerate(target_bones):
        bname = str(b.get("name") or "")
        entry = {
            "name": bname,
            "index": int(b.get("index", idx)),
            "translation": list(b.get("translation") or [0.0, 0.0, 0.0]),
            "canonical": b.get("canonical") or name_to_canonical.get(bname) or norm_to_canonical.get(_norm_bone_key(bname)),
        }
        by_exact_name[bname] = entry
        by_norm_name[_norm_bone_key(bname)] = entry
        can = entry["canonical"]
        if can and can not in by_canonical:
            by_canonical[can] = entry

    return by_canonical, by_exact_name, by_norm_name


def retarget_vmd_to_skeleton(
    vmd_data: dict[str, Any],
    target_bones: list[dict[str, Any]],
    *,
    clip_name: str = "MMD_Motion",
    char_height: float = 1.75,
    flip_z: bool = False,
) -> dict[str, Any]:
    """Retarget parsed VMD bone keyframes onto a target GLB skeleton."""
    by_canonical, by_exact, by_norm = _build_target_bone_lookup(target_bones)
    vmd_bones: dict[str, list[dict[str, Any]]] = vmd_data.get("bones") or {}

    scale = 0.08 * (max(0.2, float(char_height or 1.75)) / 1.58)
    tracks: list[dict[str, Any]] = []
    matched_bones: list[str] = []
    unmatched_bones: list[str] = []

    # Resolve hips translation + rotation with explicit priority rules
    hips_target = by_canonical.get("hips") or (target_bones[0] if target_bones else None)
    hips_trans_src = next((k for k in _HIPS_TRANS_PRIORITY if vmd_bones.get(k)), None)
    hips_rot_src = next((k for k in _HIPS_ROT_PRIORITY if vmd_bones.get(k)), None)

    if hips_target is not None:
        rest_t = [float(x) for x in (hips_target.get("translation") or [0.0, 0.0, 0.0])]
        if hips_trans_src:
            frames = vmd_bones[hips_trans_src]
            times = [round(kf["frame"] / 30.0, 6) for kf in frames]
            vals = []
            for kf in frames:
                cpos = _convert_vmd_pos(kf["pos"], scale, flip_z)
                vals.append([
                    round(rest_t[0] + cpos[0], 6),
                    round(rest_t[1] + cpos[1], 6),
                    round(rest_t[2] + cpos[2], 6),
                ])
            times, vals = _prune_keyframes(times, vals)
            tracks.append({
                "bone_name": hips_target["name"],
                "bone_index": int(hips_target["index"]),
                "path": "translation",
                "times": times,
                "values": vals,
            })
            matched_bones.append(f"{hips_trans_src} -> {hips_target['name']} (pos)")

        if hips_rot_src:
            frames = vmd_bones[hips_rot_src]
            times = [round(kf["frame"] / 30.0, 6) for kf in frames]
            quats = _enforce_quat_continuity([_convert_vmd_quat(kf["quat"], flip_z) for kf in frames])
            quats = [[round(v, 6) for v in q] for q in quats]
            times, quats = _prune_keyframes(times, quats)
            tracks.append({
                "bone_name": hips_target["name"],
                "bone_index": int(hips_target["index"]),
                "path": "rotation",
                "times": times,
                "values": quats,
            })
            matched_bones.append(f"{hips_rot_src} -> {hips_target['name']} (rot)")

    # Map all non-hips VMD bones in declaration order (respecting canonical priority so standard beats *D/*EX)
    used_canonicals: set[str] = {"hips"}
    used_bone_indices: set[int] = {int(hips_target["index"])} if hips_target else set()

    ordered_items = sorted(
        vmd_bones.items(),
        key=lambda item: (1 if item[0].endswith(("D", "EX")) else 0, -len(item[1])),
    )
    for jp_name, frames in ordered_items:
        if not frames:
            continue
        can = VMD_BONE_TO_CANONICAL.get(jp_name)
        if can == "hips":
            # Already handled cleanly above; record skipped lower-priority hips helpers as handled
            continue

        target = None
        if can:
            if can in used_canonicals:
                continue
            target = by_canonical.get(can)
            if target is not None:
                used_canonicals.add(can)
        else:
            target = by_exact.get(jp_name) or by_norm.get(_norm_bone_key(jp_name))

        if target is None or int(target["index"]) in used_bone_indices:
            unmatched_bones.append(jp_name)
            continue

        used_bone_indices.add(int(target["index"]))
        times = [round(kf["frame"] / 30.0, 6) for kf in frames]
        quats = _enforce_quat_continuity([_convert_vmd_quat(kf["quat"], flip_z) for kf in frames])
        quats = [[round(v, 6) for v in q] for q in quats]
        times, quats = _prune_keyframes(times, quats)
        tracks.append({
            "bone_name": target["name"],
            "bone_index": int(target["index"]),
            "path": "rotation",
            "times": times,
            "values": quats,
        })
        matched_bones.append(f"{jp_name} -> {target['name']}")

    duration = float(vmd_data.get("duration_sec") or 0.0)
    if tracks:
        duration = max(duration, max((tr["times"][-1] for tr in tracks if tr["times"]), default=0.0))

    return {
        "name": clip_name or "MMD_Motion",
        "duration": round(duration, 4),
        "matched_bones": matched_bones,
        "unmatched_bones": unmatched_bones,
        "tracks": tracks,
    }


def bake_vmd_into_glb(
    glb_bytes: bytes,
    vmd_bytes: bytes,
    *,
    clip_name: str = "MMD_Motion",
    flip_z: bool = False,
) -> tuple[bytes, dict[str, Any]]:
    """Bake a parsed & retargeted VMD animation clip directly into a rigged GLB."""
    from core.threed.rigging_engine import inspect_rig_glb  # noqa: PLC0415

    insp = inspect_rig_glb(glb_bytes)
    if not insp.get("has_rig"):
        raise ValueError("Target GLB must be rigged before baking a .vmd animation.")

    vmd_data = parse_vmd(vmd_bytes)
    bounds_size = (insp.get("bounds") or {}).get("size") or [1.0, 1.75, 1.0]
    char_height = float(bounds_size[1]) if len(bounds_size) >= 2 and float(bounds_size[1]) > 0.1 else 1.75
    retargeted = retarget_vmd_to_skeleton(
        vmd_data,
        insp["bones"],
        clip_name=clip_name,
        char_height=char_height,
        flip_z=flip_z,
    )

    gltf, bin_chunk = glb.parse_glb(glb_bytes)
    gltf = copy.deepcopy(gltf)
    buf = bytearray(bin_chunk)

    skins = gltf.get("skins") or []
    joint_nodes = list(skins[0].get("joints", [])) if skins else []
    accessors = gltf.setdefault("accessors", [])
    views = gltf.setdefault("bufferViews", [])

    def _append_bv(data_bytes: bytes) -> int:
        while len(buf) % 4 != 0:
            buf.append(0)
        off = len(buf)
        buf.extend(data_bytes)
        while len(buf) % 4 != 0:
            buf.append(0)
        views.append({"buffer": 0, "byteOffset": off, "byteLength": len(data_bytes)})
        return len(views) - 1

    def _append_acc(bv_idx: int, comp_type: int, count: int, acc_type: str, *, min_v=None, max_v=None) -> int:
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

    samplers: list[dict[str, Any]] = []
    channels: list[dict[str, Any]] = []
    bones_by_idx = {int(b["index"]): b for b in insp["bones"]}

    for tr in retargeted["tracks"]:
        b_idx = int(tr["bone_index"])
        node_idx = (
            joint_nodes[b_idx]
            if 0 <= b_idx < len(joint_nodes)
            else (bones_by_idx.get(b_idx) or {}).get("node_index")
        )
        if not isinstance(node_idx, int):
            continue
        times = [float(t) for t in tr["times"]]
        if not times:
            continue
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

        vals = np.array(tr["values"], dtype="<f4")
        v_bv = _append_bv(vals.tobytes())
        v_type = "VEC4" if tr["path"] == "rotation" else "VEC3"
        v_acc = _append_acc(v_bv, 5126, len(times), v_type)

        s_idx = len(samplers)
        samplers.append({"input": t_acc, "interpolation": "LINEAR", "output": v_acc})
        channels.append({"sampler": s_idx, "target": {"node": node_idx, "path": tr["path"]}})

    target_name = retargeted["name"]
    existing_anims = [a for a in (gltf.get("animations") or []) if a.get("name") != target_name]
    if channels:
        existing_anims.append({"name": target_name, "samplers": samplers, "channels": channels})
    gltf["animations"] = existing_anims

    out_bytes = glb.build_glb(gltf, bytes(buf))
    summary = {
        "name": target_name,
        "duration": retargeted["duration"],
        "matched_count": len(retargeted["matched_bones"]),
        "unmatched_count": len(retargeted["unmatched_bones"]),
        "matched_bones": retargeted["matched_bones"],
        "unmatched_bones": retargeted["unmatched_bones"],
        "channels": len(channels),
    }
    return out_bytes, summary
