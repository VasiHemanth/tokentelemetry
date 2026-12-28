"""FastAPI routes for Spend Watch (contract: GET/PUT settings, channel test,
run, findings, history). Registered by main.py on the shared app, so they sit
behind RemoteAuthMiddleware like every other route.

Validation errors are 422 with a single ``detail`` string. File IO and the
analysis run off the event loop.
"""
from __future__ import annotations

import asyncio
import threading
from typing import Any, Callable, Dict, Optional

from fastapi import APIRouter, Body, HTTPException, Query

from . import config, detectors, engine


# Serializes PUT /spend-watch/settings in this process. Each PUT reads the
# stored settings, merges a partial patch and writes the whole file back; two
# PUTs at once (the on/off switch and "Save settings", say) would otherwise
# each write the file from their own stale read and lose the other's change.
_SAVE_LOCK = threading.Lock()


def _view(settings: Dict[str, Any], channels) -> Dict[str, Any]:
    return {"settings": settings, "channels": [config.public_channel(c) for c in channels]}


def _window(value: Any) -> str:
    if value not in config.WINDOWS:
        raise HTTPException(status_code=422, detail="window must be '24h' or '7d'")
    return value


def build_router(get_deps: Callable[[], engine.Deps]) -> APIRouter:
    router = APIRouter()

    @router.get("/spend-watch/settings")
    async def get_settings():
        def load():
            return _view(config.load_settings(), config.load_channels())
        return await asyncio.to_thread(load)

    @router.put("/spend-watch/settings")
    async def put_settings(body: Any = Body(...)):
        if not isinstance(body, dict):
            raise HTTPException(status_code=422, detail="body must be an object")
        unknown = set(body) - {"settings", "channels"}
        if unknown:
            raise HTTPException(status_code=422, detail=f"unknown field: {sorted(unknown)[0]}")

        def save():
            with _SAVE_LOCK:
                return save_locked()

        def save_locked():
            settings = config.load_settings()
            channels = config.load_channels()
            if "settings" in body:
                settings = config.validate_settings_patch(body["settings"], settings)
            if "channels" in body:
                channels = config.validate_channels(body["channels"], channels)
            # Validate everything before writing anything, so a bad channel
            # cannot leave the settings half-saved.
            if "settings" in body:
                config.save_settings(settings)
            if "channels" in body:
                config.save_channels(channels)
            return _view(settings, channels)

        try:
            return await asyncio.to_thread(save)
        except config.ValidationError as e:
            raise HTTPException(status_code=422, detail=str(e))

    @router.post("/spend-watch/channels/{channel_id}/test")
    async def test_channel(channel_id: str):
        channels = await asyncio.to_thread(config.load_channels)
        channel = next((c for c in channels if c["id"] == channel_id), None)
        if channel is None:
            raise HTTPException(status_code=404, detail="no channel with that id")
        return await engine.send_test(get_deps(), channel)

    @router.post("/spend-watch/run")
    async def run(body: Optional[Any] = Body(None)):
        body = body if body is not None else {}
        if not isinstance(body, dict):
            raise HTTPException(status_code=422, detail="body must be an object")
        unknown = set(body) - {"window", "deliver"}
        if unknown:
            raise HTTPException(status_code=422, detail=f"unknown field: {sorted(unknown)[0]}")
        window = _window(body.get("window", "24h"))
        deliver = body.get("deliver", False)
        if not isinstance(deliver, bool):
            raise HTTPException(status_code=422, detail="deliver must be true or false")
        result = await engine.run(get_deps(), window=window, deliver=deliver, trigger="manual")
        return engine.public_result(result)

    @router.get("/spend-watch/findings")
    async def findings(window: str = Query("24h")):
        window = _window(window)
        deps = get_deps()
        settings = await asyncio.to_thread(config.load_settings)
        now = deps.now()
        found, totals = await engine.compute(deps, settings, window, now)
        return {"generated_at": now.isoformat(), "window": window,
                "findings": [detectors.public(f) for f in found], "totals": totals}

    @router.get("/spend-watch/history")
    async def history(limit: str = Query("20")):
        try:
            n = int(limit)
        except (TypeError, ValueError):
            raise HTTPException(status_code=422, detail="limit must be a whole number from 1 to 50")
        if not 1 <= n <= config.HISTORY_MAX:
            raise HTTPException(status_code=422, detail="limit must be a whole number from 1 to 50")
        runs = await asyncio.to_thread(config.load_history)
        return {"runs": runs[:n]}

    return router
