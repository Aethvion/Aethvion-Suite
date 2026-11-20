"""
core/assets/asset_routes.py
REST API for the Asset Library (prefix /api/assets).
"""
from __future__ import annotations

import asyncio
import base64
import io
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from . import store

router = APIRouter(prefix="/api/assets", tags=["assets"])

_MAX_UPLOAD = 512 * 1024 * 1024  # 512 MB


def _public(rec: dict) -> dict:
    out = dict(rec)
    out["url"] = f"/api/assets/{rec['id']}/file"
    kind = rec.get("kind")
    if kind == "image":
        out["thumbnail_url"] = out["url"]
    elif kind == "mesh":
        ver = int((rec.get("meta") or {}).get("thumb_version") or 1)
        out["thumbnail_url"] = f"/api/assets/{rec['id']}/thumbnail?v={ver}"
    else:
        out["thumbnail_url"] = None
    return out


@router.get("")
async def list_assets(
    kind: str = "",
    tag: str = "",
    project: str = "",
    q: str = "",
    run_id: str = "",
    workflow_id: str = "",
    textured: Optional[bool] = None,
    rigged: Optional[bool] = None,
    animated: Optional[bool] = None,
    game_ready: Optional[bool] = None,
    model: str = "",
    ext: str = "",
    limit: int = 60,
    offset: int = 0,
):
    res = store.list_assets(
        kind=kind,
        tag=tag,
        project=project,
        query=q,
        run_id=run_id,
        workflow_id=workflow_id,
        textured=textured,
        rigged=rigged,
        animated=animated,
        game_ready=game_ready,
        model=model,
        ext=ext,
        limit=min(max(limit, 1), 500),
        offset=max(offset, 0),
    )
    return {"assets": [_public(r) for r in res["assets"]], "total": res["total"]}


@router.get("/summary")
async def summary():
    """Counts per kind + all tags in use — drives the filter bar."""
    recs = store.list_assets(limit=10_000_000)["assets"]
    kinds: dict[str, int] = {}
    tags: dict[str, int] = {}
    size = 0
    for r in recs:
        kinds[r["kind"]] = kinds.get(r["kind"], 0) + 1
        size += int(r.get("size_bytes") or 0)
        for t in r.get("tags", []):
            tags[t] = tags.get(t, 0) + 1
    return {"total": len(recs), "size_bytes": size, "kinds": kinds, "tags": tags}


@router.get("/{asset_id}")
async def get_asset(asset_id: str):
    rec = store.get(asset_id)
    if not rec:
        raise HTTPException(404, "Asset not found")
    lin = store.lineage(asset_id)
    return {
        "asset": _public(rec),
        "ancestors":   [_public(r) for r in lin["ancestors"]],
        "descendants": [_public(r) for r in lin["descendants"]],
    }


def _asset_download_filename(rec: dict) -> str:
    """Return a clean filename without duplicating the extension."""
    name = str(rec.get("name") or rec["id"]).strip() or rec["id"]
    ext = str(rec.get("ext") or "").lstrip(".")
    if ext and not name.lower().endswith(f".{ext.lower()}"):
        return f"{name}.{ext}"
    return name


@router.get("/{asset_id}/file")
async def get_asset_file(asset_id: str, download: bool = False):
    rec = store.get(asset_id)
    if not rec or not Path(rec["path"]).is_file():
        raise HTTPException(404, "Asset file not found")
    return FileResponse(
        rec["path"],
        media_type=rec["mime"],
        filename=_asset_download_filename(rec),
        content_disposition_type="attachment" if download else "inline",
    )


class AssetUpdate(BaseModel):
    name: Optional[str] = None
    tags: Optional[list[str]] = None
    project: Optional[str] = None
    meta: Optional[dict] = None


class ThumbnailUploadBody(BaseModel):
    image_base64: str
    source: str = "webgl"


def _square_png(img_bytes: bytes, size: int = 256) -> bytes:
    from PIL import Image, ImageOps  # noqa: PLC0415

    im = Image.open(io.BytesIO(img_bytes))
    im = im.convert("RGBA") if im.mode in ("RGBA", "LA", "P") else im.convert("RGB")
    fit_fn = getattr(ImageOps, "fit", None)
    resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.LANCZOS)
    if fit_fn is not None:
        im = fit_fn(im, (size, size), method=resample)
    else:
        im = im.resize((size, size), resample)
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def _build_or_load_thumbnail(rec: dict) -> tuple[bytes, str]:
    from core.threed.mesh_thumbnail import render_fallback_mesh_icon, render_glb_thumbnail  # noqa: PLC0415

    p = Path(rec.get("path", ""))
    ext = str(rec.get("ext") or "").lower()
    if ext == "glb" and p.is_file():
        png = render_glb_thumbnail(p.read_bytes(), size=256)
        if png:
            return png, "software"

    ref_id = str((rec.get("meta") or {}).get("input_image_id") or "")
    if ref_id:
        ref_rec = store.get(ref_id)
        if ref_rec and Path(ref_rec.get("path", "")).is_file():
            try:
                return _square_png(Path(ref_rec["path"]).read_bytes(), size=256), "reference"
            except Exception:
                pass

    return render_fallback_mesh_icon(ext or "3D", size=256), "fallback"


@router.get("/{asset_id}/thumbnail")
async def get_asset_thumbnail(asset_id: str):
    rec = store.get(asset_id)
    if not rec:
        raise HTTPException(404, "Asset not found")
    if rec.get("kind") == "image" and Path(rec.get("path", "")).is_file():
        return FileResponse(rec["path"], media_type=rec["mime"], headers={"Cache-Control": "public, max-age=3600"})

    tp = store.thumb_path(asset_id)
    if not tp.is_file():
        png_bytes, src_tag = await asyncio.to_thread(_build_or_load_thumbnail, rec)
        store.save_thumbnail(asset_id, png_bytes, source=src_tag)
        tp = store.thumb_path(asset_id)
    return FileResponse(tp, media_type="image/png", headers={"Cache-Control": "public, max-age=3600"})


@router.post("/{asset_id}/thumbnail")
async def upload_asset_thumbnail(asset_id: str, body: ThumbnailUploadBody):
    rec = store.get(asset_id)
    if not rec:
        raise HTTPException(404, "Asset not found")
    raw_b64 = str(body.image_base64 or "")
    if "," in raw_b64:
        raw_b64 = raw_b64.split(",", 1)[1]
    try:
        raw_img = base64.b64decode(raw_b64)
        png_bytes = await asyncio.to_thread(_square_png, raw_img, 256)
    except Exception as exc:
        raise HTTPException(400, f"Invalid thumbnail image payload: {exc}") from exc

    updated = store.save_thumbnail(asset_id, png_bytes, source=(body.source or "webgl"))
    if not updated:
        raise HTTPException(404, "Asset not found")
    pub = _public(updated)
    return {"ok": True, "thumbnail_url": pub["thumbnail_url"], "asset": pub}


@router.patch("/{asset_id}")
async def update_asset(asset_id: str, body: AssetUpdate):
    rec = store.update(asset_id, name=body.name, tags=body.tags, project=body.project, meta=body.meta)
    if not rec:
        raise HTTPException(404, "Asset not found")
    return {"asset": _public(rec)}


@router.delete("/{asset_id}")
async def delete_asset(asset_id: str):
    if not store.delete(asset_id):
        raise HTTPException(404, "Asset not found")
    return {"ok": True}


class ExportBody(BaseModel):
    target_dir: str
    filename: str = ""
    overwrite: bool = True


@router.post("/{asset_id}/export")
async def export_asset(asset_id: str, body: ExportBody):
    if not body.target_dir.strip():
        raise HTTPException(400, "target_dir is required")
    try:
        dest = store.export(asset_id, body.target_dir, body.filename, body.overwrite)
    except KeyError:
        raise HTTPException(404, "Asset not found")
    except OSError as exc:
        raise HTTPException(400, f"Export failed: {exc}")
    return {"ok": True, "path": str(dest)}


@router.post("/upload")
async def upload_asset(file: UploadFile = File(...), tags: str = Form(""), project: str = Form("")):
    data = await file.read()
    if len(data) > _MAX_UPLOAD:
        raise HTTPException(413, "File too large")
    fname = Path(file.filename or "upload.bin")
    rec = store.create_from_bytes(
        data, ext=fname.suffix.lstrip(".") or "bin", name=fname.stem,
        source={"type": "upload"}, project=project,
        tags=[t for t in tags.split(",") if t.strip()],
    )
    return {"asset": _public(rec)}
