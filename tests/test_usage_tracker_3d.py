import asyncio
import base64
from datetime import datetime, timedelta
from pathlib import Path

from core.interfaces.dashboard import three_d_routes as t3d
from core.interfaces.dashboard import usage_routes
from core.workspace import usage_tracker as ut


def _fresh_tracker(tmp_path, monkeypatch) -> ut.UsageTracker:
    monkeypatch.setattr(ut, "LOGS_DIR", tmp_path / "usage_logs")
    monkeypatch.setattr(ut, "_instance", None)
    return ut.get_usage_tracker()


def test_entry_category_mapping():
    assert ut.entry_category({"operation": "3d_gen"}) == "3d"
    assert ut.entry_category({"operation": "3d_texture"}) == "3d"
    assert ut.entry_category({"operation": "3d"}) == "3d"
    assert ut.entry_category({"operation": "image_gen"}) == "image"
    assert ut.entry_category({"operation": "image_edit"}) == "image"
    assert ut.entry_category({"operation": "embedding"}) == "embedding"
    assert ut.entry_category({"operation": "chat"}) == "chat"
    assert ut.entry_category({}) == "chat"


def test_usage_tracker_category_and_provider_filtering(tmp_path, monkeypatch):
    tracker = _fresh_tracker(tmp_path, monkeypatch)

    tracker.log_api_call(
        provider="openai",
        model="gpt-4o",
        prompt="hello world",
        response_content="hi there",
        trace_id="t-chat",
        operation="chat",
        metadata={"usage": {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}},
        source="chat",
    )
    tracker.log_api_call(
        provider="local",
        model="sdxl.safetensors",
        prompt="a castle",
        response_content="",
        trace_id="t-img",
        operation="image_gen",
        metadata={
            "usage": {"prompt_tokens": 2, "completion_tokens": 16384, "total_tokens": 16386},
            "tokens_estimated": True,
            "token_unit": "image_tokens",
        },
        source="image_studio",
    )
    tracker.log_api_call(
        provider="local",
        model="hunyuan3d",
        prompt="",
        response_content="",
        trace_id="t-3d",
        operation="3d_gen",
        metadata={
            "usage": {"prompt_tokens": 2740, "completion_tokens": 53248, "total_tokens": 55988},
            "tokens_estimated": True,
            "token_unit": "3d_tokens",
            "duration_ms": 4200.0,
            "textured": True,
        },
        source="3d_studio",
    )
    tracker.log_api_call(
        provider="openai",
        model="text-embedding-3-small",
        prompt="doc chunk",
        response_content="",
        trace_id="t-emb",
        operation="embedding",
        metadata={"usage": {"prompt_tokens": 200, "completion_tokens": 0, "total_tokens": 200}},
        source="aethviondb",
    )

    all_summary = tracker.get_summary()
    assert all_summary["total_calls"] == 4
    assert all_summary["total_tokens"] == 150 + 16386 + 55988 + 200
    assert set(all_summary["by_category"]) == {"chat", "image", "3d", "embedding"}
    assert all_summary["by_category"]["3d"]["tokens"] == 55988

    only_3d = tracker.get_summary(categories=["3d"])
    assert only_3d["total_calls"] == 1
    assert only_3d["total_tokens"] == 55988
    assert list(only_3d["by_model"]) == ["hunyuan3d"]

    chat_img = tracker.get_summary(categories=["chat", "image"])
    assert chat_img["total_calls"] == 2
    assert set(chat_img["by_model"]) == {"gpt-4o", "sdxl.safetensors"}

    empty_cats = tracker.get_summary(categories=[])
    assert empty_cats["total_calls"] == 0
    assert empty_cats["by_category"] == {}

    hist_3d = tracker.get_history(categories=["3d"])
    assert len(hist_3d) == 1
    assert hist_3d[0]["operation"] == "3d_gen"
    assert hist_3d[0]["token_unit"] == "3d_tokens"
    assert hist_3d[0]["tokens_estimated"] is True
    assert hist_3d[0]["duration_ms"] == 4200.0

    # Verify both hourly branches (hours= and start_date=) respect local/api & categories
    hourly_default = tracker.get_hourly_breakdown(hours=24, show_local=False, categories=["3d"])
    assert hourly_default == []
    hourly_3d = tracker.get_hourly_breakdown(hours=24, show_local=True, show_api=False, categories=["3d"])
    assert len(hourly_3d) == 1
    assert hourly_3d[0]["tokens"] == 55988

    start = datetime.utcnow() - timedelta(hours=2)
    hourly_ranged = tracker.get_hourly_breakdown(start_date=start, categories=["chat"])
    assert len(hourly_ranged) == 1
    assert hourly_ranged[0]["tokens"] == 150

    daily_img = tracker.get_daily_breakdown(days=7, categories=["image"])
    assert len(daily_img) == 1
    assert daily_img[0]["tokens"] == 16386

    tokens_3d = tracker.get_tokens_by_model(categories=["3d"])
    assert tokens_3d["models"] == [
        {"name": "hunyuan3d", "prompt_tokens": 2740, "completion_tokens": 53248, "total_tokens": 55988}
    ]
    costs_chat = tracker.get_cost_by_model(categories=["chat"])
    assert [m["name"] for m in costs_chat["models"]] == ["gpt-4o"]


def test_usage_tracker_get_3d_summary(tmp_path, monkeypatch):
    tracker = _fresh_tracker(tmp_path, monkeypatch)

    tracker.log_api_call(
        provider="openai",
        model="gpt-4o",
        prompt="ignore me",
        response_content="ok",
        trace_id="t-chat",
        operation="chat",
        metadata={"usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20}},
    )
    tracker.log_api_call(
        provider="local",
        model="hunyuan3d",
        prompt="",
        response_content="",
        trace_id="t-hy-gen",
        operation="3d_gen",
        metadata={
            "usage": {"prompt_tokens": 1370, "completion_tokens": 4096, "total_tokens": 5466},
            "tokens_estimated": True,
            "duration_ms": 2000.0,
        },
        source="automate-3d",
    )
    tracker.log_api_call(
        provider="local",
        model="hunyuan3d",
        prompt="",
        response_content="",
        trace_id="t-hy-tex",
        operation="3d_texture",
        metadata={
            "usage": {"prompt_tokens": 1370, "completion_tokens": 49152, "total_tokens": 50522},
            "tokens_estimated": True,
            "duration_ms": 4000.0,
        },
        source="automate-3d",
    )
    tracker.log_api_call(
        provider="local",
        model="trellis-2",
        prompt="",
        response_content="",
        trace_id="t-tr-gen",
        operation="3d_gen",
        metadata={
            "usage": {"prompt_tokens": 4101, "completion_tokens": 50000, "total_tokens": 54101},
            "tokens_estimated": True,
            "duration_ms": 6000.0,
            "active_voxels": 22952,
        },
        source="3d_studio",
    )

    s = tracker.get_3d_summary()
    assert s["total_calls"] == 3
    assert s["gen_calls"] == 2
    assert s["texture_calls"] == 1
    assert s["prompt_tokens"] == 1370 + 1370 + 4101
    assert s["completion_tokens"] == 4096 + 49152 + 50000
    assert s["total_tokens"] == 5466 + 50522 + 54101
    assert s["avg_duration_ms"] == 4000.0
    assert s["by_model"]["hunyuan3d"]["gen_calls"] == 1
    assert s["by_model"]["hunyuan3d"]["texture_calls"] == 1
    assert s["by_model"]["hunyuan3d"]["avg_duration_ms"] == 3000.0
    assert s["by_model"]["trellis-2"]["calls"] == 1


def test_estimate_3d_usage_formulas():
    hy_shape = t3d._estimate_3d_usage("hunyuan3d", "3d_gen", textured=False)
    assert hy_shape["prompt_tokens"] == 1370
    assert hy_shape["completion_tokens"] == 4096

    hy_full = t3d._estimate_3d_usage(
        "hunyuan3d", "3d_gen", textured=True, max_num_view=6, texture_resolution=512
    )
    assert hy_full["prompt_tokens"] == 2740
    assert hy_full["completion_tokens"] == 4096 + 49152

    hy_tex_hi = t3d._estimate_3d_usage(
        "hunyuan3d", "3d_texture", max_num_view=6, texture_resolution=768
    )
    assert hy_tex_hi["prompt_tokens"] == 1370
    assert hy_tex_hi["completion_tokens"] == 2 * 6 * ((768 // 8) ** 2)

    tr_fallback = t3d._estimate_3d_usage("trellis-2", "3d_gen", quality="1024", textured=True)
    assert tr_fallback["prompt_tokens"] == 4101
    assert tr_fallback["completion_tokens"] == 4096 + 28672 * 2

    tr_worker = t3d._estimate_3d_usage(
        "trellis-2",
        "3d_gen",
        worker_usage={
            "prompt_tokens": 4101,
            "completion_tokens": 50000,
            "active_voxels": 22952,
            "duration_ms": 1234.5,
        },
    )
    assert tr_worker["total_tokens"] == 54101
    assert tr_worker["active_voxels"] == 22952

    tsr = t3d._estimate_3d_usage("triposr", "3d_gen")
    assert tsr["prompt_tokens"] == 1025
    assert tsr["completion_tokens"] == 3072


def test_three_d_routes_log_usage_on_generate_and_texture(tmp_path, monkeypatch):
    tracker = _fresh_tracker(tmp_path, monkeypatch)

    class _FakeWS:
        def __init__(self, root: Path):
            self.workspace_root = root

        def save_output(self, domain: str, filename: str, content: bytes, trace_id: str = "") -> Path:
            dest = self.workspace_root / domain / filename
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(content)
            return dest

    ws = _FakeWS(tmp_path / "ws")
    monkeypatch.setattr(t3d, "get_workspace_manager", lambda: ws)
    monkeypatch.setattr(t3d, "_evict_other_heavy_workers", lambda _m: [])

    async def fake_worker(_model: str):
        return 19999, None

    monkeypatch.setattr(t3d, "get_or_start_worker", fake_worker)

    glb_b64 = base64.b64encode(b"glTF\x02\x00\x00\x00").decode()
    responses = [
        {
            "success": True,
            "glb_base64": glb_b64,
            "textured": False,
            "usage": {"prompt_tokens": 1370, "completion_tokens": 4096, "total_tokens": 5466, "duration_ms": 1500.0},
        },
        {
            "success": True,
            "glb_base64": glb_b64,
            "textured": True,
            "usage": {"prompt_tokens": 1370, "completion_tokens": 49152, "total_tokens": 50522, "duration_ms": 3500.0},
        },
        {
            "success": False,
            "error": "oom simulation",
        },
    ]

    class _FakeRes:
        def __init__(self, data: dict):
            self.status_code = 200
            self._data = data
            self.text = ""

        def json(self):
            return self._data

    class _FakeClient:
        def __init__(self, *a, **kw):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def post(self, url, json=None):
            return _FakeRes(responses.pop(0))

    monkeypatch.setattr(t3d.httpx, "AsyncClient", _FakeClient)

    img_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\n").decode()
    gen_resp = asyncio.run(
        t3d.generate_3d_asset(
            t3d.ThreeDGenerationRequest(model="hunyuan3d", input_image=img_b64, textured=False)
        )
    )
    assert gen_resp.success is True

    tex_resp = asyncio.run(
        t3d.texture_3d_asset(
            t3d.ThreeDTextureRequest(model="hunyuan3d", mesh_base64=glb_b64, input_image=img_b64, source="automate-3d")
        )
    )
    assert tex_resp.success is True

    fail_resp = asyncio.run(
        t3d.generate_3d_asset(
            t3d.ThreeDGenerationRequest(model="trellis-2", input_image=img_b64, quality="1024", source="automate-3d")
        )
    )
    assert fail_resp.success is False

    summary_3d = tracker.get_3d_summary()
    assert summary_3d["total_calls"] == 3
    assert summary_3d["gen_calls"] == 2
    assert summary_3d["texture_calls"] == 1
    assert summary_3d["by_model"]["hunyuan3d"]["tokens"] == 5466 + 50522

    hist = tracker.get_history(categories=["3d"])
    assert hist[0]["success"] is False
    assert hist[0]["source"] == "automate-3d"
    assert hist[1]["operation"] == "3d_texture"
    assert hist[1]["source"] == "automate-3d"
    assert hist[2]["source"] == "3d_studio"


def test_usage_routes_category_query_and_3d_endpoint(tmp_path, monkeypatch):
    tracker = _fresh_tracker(tmp_path, monkeypatch)
    tracker.log_api_call(
        provider="openai",
        model="gpt-4o",
        prompt="hi",
        response_content="hello",
        trace_id="r-chat",
        operation="chat",
        metadata={"usage": {"prompt_tokens": 50, "completion_tokens": 25, "total_tokens": 75}},
    )
    tracker.log_api_call(
        provider="local",
        model="trellis-2",
        prompt="",
        response_content="",
        trace_id="r-3d",
        operation="3d_gen",
        metadata={"usage": {"prompt_tokens": 4101, "completion_tokens": 61440, "total_tokens": 65541}, "duration_ms": 5000.0},
        source="3d_studio",
    )

    s_3d = asyncio.run(usage_routes.get_usage_summary(categories="3d"))
    assert s_3d["total_calls"] == 1
    assert s_3d["total_tokens"] == 65541

    s_chat = asyncio.run(usage_routes.get_usage_summary(categories="chat,image"))
    assert s_chat["total_calls"] == 1
    assert s_chat["total_tokens"] == 75

    s_none = asyncio.run(usage_routes.get_usage_summary(categories=""))
    assert s_none["total_calls"] == 0

    hist_3d = asyncio.run(usage_routes.get_usage_history(categories="3d"))
    assert len(hist_3d["entries"]) == 1
    assert hist_3d["entries"][0]["model"] == "trellis-2"

    ep_3d = asyncio.run(usage_routes.get_3d_usage_summary())
    assert ep_3d["total_calls"] == 1
    assert ep_3d["gen_calls"] == 1
    assert ep_3d["total_tokens"] == 65541
