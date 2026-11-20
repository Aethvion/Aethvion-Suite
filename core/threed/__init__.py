"""
core/threed — 3D Game-Ready Asset Profiles, Auto-Rigging, MMD VMD & Animation helpers.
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
from .mesh_thumbnail import (
    inspect_mesh_metadata,
    render_fallback_mesh_icon,
    render_glb_thumbnail,
)
from .rigging_engine import (
    BONE_CONVENTIONS,
    BONE_TREE,
    build_custom_bone_specs,
    estimate_humanoid_landmarks,
    inspect_rig_glb,
    recompute_skin_weights_glb,
    rig_humanoid_glb,
    transfer_skin_weights_glb,
    update_skin_weights_glb,
)
from .vmd_parser import (
    bake_vmd_into_glb,
    parse_vmd,
    retarget_vmd_to_skeleton,
)

__all__ = [
    "BONE_CONVENTIONS",
    "BONE_TREE",
    "bake_vmd_into_glb",
    "build_custom_bone_specs",
    "delete_custom_profile",
    "estimate_humanoid_landmarks",
    "find_blender_executable",
    "get_profile",
    "inspect_mesh_metadata",
    "inspect_rig_glb",
    "list_profiles",
    "pack_engine_pbr_maps",
    "parse_vmd",
    "process_game_ready_asset",
    "recompute_skin_weights_glb",
    "render_fallback_mesh_icon",
    "render_glb_thumbnail",
    "resize_glb_textures",
    "retarget_vmd_to_skeleton",
    "rig_humanoid_glb",
    "save_custom_profile",
    "transfer_skin_weights_glb",
    "update_skin_weights_glb",
]
