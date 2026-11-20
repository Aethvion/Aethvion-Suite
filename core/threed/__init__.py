"""
core/threed — 3D Game-Ready Asset Profiles, Auto-Rigging, and Animation helpers.
"""

from .game_profiles import (
    delete_custom_profile,
    find_blender_executable,
    get_profile,
    list_profiles,
    pack_engine_pbr_maps,
    process_game_ready_asset,
    resize_glb_textures,
    save_custom_profile,
)
from .rigging_engine import (
    BONE_CONVENTIONS,
    BONE_TREE,
    estimate_humanoid_landmarks,
    inspect_rig_glb,
    rig_humanoid_glb,
)

__all__ = [
    "BONE_CONVENTIONS",
    "BONE_TREE",
    "delete_custom_profile",
    "estimate_humanoid_landmarks",
    "find_blender_executable",
    "get_profile",
    "inspect_rig_glb",
    "list_profiles",
    "pack_engine_pbr_maps",
    "process_game_ready_asset",
    "resize_glb_textures",
    "rig_humanoid_glb",
    "save_custom_profile",
]
