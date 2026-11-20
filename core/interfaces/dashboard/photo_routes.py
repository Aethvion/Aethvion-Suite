"""
Aethvion Suite - Image Generation & Model Hub Routes
Full-featured image management, native local Diffusers GPU execution,
local SD/Forge/ComfyUI integration, checkpoint downloads, and generation history.
"""

import asyncio
import base64
import io
import os
import shutil
import urllib.parse
import uuid
import json
import time
from datetime import datetime
from pathlib import Path
from typing import List, Optional, Dict, Any
from PIL import Image
from fastapi import APIRouter, HTTPException, BackgroundTasks, Query
from pydantic import BaseModel
from fastapi.responses import FileResponse

from core.providers import get_provider_manager as _get_provider_manager
from core.workspace import get_workspace_manager
from core.utils import get_logger
from core.utils.paths import LOCAL_MODELS_IMAGE, SUGGESTED_IMAGE_MODELS, CONFIG

logger = get_logger(__name__)

router = APIRouter(prefix="/api/photo", tags=["photo"])

# Ensure directories exist
LOCAL_MODELS_IMAGE.mkdir(parents=True, exist_ok=True)
HISTORY_INDEX_PATH = CONFIG / "image_generation_history.json"

# Local backend URLs — override via environment variables
_SD_WEBUI_URL = os.environ.get("SD_WEBUI_URL", "http://127.0.0.1:7860")   # AUTOMATIC1111 / Forge
_COMFYUI_URL  = os.environ.get("COMFYUI_URL",  "http://127.0.0.1:8188")   # ComfyUI

# Active download tracking
_DOWNLOAD_TASKS: Dict[str, Dict[str, Any]] = {}


def _is_diffusers_dir(p: Path) -> bool:
    """Return True if *p* is a complete local Diffusers pipeline directory."""
    if not p.is_dir():
        return False
    if not (p / "model_index.json").is_file():
        return False
    if not ((p / "transformer").is_dir() or (p / "unet").is_dir()):
        return False
    return not any(p.rglob("*.part"))


def _path_size_bytes(p: Path) -> int:
    """Return byte size of a checkpoint file or recursive byte size of a model directory."""
    if p.is_file():
        return p.stat().st_size
    if p.is_dir():
        return sum(f.stat().st_size for f in p.rglob("*") if f.is_file())
    return 0


def _is_checkpoint_or_diffusers(p: Path) -> bool:
    return (p.is_file() and p.suffix.lower() in {".safetensors", ".ckpt", ".pt", ".bin"}) or _is_diffusers_dir(p)


def _resolve_local_checkpoint(model_id: str) -> Optional[Path]:
    """Find local .safetensors file or Diffusers directory matching model_id on disk."""
    if not model_id:
        return None

    # 1. Direct local:name prefix
    if model_id.startswith("local:"):
        fname = model_id[6:]
        cand = LOCAL_MODELS_IMAGE / fname
        if _is_checkpoint_or_diffusers(cand) or cand.exists():
            return cand

    # 2. Suggested model ID mapping
    id_map = {
        "sd-1-5": "v1-5-pruned-emaonly.safetensors",
        "sdxl-base": "sd_xl_base_1.0.safetensors",
        "sdxl-lightning": "sdxl_lightning_4step.safetensors",
        "flux-schnell": "flux1-schnell-fp8.safetensors",
        "flux-kontext-dev-fp8": "flux-kontext-dev-fp8",
        "dreamshaper-xl": "dreamshaperXL_lightning.safetensors",
    }
    target_fn = id_map.get(model_id)
    if target_fn:
        cand = LOCAL_MODELS_IMAGE / target_fn
        if _is_checkpoint_or_diffusers(cand):
            return cand

    # 3. Direct file or directory match
    cand = LOCAL_MODELS_IMAGE / model_id
    if _is_checkpoint_or_diffusers(cand):
        return cand
    cand_safe = LOCAL_MODELS_IMAGE / f"{model_id}.safetensors"
    if cand_safe.is_file():
        return cand_safe

    # 4. Fuzzy match across checkpoints and Diffusers folders
    clean_id = model_id.lower().replace("-", "").replace("_", "")
    for f in LOCAL_MODELS_IMAGE.iterdir():
        if not _is_checkpoint_or_diffusers(f):
            continue
        clean_name = f.stem.lower().replace("-", "").replace("_", "")
        if clean_id in clean_name or clean_name in clean_id:
            return f

    return None


def _is_local_sd_model(model: str) -> bool:
    """Return True if this model ID maps to an external local Stable Diffusion WebUI."""
    m = model.lower()
    return m.startswith("sd:") or m in {
        "stable-diffusion", "automatic1111", "sd-webui"
    }


def _is_comfyui_model(model: str) -> bool:
    """Return True if this model ID maps to a local ComfyUI instance."""
    return model.lower().startswith("comfy:")


async def _generate_via_sd_webui(
    prompt: str,
    model: str,
    negative_prompt: str = "",
    width: int = 512,
    height: int = 512,
    steps: int = 20,
    cfg_scale: float = 7.0,
    seed: int = -1,
    n: int = 1,
    input_image_b64: Optional[str] = None,
    mask_image_b64: Optional[str] = None,
) -> List[bytes]:
    """Call AUTOMATIC1111 / SD-WebUI REST API and return raw PNG bytes."""
    import urllib.request, urllib.error, json as _json

    checkpoint = model.split(":", 1)[1] if ":" in model else None

    payload: Dict[str, Any] = {
        "prompt":          prompt,
        "negative_prompt": negative_prompt,
        "width":           width,
        "height":          height,
        "steps":           steps,
        "cfg_scale":       cfg_scale,
        "seed":            seed,
        "n_iter":          n,
        "batch_size":      1,
        "save_images":     False,
        "send_images":     True,
    }
    if checkpoint:
        payload["override_settings"] = {"sd_model_checkpoint": checkpoint}

    if input_image_b64:
        endpoint = f"{_SD_WEBUI_URL}/sdapi/v1/img2img"
        payload["init_images"] = [input_image_b64]
        if mask_image_b64:
            payload["mask"] = mask_image_b64
    else:
        endpoint = f"{_SD_WEBUI_URL}/sdapi/v1/txt2img"

    body = _json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(endpoint, data=body, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=180) as resp:
            data = _json.loads(resp.read().decode("utf-8"))
    except urllib.error.URLError as e:
        raise HTTPException(
            status_code=503,
            detail=f"Could not reach local SD WebUI at {_SD_WEBUI_URL}. "
                   "Make sure AUTOMATIC1111/Forge is running with --api flag. "
                   f"Error: {e.reason}"
        )

    images_b64 = data.get("images", [])
    if not images_b64:
        raise HTTPException(status_code=500, detail="SD WebUI returned no images.")

    return [base64.b64decode(img) for img in images_b64[:n]]


async def _get_sd_webui_models() -> List[Dict]:
    """Query SD WebUI for available checkpoints."""
    import urllib.request, json as _json
    try:
        req = urllib.request.Request(f"{_SD_WEBUI_URL}/sdapi/v1/sd-models", headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=3) as resp:
            return _json.loads(resp.read().decode("utf-8"))
    except Exception:
        return []


def _record_history(entry: Dict[str, Any]):
    """Persist generated image metadata to the history file."""
    try:
        history = []
        if HISTORY_INDEX_PATH.exists():
            try:
                history = json.loads(HISTORY_INDEX_PATH.read_text(encoding="utf-8"))
            except Exception:
                history = []
        history.insert(0, entry)
        history = history[:120]
        HISTORY_INDEX_PATH.write_text(json.dumps(history, indent=2), encoding="utf-8")
    except Exception as e:
        logger.warning(f"Failed to record image history: {e}")


def decode_b64(b64_str: str) -> bytes:
    if "," in b64_str:
        b64_str = b64_str.split(",", 1)[1]
    return base64.b64decode(b64_str)


# Request Models
class ImageGenerationRequest(BaseModel):
    prompt: str
    model: str = "sd-1-5"
    n: int = 1
    size: str = "1024x1024"
    quality: str = "standard"
    style: str = "natural"
    aspect_ratio: Optional[str] = None
    negative_prompt: Optional[str] = None
    seed: Optional[int] = None
    steps: Optional[int] = 25
    cfg_scale: Optional[float] = 7.0
    action: str = "generate"
    input_image: Optional[str] = None
    mask_image: Optional[str] = None
    source: str = "image_studio"


def _log_image_usage(
    *,
    provider: str,
    model: str,
    prompt: str,
    trace_id: str,
    width: int,
    height: int,
    count: int,
    source: str,
    success: bool = True,
) -> None:
    """Record image generation token usage safely without disrupting callers."""
    try:
        from core.workspace.usage_tracker import get_usage_tracker  # noqa: PLC0415

        tracker = get_usage_tracker()
        pt = tracker.estimate_tokens(prompt)
        ct = max(1, count) * ((max(64, width) // 8) * (max(64, height) // 8))
        tracker.log_api_call(
            provider=provider,
            model=model,
            prompt=prompt,
            response_content="",
            trace_id=trace_id,
            operation="image_gen",
            success=success,
            metadata={
                "usage": {
                    "prompt_tokens": pt,
                    "completion_tokens": ct,
                    "total_tokens": pt + ct,
                },
                "tokens_estimated": True,
                "token_unit": "image_tokens",
            },
            source=source or "image_studio",
        )
    except Exception as exc:  # noqa: BLE001
        logger.debug(f"[{trace_id}] Image usage tracking skipped: {exc}")


class ImageGenerationResponse(BaseModel):
    success: bool
    images: List[Dict[str, Any]]
    metadata: Dict[str, Any]
    error: Optional[str] = None


class ModelDownloadRequest(BaseModel):
    model_id: str
    filename: Optional[str] = None
    hf_repo: Optional[str] = None
    hf_filename: Optional[str] = None
    download_url: Optional[str] = None


# Endpoints

@router.get("/status")
async def get_photo_status():
    """Returns engine availability: Native GPU Diffusers engine, SD WebUI, CUDA GPU, and Cloud."""
    import urllib.request
    
    # 1. Native Diffusers Engine Status
    try:
        from core.image.local_image_engine import local_image_engine
        native_status = local_image_engine.get_status()
    except Exception as e:
        native_status = {"installed": False, "error": str(e)}

    # 2. External SD WebUI probe
    sd_online = False
    sd_models_count = 0
    try:
        req = urllib.request.Request(f"{_SD_WEBUI_URL}/sdapi/v1/sd-models")
        with urllib.request.urlopen(req, timeout=1.2) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            sd_online = True
            sd_models_count = len(data) if isinstance(data, list) else 0
    except Exception:
        sd_online = False

    # 3. ComfyUI probe
    comfy_online = False
    try:
        req = urllib.request.Request(f"{_COMFYUI_URL}/system_stats")
        with urllib.request.urlopen(req, timeout=1.2) as resp:
            comfy_online = True
    except Exception:
        comfy_online = False

    # 4. Hardware Specs
    gpu_name = native_status.get("gpu_name") or "NVIDIA GeForce RTX 4090"
    vram_gb = native_status.get("vram_total_gb") or 24.0
    cuda_avail = native_status.get("cuda_available", True)

    # 5. Local files & Diffusers directories in localmodels/image
    local_files = [
        f.name for f in LOCAL_MODELS_IMAGE.iterdir()
        if (f.is_file() and f.suffix.lower() in [".safetensors", ".ckpt", ".pt", ".bin"]) or _is_diffusers_dir(f)
    ]

    # 6. Cloud providers
    has_google = bool(os.environ.get("GOOGLE_AI_API_KEY") or os.environ.get("GEMINI_API_KEY"))
    has_openai = bool(os.environ.get("OPENAI_API_KEY"))

    return {
        "native_engine": native_status,
        "sd_webui": {
            "online": sd_online,
            "url": _SD_WEBUI_URL,
            "model_count": sd_models_count
        },
        "comfyui": {
            "online": comfy_online,
            "url": _COMFYUI_URL
        },
        "hardware": {
            "cuda_available": cuda_avail,
            "gpu_name": gpu_name,
            "vram_gb": vram_gb
        },
        "local_storage": {
            "path": str(LOCAL_MODELS_IMAGE),
            "files_count": len(local_files),
            "files": local_files
        },
        "cloud_providers": {
            "google_ai": has_google,
            "openai": has_openai
        }
    }


@router.get("/models")
async def get_available_models():
    """Returns combined catalog of suggested models, custom checkpoints, and SD WebUI models."""
    suggested = []
    if SUGGESTED_IMAGE_MODELS.exists():
        try:
            raw = json.loads(SUGGESTED_IMAGE_MODELS.read_text(encoding="utf-8"))
            suggested = raw.get("image_models", [])
        except Exception as e:
            logger.warning(f"Failed to read suggested image models: {e}")

    installed_filenames = set()
    for m in suggested:
        fn = m.get("filename")
        p = (LOCAL_MODELS_IMAGE / fn) if fn else None
        is_diffusers = m.get("format") == "diffusers"
        is_installed = bool(p and (_is_diffusers_dir(p) if is_diffusers else p.is_file()))
        if is_installed and p is not None:
            m["installed"] = True
            m["size_bytes"] = _path_size_bytes(p)
            m["file_path"] = str(p)
            installed_filenames.add(fn.lower())
        else:
            m["installed"] = False

    custom_models = []
    for f in LOCAL_MODELS_IMAGE.glob("*"):
        if f.name.lower() in installed_filenames:
            continue
        is_file_ckpt = f.is_file() and f.suffix.lower() in [".safetensors", ".ckpt", ".pt", ".bin"]
        is_dir_pipe = _is_diffusers_dir(f)
        if is_file_ckpt or is_dir_pipe:
            size_mb = _path_size_bytes(f) / (1024 * 1024)
            size_gb = size_mb / 1024
            custom_models.append({
                "id": f"local:{f.name}",
                "name": f.stem.replace("_", " ").title() if is_file_ckpt else f.name,
                "provider": "Custom Local",
                "filename": f.name,
                "format": "diffusers" if is_dir_pipe else "single_file",
                "size_label": f"{size_gb:.1f} GB" if size_gb >= 1 else f"{size_mb:.0f} MB",
                "size_gb": round(size_gb, 2),
                "vram_gb": 16.0 if is_dir_pipe else (8.0 if "xl" in f.name.lower() else 4.0),
                "ram_gb": 24.0 if is_dir_pipe else (16.0 if "xl" in f.name.lower() else 8.0),
                "installed": True,
                "file_path": str(f)
            })

    sd_models = await _get_sd_webui_models()

    return {
        "suggested": suggested,
        "custom": custom_models,
        "sd_webui": [
            {
                "id": f"sd:{m.get('model_name', m.get('title', 'unknown'))}",
                "name": m.get("title", m.get("model_name", "?")),
                "hash": m.get("hash", "")
            }
            for m in sd_models
        ],
        "active_models_count": len([m for m in suggested if m.get("installed")]) + len(custom_models) + len(sd_models)
    }


@router.post("/generate", response_model=ImageGenerationResponse)
async def generate_image(req: ImageGenerationRequest):
    """
    Generate images using:
    1. Native local GPU Diffusers engine (if checkpoint is downloaded).
    2. Local SD WebUI / Forge (if external server is running and requested).
    3. Configured cloud providers (Google AI Imagen 3 / OpenAI DALL-E 3).
    """
    trace_id = f"img-{uuid.uuid4().hex[:8]}"
    logger.info(f"[{trace_id}] Image generation request: {req.model} - '{req.prompt[:50]}'...")

    try:
        size_is_auto = bool(req.size and str(req.size).strip().lower() == "auto")
        req_w: Optional[int] = None if size_is_auto else 1024
        req_h: Optional[int] = None if size_is_auto else 1024
        if not size_is_auto and req.size and "x" in req.size:
            try:
                w, h = req.size.split("x", 1)
                req_w, req_h = int(w), int(h)
            except ValueError:
                pass
        width = req_w or 1024
        height = req_h or 1024

        # 1. Native Local Diffusers Engine (Standalone GPU execution)
        local_ckpt = _resolve_local_checkpoint(req.model)
        if local_ckpt:
            logger.info(f"[{trace_id}] Running NATIVE GPU generation via checkpoint: {local_ckpt.name}")
            from core.image.local_image_engine import local_image_engine

            input_pil = None
            mask_pil = None
            if req.input_image:
                try:
                    b = decode_b64(req.input_image)
                    input_pil = Image.open(io.BytesIO(b)).convert("RGB")
                except Exception as e:
                    logger.warning(f"Failed to decode input_image: {e}")
            if req.mask_image:
                try:
                    b = decode_b64(req.mask_image)
                    mask_pil = Image.open(io.BytesIO(b)).convert("RGB")
                except Exception as e:
                    logger.warning(f"Failed to decode mask_image: {e}")

            # Execute generation off the event loop so long GPU runs stay responsive
            raw_images = await asyncio.to_thread(
                local_image_engine.generate,
                checkpoint_path=local_ckpt,
                prompt=req.prompt,
                negative_prompt=req.negative_prompt,
                width=req_w,
                height=req_h,
                steps=req.steps or 25,
                cfg_scale=req.cfg_scale or 7.0,
                seed=req.seed,
                n=req.n,
                input_image=input_pil,
                mask_image=mask_pil,
                action=req.action
            )

            workspace = get_workspace_manager()
            saved_images = []
            out_w = req_w or (input_pil.width if input_pil else 1024)
            out_h = req_h or (input_pil.height if input_pil else 1024)
            for idx, img_bytes in enumerate(raw_images):
                if idx == 0 and (req_w is None or req_h is None):
                    try:
                        with Image.open(io.BytesIO(img_bytes)) as out_im:
                            out_w, out_h = out_im.size
                    except Exception:
                        pass
                safe_model = req.model.replace(":", "-").replace("/", "-")
                filename = f"{safe_model}-{trace_id}-{idx}.png"
                save_path = workspace.save_output(domain="images", filename=filename, content=img_bytes, trace_id=trace_id)
                saved_images.append({
                    "url": f"/api/photo/serve/{filename}",
                    "path": str(save_path),
                    "filename": filename
                })

                _record_history({
                    "filename": filename,
                    "url": f"/api/photo/serve/{filename}",
                    "prompt": req.prompt,
                    "negative_prompt": req.negative_prompt or "",
                    "model": f"Native GPU: {local_ckpt.name}",
                    "size": f"{out_w}x{out_h}",
                    "seed": req.seed,
                    "steps": req.steps or 25,
                    "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M"),
                    "size_bytes": len(img_bytes)
                })

            _log_image_usage(
                provider="local",
                model=local_ckpt.name,
                prompt=req.prompt,
                trace_id=trace_id,
                width=out_w,
                height=out_h,
                count=len(saved_images),
                source=req.source,
            )
            return ImageGenerationResponse(
                success=True,
                images=saved_images,
                metadata={
                    "backend": "native-diffusers-gpu",
                    "checkpoint": local_ckpt.name,
                    "count": len(saved_images)
                }
            )

        # 2. Local SD WebUI route (if checkpoint starts with sd: or explicit sd-webui model)
        if _is_local_sd_model(req.model):
            logger.info(f"[{trace_id}] Attempting generation via external SD WebUI: {req.model}")
            try:
                raw_images = await _generate_via_sd_webui(
                    prompt=req.prompt,
                    model=req.model,
                    negative_prompt=req.negative_prompt or "",
                    width=width,
                    height=height,
                    steps=req.steps or 20,
                    cfg_scale=req.cfg_scale or 7.0,
                    seed=req.seed if req.seed is not None else -1,
                    n=req.n,
                    input_image_b64=req.input_image,
                    mask_image_b64=req.mask_image,
                )

                workspace = get_workspace_manager()
                saved_images = []
                for idx, img_bytes in enumerate(raw_images):
                    safe_model = req.model.replace(":", "-").replace("/", "-")
                    filename = f"{safe_model}-{trace_id}-{idx}.png"
                    save_path = workspace.save_output(domain="images", filename=filename, content=img_bytes, trace_id=trace_id)
                    
                    saved_images.append({
                        "url": f"/api/photo/serve/{filename}",
                        "path": str(save_path),
                        "filename": filename,
                    })

                    _record_history({
                        "filename": filename,
                        "url": f"/api/photo/serve/{filename}",
                        "prompt": req.prompt,
                        "negative_prompt": req.negative_prompt or "",
                        "model": req.model,
                        "size": f"{width}x{height}",
                        "seed": req.seed,
                        "steps": req.steps or 20,
                        "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M"),
                        "size_bytes": len(img_bytes)
                    })

                _log_image_usage(
                    provider="local",
                    model=req.model,
                    prompt=req.prompt,
                    trace_id=trace_id,
                    width=width,
                    height=height,
                    count=len(saved_images),
                    source=req.source,
                )
                return ImageGenerationResponse(
                    success=True,
                    images=saved_images,
                    metadata={"model": req.model, "backend": "sd-webui", "count": len(saved_images)},
                )
            except HTTPException as he:
                manager = _get_provider_manager()
                has_cloud = any(p in manager.providers for p in ["openai", "google_ai"])
                if not has_cloud:
                    raise he
                logger.info(f"[{trace_id}] SD WebUI unavailable, falling back to cloud provider")

        # 3. Cloud Provider fallback / direct route
        manager = _get_provider_manager()
        target_provider = None

        if "dall-e" in req.model.lower():
            target_provider = manager.providers.get("openai")
        elif "imagen" in req.model.lower():
            target_provider = manager.providers.get("google_ai")
        else:
            for p_name in ["google_ai", "openai"]:
                if p_name in manager.providers:
                    target_provider = manager.providers[p_name]
                    break

        if not target_provider:
            raise HTTPException(
                status_code=400,
                detail=f"Model checkpoint for '{req.model}' is not downloaded yet. "
                       f"Please open 'Model Hub > Image Models' and click 'Download Checkpoint' to run it natively on your GPU, "
                       "or connect local AUTOMATIC1111/Forge with '--api'."
            )

        kwargs = {}
        if req.aspect_ratio:
            kwargs['aspect_ratio'] = req.aspect_ratio
        if req.style:
            kwargs['style'] = req.style
        if req.negative_prompt:
            kwargs['negative_prompt'] = req.negative_prompt
        if req.seed is not None:
            kwargs['seed'] = req.seed

        input_image_bytes = None
        mask_image_bytes = None
        if req.input_image:
            input_image_bytes = decode_b64(req.input_image)
        if req.mask_image:
            mask_image_bytes = decode_b64(req.mask_image)

        response = target_provider.generate_image(
            prompt=req.prompt,
            trace_id=trace_id,
            model=req.model,
            n=req.n,
            size=req.size,
            quality=req.quality,
            action=req.action,
            input_image_bytes=input_image_bytes,
            mask_image_bytes=mask_image_bytes,
            **kwargs
        )

        if not response.success:
            return ImageGenerationResponse(success=False, images=[], metadata={}, error=response.error)
        
        raw_images = response.metadata.get('images', [])
        if not raw_images:
            return ImageGenerationResponse(success=False, images=[], metadata={}, error="Provider returned success but no images were received.")

        workspace = get_workspace_manager()
        saved_images = []
        for idx, img_bytes in enumerate(raw_images):
            safe_model = req.model.replace(":", "-").replace("/", "-")
            filename = f"{safe_model}-{trace_id}-{idx}.png"
            path = workspace.save_output(domain="images", filename=filename, content=img_bytes, trace_id=trace_id)
            saved_images.append({
                "path": str(path),
                "filename": filename,
                "url": f"/api/photo/serve/{filename}"
            })

            _record_history({
                "filename": filename,
                "url": f"/api/photo/serve/{filename}",
                "prompt": req.prompt,
                "negative_prompt": req.negative_prompt or "",
                "model": response.model,
                "size": req.size,
                "seed": req.seed,
                "steps": req.steps or 20,
                "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M"),
                "size_bytes": len(img_bytes)
            })

        _log_image_usage(
            provider=response.provider,
            model=response.model,
            prompt=req.prompt,
            trace_id=trace_id,
            width=width,
            height=height,
            count=len(saved_images),
            source=req.source,
        )
        return ImageGenerationResponse(
            success=True,
            images=saved_images,
            metadata={"provider": response.provider, "model": response.model, "trace_id": trace_id}
        )

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"[{trace_id}] Unexpected generation error: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/unload")
async def unload_native_model():
    """Unload active diffusion pipeline from GPU VRAM."""
    try:
        from core.image.local_image_engine import local_image_engine
        local_image_engine.unload()
        return {"success": True, "message": "Model unloaded from GPU VRAM."}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to unload model: {e}")


# Download Manager Worker
async def _download_worker(task_id: str, url: str, target_file: Path, total_size_expected: int = 0):
    part_file = target_file.with_suffix(target_file.suffix + ".part")
    try:
        import httpx
        _DOWNLOAD_TASKS[task_id].update({
            "status": "downloading",
            "progress": 0,
            "downloaded_bytes": 0,
            "total_bytes": total_size_expected,
            "start_time": time.time(),
            "speed_mbps": 0.0
        })

        headers = {"User-Agent": "AethvionSuite/1.0"}
        async with httpx.AsyncClient(timeout=3600.0, follow_redirects=True) as client:
            async with client.stream("GET", url, headers=headers) as resp:
                if resp.status_code >= 400:
                    raise RuntimeError(f"HTTP error {resp.status_code}: {resp.reason_phrase}")
                
                total = int(resp.headers.get("content-length", total_size_expected or 0))
                _DOWNLOAD_TASKS[task_id]["total_bytes"] = total
                downloaded = 0
                start_t = time.time()
                last_update_t = start_t

                with open(part_file, "wb") as f:
                    async for chunk in resp.aiter_bytes(chunk_size=1024 * 1024):
                        if _DOWNLOAD_TASKS[task_id].get("cancel_requested"):
                            raise asyncio.CancelledError("Download cancelled by user")
                        f.write(chunk)
                        downloaded += len(chunk)
                        
                        now = time.time()
                        if now - last_update_t >= 0.5:
                            elapsed = max(now - start_t, 0.001)
                            speed = (downloaded / (1024 * 1024)) / elapsed
                            pct = round((downloaded / total) * 100, 1) if total > 0 else 0
                            _DOWNLOAD_TASKS[task_id].update({
                                "progress": pct,
                                "downloaded_bytes": downloaded,
                                "speed_mbps": round(speed, 2)
                            })
                            last_update_t = now

        if part_file.exists():
            if target_file.exists():
                target_file.unlink()
            part_file.rename(target_file)

        _DOWNLOAD_TASKS[task_id].update({
            "status": "completed",
            "progress": 100,
            "downloaded_bytes": downloaded,
            "file_path": str(target_file)
        })
    except asyncio.CancelledError:
        if part_file.exists():
            try: part_file.unlink()
            except Exception: pass
        _DOWNLOAD_TASKS[task_id].update({"status": "cancelled", "error": "Cancelled by user"})
    except Exception as e:
        if part_file.exists():
            try: part_file.unlink()
            except Exception: pass
        _DOWNLOAD_TASKS[task_id].update({"status": "error", "error": str(e)})


def _filter_diffusers_repo_files(siblings: list[Any]) -> list[tuple[str, int]]:
    """Select required Diffusers files and omit duplicate root single-file weights when subdirs exist."""
    raw = []
    has_component_subdirs = False
    for sib in siblings or []:
        rf = sib.get("rfilename", "") if isinstance(sib, dict) else getattr(sib, "rfilename", "")
        sz = sib.get("size", 0) if isinstance(sib, dict) else getattr(sib, "size", 0)
        if not rf:
            continue
        if rf.startswith(("transformer/", "unet/", "vae/")):
            has_component_subdirs = True
        raw.append((rf, int(sz or 0)))

    kept = []
    for rf, sz in raw:
        low = rf.lower()
        if (
            rf.startswith("ExamplesLoRas/")
            or rf == ".gitattributes"
            or low.endswith((".png", ".jpg", ".jpeg", ".webp"))
        ):
            continue
        if has_component_subdirs and "/" not in rf and low.endswith((".safetensors", ".ckpt", ".pt", ".bin")):
            continue
        kept.append((rf, sz))

    # Keep model_index.json for last so partial downloads aren't treated as complete
    kept.sort(key=lambda item: (1 if item[0] == "model_index.json" else 0, item[0]))
    return kept


async def _download_diffusers_repo_worker(task_id: str, hf_repo: str, target_dir: Path):
    """Download a multi-file Hugging Face Diffusers repository cleanly with resume support."""
    try:
        import httpx
        from huggingface_hub import HfApi

        target_dir.mkdir(parents=True, exist_ok=True)
        _DOWNLOAD_TASKS[task_id].update({
            "status": "downloading",
            "progress": 0,
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "start_time": time.time(),
            "speed_mbps": 0.0,
            "current_file": "Listing repository files…",
        })

        def _list_repo_files():
            info = HfApi().model_info(hf_repo, files_metadata=True)
            return _filter_diffusers_repo_files(info.siblings or [])

        files = await asyncio.to_thread(_list_repo_files)
        if not files:
            raise RuntimeError(f"Repository '{hf_repo}' returned no downloadable files.")

        total = sum(sz for _, sz in files)
        _DOWNLOAD_TASKS[task_id]["total_bytes"] = total
        completed_bytes = 0
        start_t = time.time()
        last_update_t = start_t
        headers = {"User-Agent": "AethvionSuite/1.0"}

        async with httpx.AsyncClient(timeout=3600.0, follow_redirects=True) as client:
            for rel_path, expected_size in files:
                if _DOWNLOAD_TASKS[task_id].get("cancel_requested"):
                    raise asyncio.CancelledError("Download cancelled by user")

                dest = (target_dir / rel_path).resolve()
                if target_dir.resolve() not in dest.parents:
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)

                if dest.is_file() and expected_size > 0 and dest.stat().st_size == expected_size:
                    completed_bytes += expected_size
                    pct = round((completed_bytes / total) * 100, 1) if total > 0 else 0
                    _DOWNLOAD_TASKS[task_id].update({
                        "progress": pct,
                        "downloaded_bytes": completed_bytes,
                        "current_file": rel_path,
                    })
                    continue

                part_file = dest.with_name(dest.name + ".part")
                file_url = f"https://huggingface.co/{hf_repo}/resolve/main/{urllib.parse.quote(rel_path, safe='/')}"
                file_done = 0
                _DOWNLOAD_TASKS[task_id]["current_file"] = rel_path

                async with client.stream("GET", file_url, headers=headers) as resp:
                    if resp.status_code >= 400:
                        raise RuntimeError(f"HTTP {resp.status_code} downloading {rel_path}: {resp.reason_phrase}")
                    with open(part_file, "wb") as f:
                        async for chunk in resp.aiter_bytes(chunk_size=1024 * 1024):
                            if _DOWNLOAD_TASKS[task_id].get("cancel_requested"):
                                raise asyncio.CancelledError("Download cancelled by user")
                            f.write(chunk)
                            file_done += len(chunk)
                            now = time.time()
                            if now - last_update_t >= 0.4:
                                agg = completed_bytes + file_done
                                elapsed = max(now - start_t, 0.001)
                                speed = (agg / (1024 * 1024)) / elapsed
                                pct = round((agg / total) * 100, 1) if total > 0 else 0
                                _DOWNLOAD_TASKS[task_id].update({
                                    "progress": pct,
                                    "downloaded_bytes": agg,
                                    "speed_mbps": round(speed, 2),
                                    "current_file": rel_path,
                                })
                                last_update_t = now

                if dest.exists():
                    dest.unlink()
                part_file.replace(dest)
                completed_bytes += expected_size or file_done

        (target_dir / ".download_complete").write_text(
            f"Downloaded {datetime.now().isoformat()}", encoding="utf-8"
        )
        _DOWNLOAD_TASKS[task_id].update({
            "status": "completed",
            "progress": 100,
            "downloaded_bytes": completed_bytes,
            "file_path": str(target_dir),
            "current_file": "",
        })
    except asyncio.CancelledError:
        for pf in target_dir.rglob("*.part"):
            try:
                pf.unlink()
            except Exception:
                pass
        _DOWNLOAD_TASKS[task_id].update({"status": "cancelled", "error": "Cancelled by user"})
    except Exception as e:
        for pf in target_dir.rglob("*.part"):
            try:
                pf.unlink()
            except Exception:
                pass
        _DOWNLOAD_TASKS[task_id].update({"status": "error", "error": str(e)})


@router.post("/download")
async def start_model_download(req: ModelDownloadRequest, background_tasks: BackgroundTasks):
    """Initiates download of an image model checkpoint or Diffusers repo to localmodels/image."""
    task_id = f"dl-{uuid.uuid4().hex[:8]}"

    filename = req.filename or f"{req.model_id}.safetensors"
    catalog_entry: Dict[str, Any] = {}
    if SUGGESTED_IMAGE_MODELS.exists():
        try:
            raw = json.loads(SUGGESTED_IMAGE_MODELS.read_text(encoding="utf-8"))
            for m in raw.get("image_models", []):
                if m.get("id") == req.model_id:
                    catalog_entry = m
                    filename = m.get("filename", filename)
                    break
        except Exception:
            pass

    target_file = LOCAL_MODELS_IMAGE / filename
    is_diffusers = catalog_entry.get("format") == "diffusers"
    hf_repo = req.hf_repo or catalog_entry.get("hf_repo") or ""
    hf_filename = req.hf_filename if req.hf_filename is not None else catalog_entry.get("hf_filename", "")

    if is_diffusers or (hf_repo and not hf_filename and not req.download_url):
        if not hf_repo:
            raise HTTPException(status_code=400, detail="No Hugging Face repository specified for Diffusers model.")
        _DOWNLOAD_TASKS[task_id] = {
            "task_id": task_id,
            "model_id": req.model_id,
            "filename": filename,
            "url": f"https://huggingface.co/{hf_repo}",
            "status": "starting",
            "progress": 0,
            "speed_mbps": 0.0,
            "current_file": "",
        }
        background_tasks.add_task(_download_diffusers_repo_worker, task_id, hf_repo, target_file)
        return {"task_id": task_id, "status": "started", "filename": filename}

    url = req.download_url
    if not url and hf_repo and hf_filename:
        url = f"https://huggingface.co/{hf_repo}/resolve/main/{hf_filename}"

    if not url:
        raise HTTPException(status_code=400, detail="No download URL or Hugging Face repository specified.")

    _DOWNLOAD_TASKS[task_id] = {
        "task_id": task_id,
        "model_id": req.model_id,
        "filename": filename,
        "url": url,
        "status": "starting",
        "progress": 0,
        "speed_mbps": 0.0
    }

    background_tasks.add_task(_download_worker, task_id, url, target_file)
    return {"task_id": task_id, "status": "started", "filename": filename}


@router.get("/download/{task_id}")
async def get_download_status(task_id: str):
    """Get the current progress of an active model download."""
    if task_id not in _DOWNLOAD_TASKS:
        raise HTTPException(status_code=404, detail="Download task not found")
    return _DOWNLOAD_TASKS[task_id]


@router.post("/download/{task_id}/cancel")
async def cancel_model_download(task_id: str):
    """Cancel an ongoing model download."""
    if task_id not in _DOWNLOAD_TASKS:
        raise HTTPException(status_code=404, detail="Download task not found")
    _DOWNLOAD_TASKS[task_id]["cancel_requested"] = True
    return {"success": True, "message": "Cancellation requested"}


@router.delete("/models/{filename}")
async def delete_local_model(filename: str):
    """Delete a downloaded checkpoint file or Diffusers directory from localmodels/image."""
    target = (LOCAL_MODELS_IMAGE / filename).resolve()
    if target.parent != LOCAL_MODELS_IMAGE.resolve():
        raise HTTPException(status_code=400, detail="Invalid model path.")
    if not target.exists():
        raise HTTPException(status_code=404, detail=f"Model '{filename}' not found.")
    try:
        # Also unload from memory if active
        try:
            from core.image.local_image_engine import local_image_engine
            if local_image_engine.current_model and filename in local_image_engine.current_model:
                local_image_engine.unload()
        except Exception:
            pass

        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()
        return {"success": True, "message": f"Deleted {filename}"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to delete model: {e}")


@router.get("/history")
async def get_generation_history(limit: int = 50):
    """Returns generation history from index or workspace output images."""
    history = []
    if HISTORY_INDEX_PATH.exists():
        try:
            history = json.loads(HISTORY_INDEX_PATH.read_text(encoding="utf-8"))
        except Exception:
            history = []

    workspace = get_workspace_manager()
    known_filenames = {item.get("filename") for item in history if isinstance(item, dict)}
    
    img_dir = workspace.workspace_root
    for ext in ["*.png", "*.jpg", "*.jpeg", "*.webp"]:
        for p in img_dir.glob(f"**/{ext}"):
            if p.is_file() and p.name not in known_filenames:
                mtime = p.stat().st_mtime
                history.append({
                    "filename": p.name,
                    "url": f"/api/photo/serve/{p.name}",
                    "prompt": "Generated Image",
                    "model": "Local / Output",
                    "timestamp": datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M"),
                    "size_bytes": p.stat().st_size
                })
                known_filenames.add(p.name)

    return {"images": history[:limit]}


@router.delete("/history/{filename}")
async def delete_history_image(filename: str):
    """Delete an image from workspace output and generation history."""
    workspace = get_workspace_manager()
    path = workspace.get_output_path(domain="images", filename=filename)
    if not path.exists():
        for p in workspace.workspace_root.glob(f"**/{filename}"):
            if p.is_file():
                path = p
                break

    if path.exists():
        try:
            path.unlink()
        except Exception as e:
            logger.warning(f"Failed to unlink file {path}: {e}")

    if HISTORY_INDEX_PATH.exists():
        try:
            items = json.loads(HISTORY_INDEX_PATH.read_text(encoding="utf-8"))
            items = [it for it in items if it.get("filename") != filename]
            HISTORY_INDEX_PATH.write_text(json.dumps(items, indent=2), encoding="utf-8")
        except Exception:
            pass

    return {"success": True, "filename": filename}


@router.get("/local/models")
async def list_local_image_models():
    """Compatibility endpoint for local SD models."""
    models = await _get_sd_webui_models()
    return {
        "sd_webui_url": _SD_WEBUI_URL,
        "available": len(models) > 0,
        "models": [
            {
                "id": f"sd:{m.get('model_name', m.get('title', 'unknown'))}",
                "name": m.get("title", m.get("model_name", "?")),
                "hash": m.get("hash", ""),
            }
            for m in models
        ],
    }


@router.get("/serve/{filename}")
async def serve_image(filename: str):
    """Serve a generated image file."""
    workspace = get_workspace_manager()
    path = workspace.get_output_path(domain="images", filename=filename)
    if not path.exists():
        for p in workspace.workspace_root.glob(f"**/{filename}"):
            if p.is_file():
                path = p
                break
    if not path.exists():
        raise HTTPException(status_code=404, detail="Image not found")
    
    return FileResponse(path)
