"""
Aethvion Suite — UniRig Auto-Rigging Worker
Runs VAST-AI-Research/UniRig (skeleton -> skinning -> merge) in its own isolated venv.
"""
import base64
import datetime
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from contextlib import asynccontextmanager
from typing import Optional

_original_print = print


def print(*args, **kwargs):  # noqa: A001
    ts = datetime.datetime.now().strftime("[%Y-%m-%d %H:%M:%S]")
    _original_print(ts, *args, **kwargs)


_HERE = os.path.dirname(os.path.abspath(__file__))
_REPO = os.path.join(_HERE, "unirig")
_WEIGHTS = os.path.join(_HERE, "weights")

if os.path.isdir(_REPO) and _REPO not in sys.path:
    sys.path.insert(0, _REPO)

print(f"[unirig] Repo:    {_REPO}")
print(f"[unirig] Weights: {_WEIGHTS}")

_status = "launching"
_load_error = None

import torch
import uvicorn
from fastapi import FastAPI
from pydantic import BaseModel


def _vram():
    try:
        if torch.cuda.is_available():
            u = torch.cuda.memory_reserved(0) / 1024 ** 3
            t = torch.cuda.get_device_properties(0).total_memory / 1024 ** 3
            return round(u, 3), round(t, 3)
    except Exception:
        pass
    return 0.0, 0.0


def _validate_environment():
    global _status, _load_error
    try:
        if not os.path.isdir(_REPO) or not os.path.isfile(os.path.join(_REPO, "run.py")):
            raise RuntimeError(f"UniRig repository not found inside {_REPO}")
        if not os.path.isdir(_WEIGHTS):
            raise RuntimeError(f"UniRig weights folder not found inside {_WEIGHTS}")
        for pkg in ("transformers", "trimesh", "einops"):
            __import__(pkg)
        _status = "ready"
        print("[unirig] Worker environment validated and ready.")
    except Exception as e:
        _status = "failed"
        _load_error = f"{e}\n{traceback.format_exc()}"
        print(f"[unirig] Validation FAILED: {_load_error}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    threading.Thread(target=_validate_environment, daemon=True).start()
    yield


app = FastAPI(lifespan=lifespan)


class RigRequest(BaseModel):
    mesh_base64: str
    seed: Optional[int] = 12345
    faces_target_count: int = 50000
    output_format: str = "glb"


@app.get("/health")
def health():
    u, t = _vram()
    out = {"status": _status, "vram_used": u, "vram_total": t}
    if _load_error:
        out["error"] = _load_error
    return out


def _run_step(cmd: list[str], env: dict[str, str], label: str) -> None:
    print(f"[unirig] Running {label}: {' '.join(cmd)}")
    proc = subprocess.run(cmd, cwd=_REPO, env=env, capture_output=True, text=True, timeout=600)
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()[-800:]
        raise RuntimeError(f"UniRig {label} failed: {tail}")


@app.post("/rig")
def rig_mesh(req: RigRequest):
    if _status != "ready":
        return {"success": False, "error": _load_error or f"Worker status is '{_status}'"}

    raw_b64 = req.mesh_base64
    if "," in raw_b64:
        raw_b64 = raw_b64.split(",", 1)[1]
    mesh_bytes = base64.b64decode(raw_b64)

    t0 = time.perf_counter()
    env = os.environ.copy()
    env["PYTHONPATH"] = _REPO + os.pathsep + env.get("PYTHONPATH", "")
    env["HF_HOME"] = _WEIGHTS
    env["HF_HUB_CACHE"] = _WEIGHTS

    try:
        with tempfile.TemporaryDirectory(prefix="aethvion_unirig_") as tmpdir:
            in_glb = os.path.join(tmpdir, "input.glb")
            skel_fbx = os.path.join(tmpdir, "skeleton.fbx")
            skin_fbx = os.path.join(tmpdir, "skin.fbx")
            out_glb = os.path.join(tmpdir, "rigged.glb")
            npz_dir = os.path.join(tmpdir, "npz")
            os.makedirs(npz_dir, exist_ok=True)
            with open(in_glb, "wb") as f:
                f.write(mesh_bytes)

            seed = int(req.seed if req.seed is not None else 12345)
            faces = max(1000, int(req.faces_target_count or 50000))
            stamp = datetime.datetime.now().strftime("%Y_%m_%d_%H_%M_%S")

            # Stage 1a: Extract mesh npz
            _run_step(
                [
                    sys.executable, "-m", "src.data.extract",
                    "--config=configs/data/quick_inference.yaml",
                    "--require_suffix=obj,fbx,FBX,dae,glb,gltf,vrm",
                    "--force_override=true",
                    "--num_runs=1", "--id=0", f"--time={stamp}",
                    f"--faces_target_count={faces}",
                    f"--input={in_glb}",
                    f"--output_dir={npz_dir}",
                ],
                env, "extract",
            )
            # Stage 1b: Skeleton generation
            _run_step(
                [
                    sys.executable, "run.py",
                    "--task=configs/task/quick_inference_skeleton_articulationxl_ar_256.yaml",
                    f"--seed={seed}",
                    f"--input={in_glb}",
                    f"--output={skel_fbx}",
                    f"--npz_dir={npz_dir}",
                ],
                env, "skeleton",
            )
            # Stage 2a: Re-extract from skeleton
            _run_step(
                [
                    sys.executable, "-m", "src.data.extract",
                    "--config=configs/data/quick_inference.yaml",
                    "--require_suffix=obj,fbx,FBX,dae,glb,gltf,vrm",
                    "--force_override=true",
                    "--num_runs=1", "--id=0", f"--time={stamp}_skin",
                    f"--faces_target_count={faces}",
                    f"--input={skel_fbx}",
                    f"--output_dir={npz_dir}",
                ],
                env, "extract-skin",
            )
            # Stage 2b: Skinning weights
            _run_step(
                [
                    sys.executable, "run.py",
                    "--task=configs/task/quick_inference_unirig_skin.yaml",
                    f"--seed={seed}",
                    f"--input={skel_fbx}",
                    f"--output={skin_fbx}",
                    f"--npz_dir={npz_dir}",
                    "--data_name=raw_data.npz",
                ],
                env, "skinning",
            )
            # Stage 3: Merge skin onto original textured GLB
            _run_step(
                [
                    sys.executable, "-m", "src.inference.merge",
                    "--require_suffix=obj,fbx,FBX,dae,glb,gltf,vrm",
                    "--num_runs=1", "--id=0",
                    f"--source={skin_fbx}",
                    f"--target={in_glb}",
                    f"--output={out_glb}",
                ],
                env, "merge",
            )

            if not os.path.isfile(out_glb):
                # Fallback copy skin_fbx if merge wrote alongside target
                cand = out_glb if os.path.isfile(out_glb) else skin_fbx
                if not os.path.isfile(cand):
                    raise RuntimeError("UniRig completed without creating rigged output.")
                shutil.copyfile(cand, out_glb)

            with open(out_glb, "rb") as f:
                out_bytes = f.read()

        duration_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        return {
            "success": True,
            "glb_base64": base64.b64encode(out_bytes).decode(),
            "duration_ms": duration_ms,
        }
    except Exception:
        tb = traceback.format_exc()
        print(f"[unirig] /rig failed:\n{tb}")
        return {"success": False, "error": tb}


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    print(f"[unirig] Starting on port {port}")
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="info")
