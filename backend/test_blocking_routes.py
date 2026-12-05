import asyncio
from threading import Event

import pytest

import main
import power_meter
from test_remote_auth import _request


@pytest.mark.parametrize(
    ("method", "path", "target", "attribute", "result"),
    [
        ("GET", "/version", main, "_local_commit", None),
        ("GET", "/agents/panels", main.harness_panels, "panel_summary", {}),
        ("GET", "/agents/codex/panel", main.harness_panels, "build_panel", {}),
        ("GET", "/config/power/meter", power_meter, "read_power_watts", None),
        ("POST", "/sessions/fixture/summary", main, "get_summarizer", None),
    ],
)
def test_api_responds_during_blocking_route_work(
    monkeypatch, method, path, target, attribute, result
):
    monkeypatch.setattr(power_meter, "capability", lambda: {})
    monkeypatch.setattr(main, "_load_session_detail", lambda *_: [{"type": "user"}])

    async def session_meta(*_):
        return {"agent": "claude"}

    monkeypatch.setattr(main, "_session_meta", session_meta)
    monkeypatch.setattr(main._summaries, "get_cached", lambda _: None)
    monkeypatch.setattr(main._summaries, "load_config", lambda: {"enabled": True, "backend": "fixture"})
    monkeypatch.setattr(main._summaries, "store", lambda *_: {})
    monkeypatch.setattr(main._telemetry, "emit", lambda *_: None)

    async def check():
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()

        def blocking_call(*_, **__):
            loop.call_soon_threadsafe(started.set)
            assert release.wait(timeout=5), "API did not respond while the route was busy"
            return result

        monkeypatch.setattr(target, attribute, blocking_call)
        client = ("127.0.0.1", 12345)
        request = asyncio.create_task(_request(method, path, query=b"agent=claude", client=client))
        try:
            await asyncio.wait_for(started.wait(), timeout=5)
            status, _, _ = await _request("GET", "/", client=client)
            assert status == 200
        finally:
            release.set()
            status, _, _ = await request
        assert status == 200

    asyncio.run(check())
