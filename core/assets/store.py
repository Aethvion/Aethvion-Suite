"""
core/assets/store.py
Asset Library — permanent, typed storage for everything a model produces.

Layout (under data/assets/):
    files/YYYY-MM/<asset_id>.<ext>     the file itself
    meta/<asset_id>.json               one metadata record per asset

An asset record:
    id          "ast_<12 hex>"
    kind        text | image | mesh | audio | video | json | file
    name        human-readable name
    ext, mime, path, size_bytes, created_at
    source      where it came from: {type, workflow_id, workflow_name, run_id,
                node_id, node_label, endpoint, capability}
    parents     ids of the assets this one was derived from (lineage)
    tags        free-form labels
    project     optional project id (Studio, phase 3)
    meta        free-form details (prompt, seed, stats…)

Values that travel along workflow wires are *asset refs* — small dicts produced by
``asset_ref()``.  See core/assets/values.py for the helpers that turn any wire
value (ref, id, file path, data URI) back into bytes or a local path.
"""
from __future__ import annotations

import mimetypes
import shutil
import threading
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable, Optional

from core.utils import atomic_json_write, load_json, utcnow_iso
from core.utils.paths import DATA

ASSETS_ROOT = DATA / "assets"
_FILES_DIR  = ASSETS_ROOT / "files"
_META_DIR   = ASSETS_ROOT / "meta"

KINDS = ("text", "image", "mesh", "audio", "video", "json", "file")

_EXT_KIND: dict[str, str] = {
    # images
    "png": "image", "jpg": "image", "jpeg": "image", "webp": "image", "gif": "image",
    "bmp": "image", "tga": "image", "tif": "image", "tiff": "image", "exr": "image",
    # meshes
    "glb": "mesh", "gltf": "mesh", "obj": "mesh", "fbx": "mesh", "stl": "mesh",
    "ply": "mesh", "usdz": "mesh", "usd": "mesh", "blend": "mesh", "3mf": "mesh",
    # audio
    "wav": "audio", "mp3": "audio", "ogg": "audio", "flac": "audio", "m4a": "audio",
    # video
    "mp4": "video", "webm": "video", "mov": "video", "mkv": "video",
    # text / data
    "txt": "text", "md": "text", "json": "json", "csv": "text", "yaml": "text", "yml": "text",
}

_EXTRA_MIME: dict[str, str] = {
    "glb": "model/gltf-binary", "gltf": "model/gltf+json", "obj": "model/obj",
    "fbx": "application/octet-stream", "stl": "model/stl", "ply": "application/octet-stream",
    "usdz": "model/vnd.usdz+zip", "webp": "image/webp", "md": "text/markdown",
    "exr": "image/x-exr", "tga": "image/x-tga",
}

_lock = threading.RLock()
_cache: dict[str, dict] | None = None      # id -> record; loaded lazily, kept in sync


# Kind / mime helpers

def kind_for_ext(ext: str) -> str:
    return _EXT_KIND.get(ext.lower().lstrip("."), "file")


def mime_for_ext(ext: str) -> str:
    ext = ext.lower().lstrip(".")
    if ext in _EXTRA_MIME:
        return _EXTRA_MIME[ext]
    return mimetypes.guess_type(f"x.{ext}")[0] or "application/octet-stream"


def ext_for_mime(mime: str, default: str = "bin") -> str:
    mime = (mime or "").split(";")[0].strip().lower()
    for ext, m in _EXTRA_MIME.items():
        if m == mime and mime != "application/octet-stream":
            return ext
    guess = mimetypes.guess_extension(mime) if mime else None
    if guess:
        return {"jpe": "jpg", "jpeg": "jpg"}.get(guess.lstrip("."), guess.lstrip("."))
    return default


# Internal index

def _load_all() -> dict[str, dict]:
    global _cache
    with _lock:
        if _cache is None:
            _cache = {}
            if _META_DIR.exists():
                for p in _META_DIR.glob("*.json"):
                    rec = load_json(p, default=None)
                    if isinstance(rec, dict) and rec.get("id"):
                        _cache[rec["id"]] = rec
        return _cache


def _save(rec: dict) -> None:
    _META_DIR.mkdir(parents=True, exist_ok=True)
    atomic_json_write(_META_DIR / f"{rec['id']}.json", rec)
    with _lock:
        _load_all()[rec["id"]] = rec


def thumb_path(asset_id: str) -> Path:
    """Return cached PNG thumbnail path using current AGENTS/ASSETS_ROOT dynamically."""
    return ASSETS_ROOT / "thumbs" / f"{asset_id}.png"


def save_thumbnail(asset_id: str, png_bytes: bytes, *, source: str = "auto") -> Optional[dict]:
    """Persist cached PNG thumbnail bytes and bump asset thumbnail metadata."""
    with _lock:
        rec = get(asset_id)
        if not rec:
            return None
        tp = thumb_path(asset_id)
        tp.parent.mkdir(parents=True, exist_ok=True)
        tmp = tp.with_suffix(".png.tmp")
        tmp.write_bytes(png_bytes)
        tmp.replace(tp)
        rec = dict(rec)
        meta = dict(rec.get("meta") or {})
        meta["thumb_source"] = source
        meta["thumb_version"] = int(meta.get("thumb_version") or 0) + 1
        rec["meta"] = meta
        _save(rec)
        return rec


def _display_image_filename(rec: dict) -> str:
    name = str(rec.get("name") or "").strip()
    ext = str(rec.get("ext") or "").lstrip(".")
    if name and ext and not name.lower().endswith(f".{ext.lower()}"):
        return f"{name}.{ext}"
    return name or (f"{rec['id']}.{ext}" if ext else rec["id"])


def resolve_input_image(parents: Iterable[str], meta: Optional[dict] = None) -> tuple[str, str]:
    """Walk lineage ancestors to find the originating input image (filename, asset_id)."""
    allrecs = _load_all()
    em = meta or {}
    explicit_name = str(em.get("input_image_name") or "").strip()
    explicit_id = str(em.get("input_image_id") or "").strip()

    visited: set[str] = set()
    queue = [p for p in (parents or []) if p]
    inherited_from_mesh: tuple[str, str] | None = None
    non_extracted_imgs: list[dict] = []
    other_imgs: list[dict] = []

    while queue:
        pid = queue.pop(0)
        if pid in visited:
            continue
        visited.add(pid)
        anc = allrecs.get(pid)
        if not anc:
            continue
        anc_meta = anc.get("meta") or {}
        if not inherited_from_mesh and anc_meta.get("input_image_name"):
            inherited_from_mesh = (
                str(anc_meta["input_image_name"]),
                str(anc_meta.get("input_image_id") or ""),
            )
        if anc.get("kind") == "image":
            tag_set = {str(t).lower() for t in (anc.get("tags") or [])}
            if {"extracted", "pbr-texture"} & tag_set:
                other_imgs.append(anc)
            else:
                non_extracted_imgs.append(anc)
        for gp in anc.get("parents") or []:
            if gp and gp not in visited:
                queue.append(gp)

    chosen_img = non_extracted_imgs[-1] if non_extracted_imgs else (other_imgs[0] if other_imgs else None)
    if explicit_name:
        return explicit_name, (explicit_id or (chosen_img["id"] if chosen_img else ""))
    if inherited_from_mesh:
        return inherited_from_mesh[0], (inherited_from_mesh[1] or (chosen_img["id"] if chosen_img else ""))
    if chosen_img is not None:
        return _display_image_filename(chosen_img), chosen_img["id"]
    return "", ""


def enrich_mesh_record(
    rec: dict,
    data: Optional[bytes] = None,
    *,
    save: bool = True,
    render_thumb: bool = False,
) -> dict:
    """Populate normalized 3D mesh metadata, input image lineage, and optional cached preview PNG."""
    if rec.get("kind") != "mesh":
        return rec
    try:
        from core.threed.mesh_thumbnail import inspect_mesh_metadata, render_glb_thumbnail  # noqa: PLC0415

        meta = dict(rec.get("meta") or {})
        img_name, img_id = resolve_input_image(rec.get("parents") or [], meta)
        if img_name and not meta.get("input_image_name"):
            meta["input_image_name"] = img_name
        if img_id and not meta.get("input_image_id"):
            meta["input_image_id"] = img_id

        src = rec.get("source") or {}
        if not meta.get("model"):
            model_val = (
                src.get("model")
                or str(src.get("endpoint") or "").split(":")[-1]
                or src.get("engine")
                or meta.get("rig_engine")
                or ""
            )
            if model_val:
                meta["model"] = str(model_val)

        raw = data
        if raw is None and rec.get("path"):
            p = Path(rec["path"])
            if p.is_file():
                raw = p.read_bytes()

        mesh_info = inspect_mesh_metadata(
            raw or b"",
            ext=rec.get("ext", "glb"),
            extra_meta=meta,
            tags=rec.get("tags"),
        )
        meta["mesh_info"] = mesh_info
        meta["textured"] = bool(mesh_info.get("textured"))

        tags = set(rec.get("tags") or [])
        if mesh_info.get("rigged"):
            tags.add("rigged")
        if mesh_info.get("animated"):
            tags.add("animated")
        rec["tags"] = sorted(t for t in tags if t)

        if render_thumb and raw and len(raw) >= 20 and raw[:4] == b"glTF":
            tp = thumb_path(rec["id"])
            if not tp.is_file():
                png = render_glb_thumbnail(raw)
                if png:
                    tp.parent.mkdir(parents=True, exist_ok=True)
                    tmp = tp.with_suffix(".png.tmp")
                    tmp.write_bytes(png)
                    tmp.replace(tp)
                    meta["thumb_source"] = "software"
                    meta["thumb_version"] = int(meta.get("thumb_version") or 0) + 1

        rec["meta"] = meta
        if save:
            _save(rec)
    except Exception:
        pass
    return rec


def _new_id() -> str:
    return f"ast_{uuid.uuid4().hex[:12]}"


def _safe_name(name: str) -> str:
    keep = "".join(c if c.isalnum() or c in " -_." else "_" for c in (name or "")).strip()
    return keep[:80] or "asset"


# Public API — create

def create_from_bytes(
    data: bytes,
    *,
    ext: str,
    kind: Optional[str] = None,
    name: str = "",
    source: Optional[dict] = None,
    parents: Optional[Iterable[str]] = None,
    tags: Optional[Iterable[str]] = None,
    meta: Optional[dict] = None,
    project: str = "",
) -> dict:
    """Store *data* as a new asset and return its record."""
    ext  = (ext or "bin").lower().lstrip(".")
    kind = kind if kind in KINDS else kind_for_ext(ext)
    aid  = _new_id()

    folder = _FILES_DIR / datetime.now().strftime("%Y-%m")
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{aid}.{ext}"
    path.write_bytes(data)

    rec = {
        "id":         aid,
        "kind":       kind,
        "name":       _safe_name(name) if name else f"{kind}-{aid[-6:]}",
        "ext":        ext,
        "mime":       mime_for_ext(ext),
        "path":       str(path),
        "size_bytes": len(data),
        "created_at": utcnow_iso(),
        "source":     dict(source or {}),
        "parents":    [p for p in (parents or []) if p],
        "tags":       sorted({str(t).strip() for t in (tags or []) if str(t).strip()}),
        "project":    project or "",
        "meta":       dict(meta or {}),
    }
    if kind == "mesh":
        enrich_mesh_record(rec, data, save=False, render_thumb=True)
    _save(rec)
    return rec


def create_from_file(path: str | Path, **kwargs: Any) -> dict:
    """Copy an existing file into the library and return the new asset record."""
    src = Path(path)
    if not src.is_file():
        raise FileNotFoundError(f"File not found: {src}")
    kwargs.setdefault("name", src.stem)
    kwargs.setdefault("ext", src.suffix.lstrip(".") or "bin")
    return create_from_bytes(src.read_bytes(), **kwargs)


def create_text(text: str, *, name: str = "", ext: str = "txt", **kwargs: Any) -> dict:
    return create_from_bytes(text.encode("utf-8"), ext=ext, name=name, **kwargs)


# Public API — read

def get(asset_id: str) -> Optional[dict]:
    return _load_all().get(asset_id)


def list_assets(
    *,
    kind: str = "",
    tag: str = "",
    project: str = "",
    query: str = "",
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
) -> dict:
    """Return {"assets": [...], "total": n}, newest first."""
    q = query.strip().lower()
    model_q = model.strip().lower()
    ext_q = ext.strip().lower().lstrip(".")
    items = []
    for rec in list(_load_all().values()):
        if kind and rec.get("kind") != kind:
            continue
        if ext_q and str(rec.get("ext") or "").lower() != ext_q:
            continue
        if tag and tag not in rec.get("tags", []):
            continue
        if project and rec.get("project") != project:
            continue
        src = rec.get("source") or {}
        if run_id and src.get("run_id") != run_id:
            continue
        if workflow_id and src.get("workflow_id") != workflow_id:
            continue

        meta = rec.get("meta") or {}
        if rec.get("kind") == "mesh" and not meta.get("mesh_info"):
            rec = enrich_mesh_record(dict(rec), save=True, render_thumb=False)
            meta = rec.get("meta") or {}
        mi = meta.get("mesh_info") or {}

        if textured is not None and bool(mi.get("textured", meta.get("textured", False))) != bool(textured):
            continue
        if rigged is not None and bool(mi.get("rigged", False)) != bool(rigged):
            continue
        if animated is not None and bool(mi.get("animated", False)) != bool(animated):
            continue
        if game_ready is not None and bool(mi.get("game_ready", False)) != bool(game_ready):
            continue
        if model_q:
            m_hay = " ".join([
                str(meta.get("model", "")),
                str(src.get("endpoint", "")),
                str(src.get("engine", "")),
                " ".join(rec.get("tags", [])),
            ]).lower()
            if model_q not in m_hay:
                continue

        if q:
            status_words = []
            if rec.get("kind") == "mesh":
                status_words.append("textured" if mi.get("textured") else "untextured")
                if mi.get("has_pbr"):
                    status_words.append("pbr")
                if mi.get("rigged"):
                    status_words.append("rigged")
                if mi.get("animated"):
                    status_words.append("animated")
                if mi.get("game_ready"):
                    status_words.append("game-ready")
                if mi.get("weight_painted"):
                    status_words.append("weight-painted")
            hay = " ".join([
                rec.get("name", ""),
                rec.get("ext", ""),
                " ".join(rec.get("tags", [])),
                str(src.get("endpoint", "")),
                str(src.get("workflow_name", "")),
                str(meta.get("prompt", "")),
                str(meta.get("input_image_name", "")),
                str(meta.get("model", "")),
                str(mi.get("profile_id", "")),
                " ".join(status_words),
            ]).lower()
            if q not in hay:
                continue
        items.append(rec)
    items.sort(key=lambda r: r.get("created_at", ""), reverse=True)
    total = len(items)
    return {"assets": items[offset: offset + max(1, limit)], "total": total}


def lineage(asset_id: str) -> dict:
    """Return the ancestors and descendants of an asset (each a flat list of records)."""
    allrecs = _load_all()
    ancestors: list[dict] = []
    seen: set[str] = {asset_id}
    queue = list((allrecs.get(asset_id) or {}).get("parents", []))
    while queue:
        pid = queue.pop(0)
        if pid in seen:
            continue
        seen.add(pid)
        rec = allrecs.get(pid)
        if rec:
            ancestors.append(rec)
            queue.extend(rec.get("parents", []))

    descendants: list[dict] = []
    seen_d: set[str] = {asset_id}
    frontier = {asset_id}
    while frontier:
        nxt: set[str] = set()
        for rec in allrecs.values():
            if rec["id"] in seen_d:
                continue
            if frontier & set(rec.get("parents", [])):
                descendants.append(rec)
                seen_d.add(rec["id"])
                nxt.add(rec["id"])
        frontier = nxt
    descendants.sort(key=lambda r: r.get("created_at", ""))
    return {"ancestors": ancestors, "descendants": descendants}


# Public API — update / delete

def update(asset_id: str, *, name: Optional[str] = None, tags: Optional[Iterable[str]] = None,
           project: Optional[str] = None, meta: Optional[dict] = None) -> Optional[dict]:
    with _lock:
        rec = get(asset_id)
        if not rec:
            return None
        rec = dict(rec)
        if name is not None:
            rec["name"] = _safe_name(name)
        if tags is not None:
            rec["tags"] = sorted({str(t).strip() for t in tags if str(t).strip()})
        if project is not None:
            rec["project"] = project
        if meta:
            rec["meta"] = {**(rec.get("meta") or {}), **meta}
        _save(rec)
        return rec


def replace_bytes(
    asset_id: str,
    data: bytes,
    *,
    name: Optional[str] = None,
    source: Optional[dict] = None,
    tags: Optional[Iterable[str]] = None,
    meta: Optional[dict] = None,
) -> Optional[dict]:
    """Overwrite an existing asset's bytes in place while preserving lineage and refreshing metadata."""
    with _lock:
        rec = get(asset_id)
        if not rec:
            return None
        rec = dict(rec)
        dest = Path(rec.get("path") or "")
        if not dest.name:
            return None
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + ".tmp")
        tmp.write_bytes(data)
        tmp.replace(dest)

        rec["size_bytes"] = len(data)
        rec["updated_at"] = utcnow_iso()
        if name is not None and name.strip():
            rec["name"] = _safe_name(name)
        if source:
            rec["source"] = {**(rec.get("source") or {}), **source}
        if tags is not None:
            rec["tags"] = sorted({str(t).strip() for t in tags if str(t).strip()})
        merged_meta = dict(rec.get("meta") or {})
        if meta:
            merged_meta.update(meta)
        merged_meta["thumb_version"] = int(merged_meta.get("thumb_version") or 0) + 1
        rec["meta"] = merged_meta

        if rec.get("kind") == "mesh":
            # Re-render software thumbnail if this asset wasn't explicitly snapshotted via WebGL
            if merged_meta.get("thumb_source") != "webgl":
                try:
                    thumb_path(asset_id).unlink(missing_ok=True)
                except OSError:
                    pass
                enrich_mesh_record(rec, data, save=False, render_thumb=True)
            else:
                enrich_mesh_record(rec, data, save=False, render_thumb=False)

        _save(rec)
        return rec


def delete(asset_id: str) -> bool:
    with _lock:
        rec = get(asset_id)
        if not rec:
            return False
        try:
            Path(rec["path"]).unlink(missing_ok=True)
        except OSError:
            pass
        try:
            thumb_path(asset_id).unlink(missing_ok=True)
        except OSError:
            pass
        (_META_DIR / f"{asset_id}.json").unlink(missing_ok=True)
        _load_all().pop(asset_id, None)
        return True


def export(asset_id: str, target_dir: str | Path, filename: str = "", overwrite: bool = True) -> Path:
    """Copy an asset's file into *target_dir* (e.g. a game project's Assets folder)."""
    rec = get(asset_id)
    if not rec:
        raise KeyError(f"Unknown asset: {asset_id}")
    target = Path(target_dir)
    target.mkdir(parents=True, exist_ok=True)
    fname = filename.strip() or f"{rec['name']}.{rec['ext']}"
    if "." not in Path(fname).name:
        fname = f"{fname}.{rec['ext']}"
    dest = target / Path(fname).name
    if dest.exists() and not overwrite:
        stem, suffix, i = dest.stem, dest.suffix, 1
        while dest.exists():
            dest = target / f"{stem}_{i}{suffix}"
            i += 1
    shutil.copyfile(rec["path"], dest)
    return dest


# Wire value

def asset_ref(rec: dict) -> dict:
    """The compact value that flows between workflow nodes for an asset."""
    ref = {
        "__asset__": True,
        "id":   rec["id"],
        "kind": rec["kind"],
        "name": rec["name"],
        "ext":  rec["ext"],
        "mime": rec["mime"],
        "path": rec["path"],
        "url":  f"/api/assets/{rec['id']}/file",
    }
    if rec.get("kind") == "image":
        ref["thumbnail_url"] = f"/api/assets/{rec['id']}/file"
    elif rec.get("kind") == "mesh":
        ver = int((rec.get("meta") or {}).get("thumb_version") or 1)
        ref["thumbnail_url"] = f"/api/assets/{rec['id']}/thumbnail?v={ver}"
    return ref
