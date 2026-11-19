"""
Aethvion Suite - Usage Routes
API endpoints for the Usage Dashboard
"""

from fastapi import APIRouter, HTTPException
from typing import Optional

from core.utils import get_logger

from datetime import datetime
from core.utils import get_logger

logger = get_logger(__name__)

router = APIRouter(prefix="/api/usage", tags=["usage"])


def parse_dates(start: Optional[str], end: Optional[str]):
    """Parse ISO date strings into datetime objects."""
    start_dt = None
    end_dt = None
    try:
        if start:
            # Handle YYYY-MM-DD or ISO
            if len(start) == 10:
                start_dt = datetime.fromisoformat(start)
            else:
                start_dt = datetime.fromisoformat(start.replace("Z", ""))
        if end:
            if len(end) == 10:
                end_dt = datetime.fromisoformat(end).replace(hour=23, minute=59, second=59)
            else:
                end_dt = datetime.fromisoformat(end.replace("Z", ""))
    except Exception as e:
        logger.warning(f"Failed to parse dates: {e}")
    
    return start_dt, end_dt


def parse_categories(categories: Optional[str]) -> Optional[list[str]]:
    """Parse comma-separated category filter string (None = include all)."""
    if categories is None:
        return None
    return [c.strip().lower() for c in categories.split(",") if c.strip()]


@router.get("/summary")
async def get_usage_summary(
    start: Optional[str] = None, 
    end: Optional[str] = None,
    local: bool = True,
    api: bool = True,
    categories: Optional[str] = None,
):
    """Get aggregated usage statistics."""
    try:
        from core.workspace.usage_tracker import get_usage_tracker
        tracker = get_usage_tracker()
        s, e = parse_dates(start, end)
        return tracker.get_summary(
            start_date=s,
            end_date=e,
            show_local=local,
            show_api=api,
            categories=parse_categories(categories),
        )
    except Exception as e:
        logger.error(f"Failed to get usage summary: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/embedding")
async def get_embedding_summary(
    start: Optional[str] = None,
    end:   Optional[str] = None,
):
    """Get aggregated embedding cost statistics (operation == 'embedding')."""
    try:
        from core.workspace.usage_tracker import get_usage_tracker
        tracker = get_usage_tracker()
        s, e = parse_dates(start, end)
        return tracker.get_embedding_summary(start_date=s, end_date=e)
    except Exception as e:
        logger.error(f"Failed to get embedding summary: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/3d")
async def get_3d_usage_summary(
    start: Optional[str] = None,
    end:   Optional[str] = None,
    local: bool = True,
    api:   bool = True,
):
    """Get aggregated 3D model generation & texturing token statistics."""
    try:
        from core.workspace.usage_tracker import get_usage_tracker
        tracker = get_usage_tracker()
        s, e = parse_dates(start, end)
        return tracker.get_3d_summary(start_date=s, end_date=e, show_local=local, show_api=api)
    except Exception as e:
        logger.error(f"Failed to get 3D usage summary: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/history")
async def get_usage_history(
    limit: int = 100, 
    start: Optional[str] = None, 
    end: Optional[str] = None,
    local: bool = True,
    api: bool = True,
    categories: Optional[str] = None,
):
    """Get recent usage entries."""
    try:
        from core.workspace.usage_tracker import get_usage_tracker
        tracker = get_usage_tracker()
        s, e = parse_dates(start, end)
        return {
            "entries": tracker.get_history(
                limit=limit,
                start_date=s,
                end_date=e,
                show_local=local,
                show_api=api,
                categories=parse_categories(categories),
            )
        }
    except Exception as e:
        logger.error(f"Failed to get usage history: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/hourly")
async def get_hourly_breakdown(
    hours: int = 24, 
    start: Optional[str] = None, 
    end: Optional[str] = None,
    local: bool = True,
    api: bool = True,
    categories: Optional[str] = None,
):
    """Get hourly token/call breakdown for charts."""
    try:
        from core.workspace.usage_tracker import get_usage_tracker
        tracker = get_usage_tracker()
        s, e = parse_dates(start, end)
        return {
            "hours": tracker.get_hourly_breakdown(
                hours=hours,
                start_date=s,
                end_date=e,
                show_local=local,
                show_api=api,
                categories=parse_categories(categories),
            )
        }
    except Exception as e:
        logger.error(f"Failed to get hourly breakdown: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/cost-by-model")
async def get_cost_by_model(
    start: Optional[str] = None, 
    end: Optional[str] = None,
    local: bool = True,
    api: bool = True,
    categories: Optional[str] = None,
):
    """Get cost breakdown by model for chart data."""
    try:
        from core.workspace.usage_tracker import get_usage_tracker
        tracker = get_usage_tracker()
        s, e = parse_dates(start, end)
        return tracker.get_cost_by_model(
            start_date=s,
            end_date=e,
            show_local=local,
            show_api=api,
            categories=parse_categories(categories),
        )
    except Exception as e:
        logger.error(f"Failed to get cost by model: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/tokens-by-model")
async def get_tokens_by_model(
    start: Optional[str] = None, 
    end: Optional[str] = None,
    local: bool = True,
    api: bool = True,
    categories: Optional[str] = None,
):
    """Get token breakdown by model for chart data."""
    try:
        from core.workspace.usage_tracker import get_usage_tracker
        tracker = get_usage_tracker()
        s, e = parse_dates(start, end)
        return tracker.get_tokens_by_model(
            start_date=s,
            end_date=e,
            show_local=local,
            show_api=api,
            categories=parse_categories(categories),
        )
    except Exception as e:
        logger.error(f"Failed to get tokens by model: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/daily")
async def get_daily_breakdown(
    days: int = 90,
    start: Optional[str] = None,
    end: Optional[str] = None,
    local: bool = True,
    api: bool = True,
    categories: Optional[str] = None,
):
    """Get cost/tokens/calls grouped by calendar day (for heatmap + daily bar chart)."""
    try:
        from core.workspace.usage_tracker import get_usage_tracker
        tracker = get_usage_tracker()
        s, e = parse_dates(start, end)
        return {
            "days": tracker.get_daily_breakdown(
                days=days,
                start_date=s,
                end_date=e,
                show_local=local,
                show_api=api,
                categories=parse_categories(categories),
            )
        }
    except Exception as e:
        logger.error(f"Failed to get daily breakdown: {e}")
        raise HTTPException(status_code=500, detail=str(e))

