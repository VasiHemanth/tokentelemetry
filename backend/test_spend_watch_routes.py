"""Spend Watch routes through the real ASGI app (auth middleware + CORS), with
the session source, budgets and summarizer replaced by fakes so no real agent
log is ever read and nothing leaves the machine."""
import asyncio
import json
from datetime import datetime, timedelta

import pytest

import harness_config
import main
from test_spend_watch_delivery import Recorder

LOOP = ("127.0.0.1", 5555)
REMOTE = ("203.0.113.7", 5555)
PROJ = "/Users/dev/code/payments-api"
TITLE = "Private session title"
SECRET = "whsec_route-secret-value"


@pytest.fixture
def app_env(tmp_path, monkeypatch):
    monkeypatch.setattr(harness_config, "HARNESS_DIR", tmp_path)
    monkeypatch.setenv("TOKENTELEMETRY_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("TT_AUTH_TOKEN", raising=False)
    deps = main._spend_watch_deps

    async def source(start, end):
        now = datetime.now().astimezone()
        return [{"agent": "claude", "id": "sess-1", "title": TITLE, "project": PROJ, "model": "claude-opus-4-6",
                 "provider": None, "start": None, "end": now - timedelta(hours=2), "input": 5000, "output": 900,
                 "cached": 0, "cache_creation": 0, "reasoning": 0, "cost_usd": 31.5,
                 "delegated_cost_usd": 0.0, "tool_calls": 12}]

    async def budgets(now):
        return []

    emitted = []
    monkeypatch.setattr(deps, "source", source)
    monkeypatch.setattr(deps, "budgets", budgets)
    monkeypatch.setattr(deps, "get_llm", lambda: None)
    monkeypatch.setattr(deps, "load_events", lambda a, s: None)
    monkeypatch.setattr(deps, "emit", lambda **kw: emitted.append(kw))
    return tmp_path


def call(method, path, body=None, client=LOOP, headers=None, query=b""):
    hdrs = dict(headers or {})
    payload = b""
    if body is not None:
        payload = json.dumps(body).encode()
        hdrs["Content-Type"] = "application/json"
        hdrs["Content-Length"] = str(len(payload))

    async def go():
        # Like test_remote_auth._request, but with a JSON body.
        from main import app
        scope = {"type": "http", "http_version": "1.1", "method": method, "path": path,
                 "raw_path": path.encode(), "query_string": query,
                 "headers": [(k.lower().encode(), v.encode()) for k, v in hdrs.items()],
                 "client": client, "server": ("testserver", 80), "scheme": "http"}
        out = {"status": None, "body": b""}
        pending = [{"type": "http.request", "body": payload, "more_body": False}]

        async def receive():
            return pending.pop(0) if pending else {"type": "http.disconnect"}

        async def send(msg):
            if msg["type"] == "http.response.start":
                out["status"] = msg["status"]
            elif msg["type"] == "http.response.body":
                out["body"] += msg.get("body", b"")
        await app(scope, receive, send)
        return out["status"], (json.loads(out["body"]) if out["body"] else None)

    return asyncio.run(go())


def test_settings_round_trip(app_env):
    status, data = call("GET", "/spend-watch/settings")
    assert status == 200 and data["settings"]["enabled"] is False and data["channels"] == []
    body = {"settings": {"enabled": True, "digest_time": "08:30", "digest_days": ["fri", "mon"],
                         "member_label": "Asha · Payments", "thresholds": {"spike_ratio": 3}},
            "channels": [{"kind": "webhook", "name": "Ops", "url": "https://example.com/hook/zz9876",
                          "secret": SECRET, "enabled": True}]}
    status, data = call("PUT", "/spend-watch/settings", body)
    assert status == 200, data
    assert data["settings"]["digest_days"] == ["mon", "fri"]
    assert data["settings"]["thresholds"]["spike_ratio"] == 3.0
    assert data["settings"]["thresholds"]["spike_min_usd"] == 5.0
    (ch,) = data["channels"]
    assert ch["url_masked"] == "https://example.com/…9876" and ch["has_secret"] is True
    assert "url" not in ch and "secret" not in ch
    status, again = call("GET", "/spend-watch/settings")
    assert again == data
    assert SECRET not in json.dumps(again) and "zz9876" not in json.dumps(again).replace("…9876", "")


@pytest.mark.parametrize("body,needle", [
    ({"settings": {"digest_time": "25:00"}}, "digest_time"),
    ({"settings": {"nope": 1}}, "unknown setting"),
    ({"settings": {"lookback_days": 6}}, "lookback_days"),
    ({"settings": {"lookback_days": True}}, "lookback_days"),
    ({"settings": {"narrative": "gpt"}}, "narrative"),
    ({"settings": {"digest_days": ["mon", "mon"]}}, "digest_days"),
    ({"settings": {"member_label": "x" * 81}}, "member_label"),
    ({"settings": {"thresholds": {"spike_ratio": "2"}}}, "spike_ratio"),
    ({"settings": {"thresholds": {"cache_hit_min": 1.5}}}, "cache_hit_min"),
    ({"channels": [{"kind": "slack", "name": "a", "url": "http://hooks.slack.com/x"}]}, "https"),
    ({"channels": [{"kind": "slack", "name": "a", "url": "https://x.com/a", "secret": "s"}]}, "secret"),
    ({"channels": [{"kind": "email", "name": "a", "url": "https://x.com/a"}]}, "kind"),
    ({"channels": [{"kind": "slack", "name": "a" * 61, "url": "https://x.com/a"}]}, "name"),
    ({"channels": [{"kind": "slack", "name": "a"}]}, "url is required"),
    ({"channels": [{"kind": "slack", "name": f"c{i}", "url": "https://x.com/a"} for i in range(11)]}, "at most 10"),
    ({"other": 1}, "unknown field"),
])
def test_settings_422(app_env, body, needle):
    status, data = call("PUT", "/spend-watch/settings", body)
    assert status == 422
    assert isinstance(data["detail"], str) and needle in data["detail"]
    assert not (app_env / "spend-watch.json").exists()  # nothing half-saved


def test_run_without_delivery_findings_and_history(app_env):
    status, res = call("POST", "/spend-watch/run", {"window": "7d"})
    assert status == 200
    assert set(res) == {"run_id", "generated_at", "window", "findings", "totals", "digest", "delivered"}
    assert res["window"] == "7d" and res["delivered"] == []
    (f,) = [f for f in res["findings"] if f["kind"] == "runaway_session"]
    assert f["sessions"][0]["href"] == "/sessions/sess-1?agent=claude&from=%2Fspend-watch"
    assert f["scope"]["project"] == "payments-api" and not any(k.startswith("_") for k in f)
    assert res["digest"]["narrative_source"] == "template"
    status, fd = call("GET", "/spend-watch/findings", query=b"window=24h")
    assert status == 200 and fd["totals"]["spend_usd"] == 31.5 and fd["window"] == "24h"
    status, hist = call("GET", "/spend-watch/history", query=b"limit=5")
    assert hist["runs"][0]["trigger"] == "manual" and hist["runs"][0]["findings_count"] == len(res["findings"])
    assert call("POST", "/spend-watch/run", {"window": "30d"})[0] == 422
    assert call("POST", "/spend-watch/run", {"deliver": "yes"})[0] == 422
    assert call("GET", "/spend-watch/findings", query=b"window=1h")[0] == 422
    assert call("GET", "/spend-watch/history", query=b"limit=0")[0] == 422


def test_channel_test_and_delivery_to_local_receiver(app_env):
    with Recorder() as rec:
        status, data = call("PUT", "/spend-watch/settings", {
            "channels": [{"kind": "webhook", "name": "Local", "url": rec.url, "secret": SECRET, "enabled": True}]})
        cid = data["channels"][0]["id"]
        # Off: "Send test" is an explicit action on one channel, so it is sent...
        status, res = call("POST", f"/spend-watch/channels/{cid}/test")
        assert status == 200 and res == {"ok": True, "status": 200, "error": None}
        assert len(rec.requests) == 1
        # ...but a run with deliver:true still sends nothing while off.
        status, run = call("POST", "/spend-watch/run", {"deliver": True})
        assert run["delivered"] == [{"channel_id": cid, "ok": False, "error": "Spend Watch is off; nothing was sent."}]
        assert len(rec.requests) == 1
        call("PUT", "/spend-watch/settings", {"settings": {"enabled": True, "include_project_names": False}})
        status, run = call("POST", "/spend-watch/run", {"deliver": True})
        assert run["delivered"] == [{"channel_id": cid, "ok": True, "error": None}]
        assert call("POST", "/spend-watch/channels/nope/test")[0] == 404
    assert len(rec.requests) == 2
    test_body, digest_body = (r["body"].decode() for r in rec.requests)
    test_msg = json.loads(test_body)
    assert test_msg["event"] == "spend_watch.test"
    assert test_msg["findings"] == [] and test_msg["totals"] is None
    for bad in ("/Users/dev", "payments-api", TITLE, SECRET, "sess-1", rec.url):
        assert bad not in test_body
    digest = json.loads(digest_body)
    assert digest["event"] == "spend_watch.digest" and digest["findings"]
    for bad in ("/Users/dev", "payments-api", TITLE, SECRET, "sess-1"):
        assert bad not in digest_body
    assert rec.requests[1]["headers"]["x-tt-signature"].startswith("sha256=")


ROUTES = [
    ("GET", "/spend-watch/settings"), ("PUT", "/spend-watch/settings"),
    ("POST", "/spend-watch/channels/x/test"), ("POST", "/spend-watch/run"),
    ("GET", "/spend-watch/findings"), ("GET", "/spend-watch/history"),
]


@pytest.mark.parametrize("method,path", ROUTES)
def test_remote_auth_gates_spend_watch_routes(app_env, monkeypatch, method, path):
    monkeypatch.setenv("TT_AUTH_TOKEN", "tok-123")
    status, _ = call(method, path, {} if method != "GET" else None, client=REMOTE)
    assert status == 401
    status, _ = call(method, path, {"settings": {}} if method == "PUT" else ({} if method != "GET" else None),
                     client=REMOTE, headers={"Authorization": "Bearer tok-123"})
    assert status in (200, 404)  # 404: the channel id does not exist, but the gate let it through
    status, _ = call("GET", "/spend-watch/settings", client=LOOP)
    assert status == 200


def test_concurrent_settings_puts_do_not_lose_an_update(app_env, monkeypatch):
    """The on/off switch and "Save settings" are separate PUTs; run together,
    each must see the other's write (in-process lock around read-merge-write)."""
    import time
    from spend_watch import config as sw_config
    real_load = sw_config.load_settings

    def slow_load():
        out = real_load()
        time.sleep(0.2)  # widen the read-modify-write window
        return out
    monkeypatch.setattr(sw_config, "load_settings", slow_load)

    async def both():
        loop = asyncio.get_running_loop()
        return await asyncio.gather(
            loop.run_in_executor(None, call, "PUT", "/spend-watch/settings", {"settings": {"enabled": True}}),
            loop.run_in_executor(None, call, "PUT", "/spend-watch/settings", {"settings": {"member_label": "Asha"}}),
        )
    results = asyncio.run(both())
    assert [r[0] for r in results] == [200, 200]
    stored = json.loads((app_env / "spend-watch.json").read_text())
    assert stored["enabled"] is True and stored["member_label"] == "Asha"
