import asyncio
import json
from threading import Event

import pytest

import main
from test_remote_auth import _request


@pytest.mark.parametrize(
    ("method", "path", "expected_status", "expected_body"),
    [
        ("GET", "/sessions/fixture", 200, []),
        ("POST", "/sessions/fixture/summary", 422, {"detail": "no trace content to summarize"}),
    ],
)
def test_api_responds_while_trace_loads(
    monkeypatch, tmp_path, method, path, expected_status, expected_body
):
    transcript = tmp_path / "projects" / "fixture.jsonl"
    transcript.parent.mkdir()
    transcript.touch()
    monkeypatch.setattr(main, "CLAUDE_DIR", tmp_path)

    async def check():
        loop = asyncio.get_running_loop()
        parsing_started = asyncio.Event()
        release_parser = Event()

        def parse(_path):
            loop.call_soon_threadsafe(parsing_started.set)
            assert release_parser.wait(timeout=5), "API did not respond during trace loading"
            return []

        monkeypatch.setattr(main, "_parse_session_jsonl_cached", parse)
        client = ("127.0.0.1", 12345)
        trace_request = asyncio.create_task(
            _request(method, path, query=b"agent=claude", client=client)
        )
        try:
            await asyncio.wait_for(parsing_started.wait(), timeout=5)
            status, _, _ = await _request("GET", "/", client=client)
            assert status == 200
        finally:
            release_parser.set()
            status, _, body = await trace_request

        assert status == expected_status
        assert json.loads(body) == expected_body

    asyncio.run(check())
