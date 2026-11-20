"""
Aethvion Suite - Native Local Diffusion Engine
Direct GPU-accelerated local execution of .safetensors checkpoints
using PyTorch and HuggingFace Diffusers on NVIDIA CUDA hardware.
"""

import gc
import importlib.util
import io
import os
import sys
import time
from pathlib import Path
from typing import List, Optional, Dict, Any, Tuple
from PIL import Image

from core.utils import get_logger

logger = get_logger(__name__)

# Check CUDA device
_DEVICE = "cuda"


def _runtime_package_status() -> Dict[str, bool]:
    """Return install flags for local diffusion runtime packages without importing them."""
    return {
        pkg: importlib.util.find_spec(pkg) is not None
        for pkg in ("diffusers", "accelerate", "sentencepiece")
    }


class LocalDiffusersEngine:
    """
    Singleton engine managing local diffusion pipelines in VRAM.
    Loads single-file .safetensors checkpoints on demand and caches the active model.
    """

    def __init__(self):
        self._current_model_path: Optional[str] = None
        self._current_model_type: Optional[str] = None
        self._pipeline = None
        self._last_used: float = 0.0

    @property
    def is_loaded(self) -> bool:
        return self._pipeline is not None

    @property
    def current_model(self) -> Optional[str]:
        return self._current_model_path

    def get_status(self) -> Dict[str, Any]:
        """Return real-time GPU, runtime package, and VRAM utilization status."""
        pkg_status = _runtime_package_status()
        missing = [pkg for pkg, ok in pkg_status.items() if not ok]
        deps_ok = pkg_status["diffusers"] and pkg_status["accelerate"]
        try:
            import torch
            cuda_avail = torch.cuda.is_available()
            vram_alloc = 0.0
            vram_total = 0.0
            gpu_name = "None"

            if cuda_avail:
                gpu_name = torch.cuda.get_device_name(0)
                vram_alloc = round(torch.cuda.memory_allocated(0) / (1024 ** 3), 2)
                vram_total = round(torch.cuda.get_device_properties(0).total_memory / (1024 ** 3), 1)

            return {
                "installed": bool(deps_ok),
                "diffusers_installed": pkg_status["diffusers"],
                "accelerate_installed": pkg_status["accelerate"],
                "sentencepiece_installed": pkg_status["sentencepiece"],
                "missing_packages": missing,
                "torch_version": torch.__version__,
                "cuda_available": cuda_avail,
                "gpu_name": gpu_name,
                "vram_allocated_gb": vram_alloc,
                "vram_total_gb": vram_total,
                "loaded_model": Path(self._current_model_path).name if self._current_model_path else None,
                "is_active": self.is_loaded
            }
        except Exception as e:
            return {
                "installed": False,
                "diffusers_installed": pkg_status["diffusers"],
                "accelerate_installed": pkg_status["accelerate"],
                "sentencepiece_installed": pkg_status["sentencepiece"],
                "missing_packages": missing,
                "torch_version": None,
                "error": str(e)
            }

    def unload(self):
        """Unload the active model from GPU VRAM and release memory."""
        if self._pipeline is not None:
            logger.info("[ImageEngine] Unloading active model from VRAM...")
            del self._pipeline
            self._pipeline = None
            self._current_model_path = None
            self._current_model_type = None

        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
                torch.cuda.ipc_collect()
            gc.collect()
            logger.info("[ImageEngine] VRAM successfully freed.")
        except Exception as e:
            logger.warning(f"[ImageEngine] Error clearing cache: {e}")

    def _detect_model_type(self, path: Path) -> str:
        """Infer model architecture (flux_kontext vs flux vs sdxl vs sd15) from file/folder metadata and name."""
        name = path.name.lower()
        if path.is_dir() and (path / "model_index.json").is_file():
            try:
                import json  # noqa: PLC0415
                idx = json.loads((path / "model_index.json").read_text(encoding="utf-8"))
                cls_name = str(idx.get("_class_name", "")).lower()
                if "kontext" in cls_name or "kontext" in name:
                    return "flux_kontext"
                if "flux" in cls_name or "flux" in name:
                    return "flux"
            except Exception:
                pass
        if "kontext" in name:
            return "flux_kontext"
        if "flux" in name:
            return "flux"
        if "xl" in name or "sdxl" in name:
            return "sdxl"
        return "sd15"

    def load_model(self, checkpoint_path: Path, force_reload: bool = False):
        """
        Load a .safetensors checkpoint or Diffusers directory into GPU memory.
        Reuses currently cached model if already loaded.
        """
        checkpoint_path = Path(checkpoint_path).resolve()
        if not checkpoint_path.exists():
            raise FileNotFoundError(f"Checkpoint file or directory not found: {checkpoint_path}")

        path_str = str(checkpoint_path)
        if not force_reload and self.is_loaded and self._current_model_path == path_str:
            logger.info(f"[ImageEngine] Checkpoint {checkpoint_path.name} already loaded in VRAM.")
            return

        model_type = self._detect_model_type(checkpoint_path)
        pkg_status = _runtime_package_status()
        needed = ["diffusers", "accelerate"]
        if model_type in ("flux_kontext", "flux"):
            needed.append("sentencepiece")
        missing = [pkg for pkg in needed if not pkg_status.get(pkg, False)]
        if missing:
            raise RuntimeError(
                f"Missing required local image package(s) in {sys.executable}: {', '.join(missing)}. "
                f"Install with: {sys.executable} -m pip install {' '.join(missing)}"
            )

        try:
            import torch
        except ImportError as exc:
            raise RuntimeError(
                f"PyTorch is not installed in {sys.executable}. "
                f"Install CUDA PyTorch with: {sys.executable} -m pip install torch --index-url https://download.pytorch.org/whl/cu126"
            ) from exc

        if not torch.cuda.is_available():
            raise RuntimeError(
                f"CUDA GPU is not available in PyTorch {torch.__version__} ({sys.executable}). "
                "Local GPU diffusion requires a CUDA build of PyTorch. Reinstall with: "
                f"{sys.executable} -m pip install --force-reinstall --no-deps torch --index-url https://download.pytorch.org/whl/cu126"
            )

        # Unload previous model
        self.unload()

        from diffusers import (
            StableDiffusionPipeline,
            StableDiffusionXLPipeline,
            DPMSolverMultistepScheduler,
            EulerDiscreteScheduler
        )
        if model_type in ("flux_kontext", "flux"):
            try:
                from core.interfaces.dashboard import three_d_routes  # noqa: PLC0415
                three_d_routes._evict_other_heavy_workers(None)
            except Exception as exc:  # noqa: BLE001
                logger.debug(f"[ImageEngine] Heavy 3D eviction skipped: {exc}")

        logger.info(f"[ImageEngine] Loading {checkpoint_path.name} (type: {model_type}) into GPU VRAM...")
        start_t = time.time()

        try:
            if model_type == "flux_kontext":
                try:
                    from diffusers import FluxKontextPipeline, FluxTransformer2DModel  # noqa: PLC0415
                except ImportError as exc:
                    raise RuntimeError(
                        "FluxKontextPipeline is unavailable — upgrade diffusers>=0.34.0 and accelerate."
                    ) from exc

                # Quantize the 12B transformer to FP8 on CPU before loading T5/CLIP/VAE to keep peak RAM low
                transformer = None
                if (checkpoint_path / "transformer").is_dir():
                    transformer = FluxTransformer2DModel.from_pretrained(
                        path_str,
                        subfolder="transformer",
                        torch_dtype=torch.bfloat16,
                    )
                    try:
                        if hasattr(transformer, "enable_layerwise_casting"):
                            transformer.enable_layerwise_casting(
                                storage_dtype=torch.float8_e4m3fn,
                                compute_dtype=torch.bfloat16,
                            )
                    except Exception as cast_exc:  # noqa: BLE001
                        logger.debug(f"[ImageEngine] Layerwise FP8 casting skipped: {cast_exc}")
                    gc.collect()
                    pipe = FluxKontextPipeline.from_pretrained(
                        path_str,
                        transformer=transformer,
                        torch_dtype=torch.bfloat16,
                    )
                else:
                    pipe = FluxKontextPipeline.from_pretrained(
                        path_str,
                        torch_dtype=torch.bfloat16,
                    )
                    try:
                        if hasattr(pipe, "transformer") and hasattr(pipe.transformer, "enable_layerwise_casting"):
                            pipe.transformer.enable_layerwise_casting(
                                storage_dtype=torch.float8_e4m3fn,
                                compute_dtype=torch.bfloat16,
                            )
                    except Exception as cast_exc:  # noqa: BLE001
                        logger.debug(f"[ImageEngine] Layerwise FP8 casting skipped: {cast_exc}")

                if hasattr(pipe, "enable_model_cpu_offload"):
                    pipe.enable_model_cpu_offload()
                else:
                    pipe.to(_DEVICE)
                try:
                    if hasattr(pipe, "vae"):
                        if hasattr(pipe.vae, "enable_slicing"):
                            pipe.vae.enable_slicing()
                        if hasattr(pipe.vae, "enable_tiling"):
                            pipe.vae.enable_tiling()
                except Exception:
                    pass
            elif model_type == "sdxl":
                pipe = StableDiffusionXLPipeline.from_single_file(
                    path_str,
                    torch_dtype=torch.float16,
                    use_safetensors=True
                )
                # Optimize scheduler based on lightning vs standard
                if "lightning" in checkpoint_path.name.lower():
                    pipe.scheduler = EulerDiscreteScheduler.from_config(
                        pipe.scheduler.config,
                        timestep_spacing="trailing"
                    )
                else:
                    pipe.scheduler = DPMSolverMultistepScheduler.from_config(
                        pipe.scheduler.config,
                        use_karras_sigmas=True
                    )
                pipe.to(_DEVICE)
            else:
                # Default SD 1.5
                pipe = StableDiffusionPipeline.from_single_file(
                    path_str,
                    torch_dtype=torch.float16,
                    use_safetensors=True
                )
                pipe.scheduler = DPMSolverMultistepScheduler.from_config(
                    pipe.scheduler.config,
                    use_karras_sigmas=True
                )
                pipe.to(_DEVICE)

            # Enable attention slicing for safety on non-Flux pipelines
            if model_type != "flux_kontext":
                try:
                    pipe.enable_attention_slicing()
                except Exception:
                    pass

            self._pipeline = pipe
            self._current_model_path = path_str
            self._current_model_type = model_type
            self._last_used = time.time()

            load_sec = round(time.time() - start_t, 2)
            alloc_gb = round(torch.cuda.memory_allocated(0) / (1024 ** 3), 2) if torch.cuda.is_available() else 0.0
            logger.info(f"[ImageEngine] Checkpoint loaded in {load_sec}s. Active VRAM: {alloc_gb} GB.")

        except Exception as e:
            self.unload()
            logger.error(f"[ImageEngine] Failed to load checkpoint {checkpoint_path.name}: {e}")
            raise RuntimeError(f"Failed to load checkpoint: {e}")

    def generate(
        self,
        checkpoint_path: Path,
        prompt: str,
        negative_prompt: Optional[str] = None,
        width: Optional[int] = 1024,
        height: Optional[int] = 1024,
        steps: int = 25,
        cfg_scale: float = 7.0,
        seed: Optional[int] = None,
        n: int = 1,
        input_image: Optional[Image.Image] = None,
        mask_image: Optional[Image.Image] = None,
        action: str = "generate"
    ) -> List[bytes]:
        """
        Execute generation directly on the GPU.
        Returns a list of raw PNG bytes.
        """
        import torch

        # Ensure model is in VRAM
        self.load_model(checkpoint_path)

        generator = None
        if seed is not None and seed >= 0:
            gen_dev = "cpu" if self._current_model_type == "flux_kontext" else _DEVICE
            generator = torch.Generator(device=gen_dev).manual_seed(seed)

        pipe = self._pipeline

        if self._current_model_type == "flux_kontext":
            if input_image is None:
                raise ValueError("FLUX.1 Kontext Dev requires a reference input image.")
            kontext_steps = int(steps or 24)
            kontext_cfg = float(cfg_scale if cfg_scale is not None else 2.5)
            kwargs: Dict[str, Any] = {
                "image": input_image.convert("RGB"),
                "prompt": prompt or "",
                "num_inference_steps": kontext_steps,
                "guidance_scale": kontext_cfg,
                "num_images_per_prompt": n,
            }
            if generator is not None:
                kwargs["generator"] = generator
            if width is not None and height is not None:
                kwargs["width"] = max(256, (int(width) // 16) * 16)
                kwargs["height"] = max(256, (int(height) // 16) * 16)

            logger.info(
                f"[ImageEngine] FLUX.1 Kontext generating {n} image(s) "
                f"steps={kontext_steps}, guidance={kontext_cfg}, size={kwargs.get('width', 'auto')}x{kwargs.get('height', 'auto')}..."
            )
            start_t = time.time()
            with torch.inference_mode():
                output = pipe(**kwargs)
        else:
            w = int(width or 1024)
            h = int(height or 1024)
            logger.info(f"[ImageEngine] Generating {n} image(s) [{w}x{h}] with {steps} steps, CFG={cfg_scale}...")
            start_t = time.time()

            with torch.inference_mode():
                # If img2img or inpainting requested
                if input_image is not None and action in ["edit", "img2img", "upscale", "expand"]:
                    from diffusers import (
                        AutoPipelineForImage2Image,
                        AutoPipelineForInpainting
                    )
                    if mask_image is not None and action in ["edit", "expand"]:
                        inpaint_pipe = AutoPipelineForInpainting.from_pipe(pipe)
                        output = inpaint_pipe(
                            prompt=prompt,
                            negative_prompt=negative_prompt or "",
                            image=input_image,
                            mask_image=mask_image,
                            num_inference_steps=steps,
                            guidance_scale=cfg_scale,
                            generator=generator,
                            num_images_per_prompt=n
                        )
                    else:
                        img2img_pipe = AutoPipelineForImage2Image.from_pipe(pipe)
                        output = img2img_pipe(
                            prompt=prompt,
                            negative_prompt=negative_prompt or "",
                            image=input_image,
                            strength=0.75 if action in ("edit", "img2img") else 0.4,
                            num_inference_steps=steps,
                            guidance_scale=cfg_scale,
                            generator=generator,
                            num_images_per_prompt=n
                        )
                else:
                    # Text to Image
                    output = pipe(
                        prompt=prompt,
                        negative_prompt=negative_prompt or "",
                        width=w,
                        height=h,
                        num_inference_steps=steps,
                        guidance_scale=cfg_scale,
                        generator=generator,
                        num_images_per_prompt=n
                    )

        elapsed = round(time.time() - start_t, 2)
        logger.info(f"[ImageEngine] Generation finished in {elapsed}s.")
        self._last_used = time.time()

        # Convert PIL outputs to PNG bytes
        results = []
        for img in output.images:
            buf = io.BytesIO()
            img.save(buf, format="PNG", quality=95)
            results.append(buf.getvalue())

        return results


# Global singleton instance
local_image_engine = LocalDiffusersEngine()
