"""
Tests for:
1. FLUX.1 Kontext Dev (FP8) catalog entry, Diffusers directory detection, Model Hub
   endpoint exposure, delete guard, and Automate `image.kontext` node (bypass + edit).
2. Toggleable `flow.pause` gate node (bypass, continue, stop_workflow, skip_branch)
   and `/api/automate/runs/{run_id}/gates/{node_id}` route behavior.
3. Unified `output.preview` node pass-through for both images and 3D `.glb` meshes.
"""
from __future__ import annotations

import asyncio
import json
import threading
from pathlib import Path

import pytest
from fastapi import HTTPException
from PIL import Image

from core.assets import store
from core.automate import automate_routes
from core.automate.executor import WorkflowExecutor
from core.image.local_image_engine import LocalDiffusersEngine
from core.interfaces.dashboard import photo_routes
from core.modelhub import hub, registry
from core.utils.paths import SUGGESTED_IMAGE_MODELS


@pytest.fixture(autouse=True)
def isolated_env(tmp_path, monkeypatch):
    """Isolate asset storage, local model directories, and workflow storage."""
    monkeypatch.setattr(store, "ASSETS_ROOT", tmp_path / "assets")
    monkeypatch.setattr(store, "_FILES_DIR", tmp_path / "assets" / "files")
    monkeypatch.setattr(store, "_META_DIR", tmp_path / "assets" / "meta")
    monkeypatch.setattr(store, "_cache", None)

    models_img = tmp_path / "localmodels" / "image"
    models_img.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(photo_routes, "LOCAL_MODELS_IMAGE", models_img)
    monkeypatch.setattr(registry, "LOCAL_MODELS_IMAGE", models_img)
    monkeypatch.setattr(registry, "ENDPOINTS_DIR", tmp_path / "endpoints")

    wf_dir = tmp_path / "workflows"
    wf_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(automate_routes, "_DATA_DIR", wf_dir)
    yield tmp_path


def _wf(nodes, conns, name="test", wf_id="wf_test"):
    return {"id": wf_id, "name": name, "nodes": nodes, "connections": conns}


def _n(nid, ntype, **props):
    return {"id": nid, "type": ntype, "label": nid, "properties": props}


def _c(src, sport, tgt, tport):
    return {
        "sourceNodeId": src,
        "sourcePort": sport,
        "targetNodeId": tgt,
        "targetPort": tport,
    }


def _trig(tgt):
    return _c("t", "trigger", tgt, "__trigger__")


def _make_diffusers_dir(base: Path, name: str, class_name: str = "FluxKontextPipeline", *, incomplete: bool = False) -> Path:
    d = base / name
    (d / "transformer").mkdir(parents=True, exist_ok=True)
    (d / "model_index.json").write_text(
        json.dumps({"_class_name": class_name, "_diffusers_version": "0.35.0.dev0"}),
        encoding="utf-8",
    )
    weight = d / "transformer" / "diffusion_pytorch_model.safetensors"
    weight.write_bytes(b"FAKE_SAFETENSORS_WEIGHTS_123456")
    if incomplete:
        (d / "transformer" / "diffusion_pytorch_model.safetensors.part").write_bytes(b"partial")
    return d


def _create_test_image(tmp_path: Path, name: str = "hero.png") -> Path:
    p = tmp_path / name
    Image.new("RGBA", (128, 128), (120, 80, 190, 255)).save(p)
    return p


# 1. FLUX.1 Kontext catalog, diffusers dir detection, endpoint & delete

def test_flux_kontext_catalog_and_diffusers_detection(isolated_env):
    models_img = photo_routes.LOCAL_MODELS_IMAGE

    raw = json.loads(Path(SUGGESTED_IMAGE_MODELS).read_text(encoding="utf-8"))
    by_id = {m["id"]: m for m in raw["image_models"]}
    assert "flux-kontext-dev-fp8" in by_id
    kx = by_id["flux-kontext-dev-fp8"]
    assert kx["format"] == "diffusers"
    assert kx["hf_repo"] == "unsloth/FLUX.1-Kontext-dev"
    assert float(kx["recommended_cfg"]) == 2.5

    # Missing -> False
    target = models_img / "flux-kontext-dev-fp8"
    assert photo_routes._is_diffusers_dir(target) is False
    assert photo_routes._resolve_local_checkpoint("flux-kontext-dev-fp8") is None

    # Incomplete (.part file inside subdir) -> False
    _make_diffusers_dir(models_img, "flux-kontext-dev-fp8", incomplete=True)
    assert photo_routes._is_diffusers_dir(target) is False
    assert photo_routes._resolve_local_checkpoint("flux-kontext-dev-fp8") is None

    # Remove .part -> complete Diffusers directory
    (target / "transformer" / "diffusion_pytorch_model.safetensors.part").unlink()
    assert photo_routes._is_diffusers_dir(target) is True
    assert photo_routes._resolve_local_checkpoint("flux-kontext-dev-fp8") == target

    # Engine model type detection distinguishes Kontext vs base FLUX
    engine = LocalDiffusersEngine()
    assert engine._detect_model_type(target) == "flux_kontext"
    flux_dir = _make_diffusers_dir(models_img, "custom-flux", class_name="FluxPipeline")
    assert engine._detect_model_type(flux_dir) == "flux"


def test_flux_kontext_endpoint_and_delete(isolated_env):
    models_img = photo_routes.LOCAL_MODELS_IMAGE

    eps_before = {ep["id"]: ep for ep in registry._image_endpoints()}
    assert "image:flux-kontext-dev-fp8" in eps_before
    assert "image.edit" in eps_before["image:flux-kontext-dev-fp8"]["capabilities"]
    assert eps_before["image:flux-kontext-dev-fp8"]["available"] is False

    target = _make_diffusers_dir(models_img, "flux-kontext-dev-fp8")
    eps_after = {ep["id"]: ep for ep in registry._image_endpoints()}
    assert eps_after["image:flux-kontext-dev-fp8"]["available"] is True

    listed = asyncio.run(photo_routes.get_available_models())
    suggested = {m["id"]: m for m in listed.get("suggested", [])}
    assert suggested["flux-kontext-dev-fp8"]["installed"] is True
    assert suggested["flux-kontext-dev-fp8"]["size_bytes"] > 0

    # Delete rejects traversal and deletes diffusers directory cleanly
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(photo_routes.delete_local_model("../escape"))
    assert exc_info.value.status_code == 400

    res = asyncio.run(photo_routes.delete_local_model("flux-kontext-dev-fp8"))
    assert res.get("success") is True
    assert not target.exists()


# 2. image.kontext Automate node (bypass & active edit)

def test_image_kontext_bypass_and_edit(isolated_env, monkeypatch):
    img_path = _create_test_image(isolated_env, "warrior.png")
    edited_path = isolated_env / "warrior_clay.png"
    Image.new("RGBA", (128, 128), (205, 200, 195, 255)).save(edited_path)
    edited_asset = store.create_from_file(
        edited_path, kind="image", name="warrior_clay.png", source={"type": "test"}
    )

    calls = []

    def fake_invoke(endpoint_id, capability, **kwargs):
        calls.append({"endpoint": endpoint_id, "capability": capability, **kwargs})
        return hub.InvokeResult(
            ok=True,
            endpoint=endpoint_id,
            capability=capability,
            assets=[edited_asset],
        )

    monkeypatch.setattr(hub, "invoke", fake_invoke)

    # 1) Bypassed via enabled=False -> returns input image unchanged without calling hub.invoke
    wf_bypass = _wf(
        [
            _n("t", "trigger.manual"),
            _n("img", "input.image", image=str(img_path)),
            _n("kx", "image.kontext", enabled=False, preset="clay_apose"),
        ],
        [_trig("kx"), _c("img", "image", "kx", "image")],
    )
    res_bypass = WorkflowExecutor(wf_bypass).execute()
    assert res_bypass["ok"], res_bypass["node_errors"]
    assert calls == []
    assert res_bypass["node_outputs"]["kx"]["image"]["id"] == res_bypass["node_outputs"]["img"]["image"]["id"]

    # 2) Active with clay_apose preset -> sends action="edit" & Clay A-pose prompt
    wf_edit = _wf(
        [
            _n("t", "trigger.manual"),
            _n("img", "input.image", image=str(img_path)),
            _n("kx", "image.kontext", enabled=True, preset="clay_apose", prompt="keep cape symmetric", steps=20, guidance_scale=2.5),
        ],
        [_trig("kx"), _c("img", "image", "kx", "image")],
    )
    res_edit = WorkflowExecutor(wf_edit).execute()
    assert res_edit["ok"], res_edit["node_errors"]
    assert len(calls) == 1
    assert calls[0]["endpoint"] == "image:flux-kontext-dev-fp8"
    assert calls[0]["capability"] == "image.edit"
    assert calls[0]["image"]["id"] == res_edit["node_outputs"]["img"]["image"]["id"]
    assert calls[0]["params"]["action"] == "edit"
    assert calls[0]["params"]["size"] == "auto"
    assert calls[0]["params"]["steps"] == 20
    assert calls[0]["params"]["cfg_scale"] == 2.5
    assert "clay" in calls[0]["prompt"].lower()
    assert "a-pose" in calls[0]["prompt"].lower()
    assert "keep cape symmetric" in calls[0]["prompt"].lower()
    assert res_edit["node_outputs"]["kx"]["image"]["id"] == edited_asset["id"]

    # 3) Custom preset uses exact prompt without preset prefix
    calls.clear()
    wf_custom = _wf(
        [
            _n("t", "trigger.manual"),
            _n("img", "input.image", image=str(img_path)),
            _n("kx", "image.kontext", enabled=True, preset="custom", prompt="isolate armor on white studio background"),
        ],
        [_trig("kx"), _c("img", "image", "kx", "image")],
    )
    res_custom = WorkflowExecutor(wf_custom).execute()
    assert res_custom["ok"], res_custom["node_errors"]
    assert calls[0]["prompt"] == "isolate armor on white studio background"

    # 4) Node definition defaults preset to "custom" and includes "apose_3d_ready"
    node_def = json.loads(Path("core/config/automate/nodes/image.kontext.json").read_text(encoding="utf-8"))
    preset_prop = next(pr for pr in node_def["properties"] if pr["key"] == "preset")
    assert preset_prop["default"] == "custom"
    assert "apose_3d_ready" in preset_prop["options"]

    # 5) Omitting preset defaults to custom -> sends exact prompt without clay prefix
    calls.clear()
    wf_default_custom = _wf(
        [
            _n("t", "trigger.manual"),
            _n("img", "input.image", image=str(img_path)),
            _n("kx", "image.kontext", enabled=True, prompt="stand in clean T-pose"),
        ],
        [_trig("kx"), _c("img", "image", "kx", "image")],
    )
    res_def = WorkflowExecutor(wf_default_custom).execute()
    assert res_def["ok"], res_def["node_errors"]
    assert calls[0]["prompt"] == "stand in clean T-pose"

    # 6) Empty prompt under preset="custom" fails clearly instead of falling back to clay
    calls.clear()
    wf_empty_custom = _wf(
        [
            _n("t", "trigger.manual"),
            _n("img", "input.image", image=str(img_path)),
            _n("kx", "image.kontext", enabled=True, preset="custom", prompt=""),
        ],
        [_trig("kx"), _c("img", "image", "kx", "image")],
    )
    res_empty = WorkflowExecutor(wf_empty_custom).execute()
    assert res_empty["ok"] is False
    assert "custom" in res_empty["node_errors"]["kx"].lower()
    assert calls == []

    # 7) apose_3d_ready re-poses cleanly while preserving original look (no clay/figurine terms)
    calls.clear()
    wf_apose = _wf(
        [
            _n("t", "trigger.manual"),
            _n("img", "input.image", image=str(img_path)),
            _n("kx", "image.kontext", enabled=True, preset="apose_3d_ready"),
        ],
        [_trig("kx"), _c("img", "image", "kx", "image")],
    )
    res_apose = WorkflowExecutor(wf_apose).execute()
    assert res_apose["ok"], res_apose["node_errors"]
    p_apose = calls[0]["prompt"].lower()
    assert "a-pose" in p_apose
    assert "original art style" in p_apose
    assert "clay" not in p_apose
    assert "figurine" not in p_apose


# 3. flow.pause gate node & route

def test_flow_pause_bypass_continue_stop_and_skip_branch():
    # 1) Bypass via wired global.toggle = False -> no paused event, downstream executes
    events_bypass = []
    wf_bypass = _wf(
        [
            _n("t", "trigger.manual"),
            _n("tog", "global.toggle", name="pause_on", value=False),
            _n("txt", "input.text", value="hello-pass"),
            _n("p", "flow.pause", enabled=True, message="Check me"),
            _n("out", "output.display"),
        ],
        [
            _trig("tog"),
            _trig("p"),
            _c("tog", "out", "p", "enabled"),
            _c("txt", "out", "p", "in"),
            _c("p", "out", "out", "in"),
        ],
    )
    res_bypass = WorkflowExecutor(wf_bypass, event_callback=events_bypass.append).execute()
    assert res_bypass["ok"], res_bypass["node_errors"]
    assert res_bypass["node_outputs"]["p"]["decision"] == "bypassed"
    assert res_bypass["node_outputs"]["p"]["out"] == "hello-pass"
    assert res_bypass["node_status"]["out"] == "done"
    assert not any(ev.get("status") == "paused" for ev in events_bypass)

    # 2) Paused -> Continue via resolve_run_gate API handler
    paused_evt = threading.Event()
    paused_payload = {}

    def on_evt_continue(ev):
        if ev.get("type") == "node_status" and ev.get("node_id") == "pause1" and ev.get("status") == "paused":
            paused_payload.update(ev)
            paused_evt.set()

    wf_cont = _wf(
        [
            _n("t", "trigger.manual"),
            _n("txt", "input.text", value="artifact-ready"),
            _n("pause1", "flow.pause", enabled=True, message="Inspect preview before continuing"),
            _n("out", "output.display"),
        ],
        [_trig("pause1"), _c("txt", "out", "pause1", "in"), _c("pause1", "out", "out", "in")],
    )
    ex_cont = WorkflowExecutor(wf_cont, event_callback=on_evt_continue, run_id="run_test_pause_cont")
    automate_routes._ACTIVE_RUNS[ex_cont.run_id] = ex_cont
    holder = {}
    th = threading.Thread(target=lambda: holder.setdefault("res", ex_cont.execute()), daemon=True)
    try:
        th.start()
        assert paused_evt.wait(timeout=5), "Workflow did not reach pause gate within timeout"
        assert paused_payload["run_id"] == "run_test_pause_cont"
        assert paused_payload["message"] == "Inspect preview before continuing"

        # Invalid action -> 400, unknown run -> 404, wrong node -> 409
        with pytest.raises(HTTPException) as bad_act:
            asyncio.run(automate_routes.resolve_run_gate("run_test_pause_cont", "pause1", automate_routes.GateDecisionBody(action="nope")))
        assert bad_act.value.status_code == 400
        with pytest.raises(HTTPException) as bad_run:
            asyncio.run(automate_routes.resolve_run_gate("run_missing", "pause1", automate_routes.GateDecisionBody(action="continue")))
        assert bad_run.value.status_code == 404
        with pytest.raises(HTTPException) as bad_node:
            asyncio.run(automate_routes.resolve_run_gate("run_test_pause_cont", "other", automate_routes.GateDecisionBody(action="continue")))
        assert bad_node.value.status_code == 409

        gate_res = asyncio.run(
            automate_routes.resolve_run_gate(
                "run_test_pause_cont", "pause1", automate_routes.GateDecisionBody(action="continue")
            )
        )
        assert gate_res["ok"] is True
        assert gate_res["action"] == "continue"

        th.join(timeout=5)
        assert not th.is_alive(), "Executor thread did not finish after continue"
        res_cont = holder["res"]
        assert res_cont["ok"], res_cont["node_errors"]
        assert res_cont["node_outputs"]["pause1"]["decision"] == "continued"
        assert res_cont["node_outputs"]["pause1"]["out"] == "artifact-ready"
        assert res_cont["node_status"]["out"] == "done"
    finally:
        ex_cont.cancel()
        automate_routes._ACTIVE_RUNS.pop(ex_cont.run_id, None)
        th.join(timeout=2)

    # 3) Paused -> Stop with on_stop="stop_workflow" stops downstream
    paused_stop = threading.Event()
    wf_stop = _wf(
        [
            _n("t", "trigger.manual"),
            _n("txt", "input.text", value="stop-me"),
            _n("pause1", "flow.pause", enabled=True, on_stop="stop_workflow"),
            _n("out", "output.display"),
        ],
        [_trig("pause1"), _c("txt", "out", "pause1", "in"), _c("pause1", "out", "out", "in")],
    )
    ex_stop = WorkflowExecutor(
        wf_stop,
        event_callback=lambda ev: paused_stop.set()
        if (ev.get("node_id") == "pause1" and ev.get("status") == "paused")
        else None,
    )
    holder_stop = {}
    th_stop = threading.Thread(target=lambda: holder_stop.setdefault("res", ex_stop.execute()), daemon=True)
    try:
        th_stop.start()
        assert paused_stop.wait(timeout=5)
        assert ex_stop.resolve_gate("pause1", "stop") is True
        th_stop.join(timeout=5)
        assert not th_stop.is_alive()
        res_stop = holder_stop["res"]
        assert res_stop["ok"] is False
        assert res_stop["cancelled"] is True
        assert res_stop["node_status"]["pause1"] == "skipped"
        assert res_stop["node_status"]["out"] == "skipped"
    finally:
        ex_stop.cancel()
        th_stop.join(timeout=2)

    # 4) Paused -> Stop with on_stop="skip_branch" skips branch while sibling continues
    paused_skip = threading.Event()
    wf_skip = _wf(
        [
            _n("t", "trigger.manual"),
            _n("txt", "input.text", value="branch-val"),
            _n("pause1", "flow.pause", enabled=True, on_stop="skip_branch"),
            _n("down", "output.display"),
            _n("sib", "output.display"),
        ],
        [
            _trig("pause1"),
            _trig("sib"),
            _c("txt", "out", "pause1", "in"),
            _c("pause1", "out", "down", "in"),
            _c("txt", "out", "sib", "in"),
        ],
    )
    ex_skip = WorkflowExecutor(
        wf_skip,
        event_callback=lambda ev: paused_skip.set()
        if (ev.get("node_id") == "pause1" and ev.get("status") == "paused")
        else None,
    )
    holder_skip = {}
    th_skip = threading.Thread(target=lambda: holder_skip.setdefault("res", ex_skip.execute()), daemon=True)
    try:
        th_skip.start()
        assert paused_skip.wait(timeout=5)
        assert ex_skip.resolve_gate("pause1", "stop") is True
        th_skip.join(timeout=5)
        assert not th_skip.is_alive()
        res_skip = holder_skip["res"]
        assert res_skip["ok"] is True
        assert res_skip["node_status"]["pause1"] == "skipped"
        assert res_skip["node_status"]["down"] == "skipped"
        assert res_skip["node_status"]["sib"] == "done"
    finally:
        ex_skip.cancel()
        th_skip.join(timeout=2)


# 4. output.preview pass-through (image + 3D mesh) & template wiring

def test_output_preview_image_and_mesh_passthrough(isolated_env):
    img_path = _create_test_image(isolated_env, "prop.png")
    wf_img = _wf(
        [
            _n("t", "trigger.manual"),
            _n("img", "input.image", image=str(img_path)),
            _n("prev", "output.preview", full_res=True, inline_3d=True),
            _n("down", "output.display"),
        ],
        [_trig("prev"), _c("img", "image", "prev", "in"), _c("prev", "out", "down", "in")],
    )
    res_img = WorkflowExecutor(wf_img).execute()
    assert res_img["ok"], res_img["node_errors"]
    prev_out = res_img["node_outputs"]["prev"]
    assert prev_out["out"]["kind"] == "image"
    assert prev_out["_preview"]["id"] == prev_out["out"]["id"]
    assert prev_out["_display"]["id"] == prev_out["out"]["id"]
    assert res_img["node_outputs"]["down"]["_display"]["id"] == prev_out["out"]["id"]

    # Mesh asset pass-through via demo:mesh -> output.preview -> output.display
    wf_mesh = _wf(
        [
            _n("t", "trigger.manual"),
            _n("img", "input.image", image=str(img_path)),
            _n("gen", "model3d.hunyuan", enabled=True, endpoint="demo:mesh"),
            _n("prev", "output.preview", full_res=False, inline_3d=True),
            _n("down", "output.display"),
        ],
        [
            _trig("gen"),
            _c("img", "image", "gen", "image"),
            _c("gen", "mesh", "prev", "in"),
            _c("prev", "out", "down", "in"),
        ],
    )
    res_mesh = WorkflowExecutor(wf_mesh).execute()
    assert res_mesh["ok"], res_mesh["node_errors"]
    mesh_out = res_mesh["node_outputs"]["prev"]
    assert mesh_out["out"]["kind"] == "mesh"
    assert mesh_out["_preview"]["kind"] == "mesh"
    assert mesh_out["_display"]["kind"] == "mesh"
    assert res_mesh["node_outputs"]["down"]["_display"]["id"] == mesh_out["out"]["id"]

    # Dual 3D studio template wiring check
    raw_wf = json.loads(Path("core/automate/config/gamedev_image_to_3d_dual.json").read_text(encoding="utf-8"))
    nodes_by_id = {n["id"]: n for n in raw_wf["nodes"]}
    assert nodes_by_id["kontext"]["type"] == "image.kontext"
    assert nodes_by_id["kontext"]["properties"]["enabled"] is False
    assert nodes_by_id["preview_prep"]["type"] == "output.preview"
    assert nodes_by_id["pause_review"]["type"] == "flow.pause"
    assert nodes_by_id["pause_review"]["properties"]["enabled"] is False
    assert nodes_by_id["out_trellis_mesh"]["type"] == "output.preview"
    assert nodes_by_id["out_hunyuan_mesh"]["type"] == "output.preview"


def test_local_engine_reports_missing_packages_and_cuda_errors(isolated_env, monkeypatch):
    import importlib.util
    import torch

    kontext_dir = _make_diffusers_dir(photo_routes.LOCAL_MODELS_IMAGE, "flux-kontext-dev-fp8")
    engine = LocalDiffusersEngine()
    real_find_spec = importlib.util.find_spec

    # 1) Missing diffusers -> get_status() flags installed=False & load_model() raises actionable RuntimeError
    def fake_find_spec_missing(name, package=None):
        if name in ("diffusers", "sentencepiece"):
            return None
        return real_find_spec(name, package) if name not in ("diffusers", "sentencepiece") else None

    monkeypatch.setattr(importlib.util, "find_spec", fake_find_spec_missing)
    status = engine.get_status()
    assert status["installed"] is False
    assert status["diffusers_installed"] is False
    assert "diffusers" in status["missing_packages"]
    assert "sentencepiece" in status["missing_packages"]

    with pytest.raises(RuntimeError, match=r"Missing required local image package\(s\).*diffusers.*pip install"):
        engine.load_model(kontext_dir)

    # 2) Packages installed, CUDA unavailable -> load_model() raises actionable CUDA RuntimeError
    monkeypatch.setattr(importlib.util, "find_spec", lambda name, package=None: object())
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match=r"CUDA GPU is not available.*cu126"):
        engine.load_model(kontext_dir)


def test_filter_diffusers_repo_files_skips_redundant_root_checkpoints():
    from types import SimpleNamespace

    siblings = [
        SimpleNamespace(rfilename="model_index.json", size=500),
        SimpleNamespace(rfilename="flux1-kontext-dev.safetensors", size=23_800_000_000),
        SimpleNamespace(rfilename="ae.safetensors", size=340_000_000),
        SimpleNamespace(rfilename="teaser.png", size=1_000_000),
        SimpleNamespace(rfilename=".gitattributes", size=100),
        SimpleNamespace(rfilename="transformer/config.json", size=400),
        SimpleNamespace(rfilename="transformer/diffusion_pytorch_model-00001-of-00003.safetensors", size=9_980_000_000),
        SimpleNamespace(rfilename="vae/diffusion_pytorch_model.safetensors", size=170_000_000),
        SimpleNamespace(rfilename="text_encoder/model.safetensors", size=250_000_000),
    ]
    filtered = photo_routes._filter_diffusers_repo_files(siblings)
    names = [rf for rf, _ in filtered]
    assert "flux1-kontext-dev.safetensors" not in names
    assert "ae.safetensors" not in names
    assert "teaser.png" not in names
    assert ".gitattributes" not in names
    assert "transformer/config.json" in names
    assert "transformer/diffusion_pytorch_model-00001-of-00003.safetensors" in names
    assert "vae/diffusion_pytorch_model.safetensors" in names
    assert "text_encoder/model.safetensors" in names
    assert names[-1] == "model_index.json"
