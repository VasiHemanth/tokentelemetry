"""Spend Watch delivery: payload privacy for every format, signing, URL rules,
retries/redirects against a local recording server, and secret handling."""
import copy
import hashlib
import hmac
import json
import logging
import os
import threading
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

import harness_config
from spend_watch import config, delivery, detectors

NOW = datetime(2026, 12, 10, 12, 0, tzinfo=timezone(timedelta(hours=5, minutes=30)))
PROJ = "/Users/dev/code/secret-proj"
WIN_PROJ = "C:/Users/dev/Documents/other-proj"
TITLE = "TOP SECRET session title about the merger"
EXPLANATION = "It reran the failing test in C:/Users/dev/app/tests/test_x.py about the merger."
SECRET = "whsec_do-not-leak-0123456789"


class Recorder:
    """A tiny HTTP server on 127.0.0.1 that records every request and answers
    with the next status in ``statuses`` (the last one repeats)."""

    def __init__(self, statuses=(200,), headers=None):
        self.requests = []
        self.statuses = list(statuses)
        self.headers = headers or {}
        rec = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                rec.requests.append({"path": self.path,
                                     "headers": {k.lower(): v for k, v in self.headers.items()},
                                     "body": self.rfile.read(n)})
                status = rec.statuses.pop(0) if len(rec.statuses) > 1 else rec.statuses[0]
                self.send_response(status)
                for k, v in rec.headers.get(status, {}).items():
                    self.send_header(k, v)
                body = b"ok" if status < 300 else b"no_service"
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/hook/abcd1234"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *a):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def sw_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(harness_config, "HARNESS_DIR", tmp_path)
    monkeypatch.setenv("TOKENTELEMETRY_DATA_DIR", str(tmp_path))
    return tmp_path


def _settings(**kw):
    s = copy.deepcopy(config.DEFAULT_SETTINGS)
    s.update(kw)
    return s


def _findings():
    rows = []
    for i, proj in enumerate((PROJ, WIN_PROJ)):
        rows.append({
            "agent": "claude", "id": f"/Users/dev/.claude/projects/x/s{i}.jsonl", "title": TITLE,
            "project": proj, "model": "/Users/dev/models/llama-70b.gguf", "provider": None, "start": None,
            "end": NOW - timedelta(hours=1), "input": 1000, "output": 100, "cached": 0, "cache_creation": 0,
            "reasoning": 9000, "cost_usd": 25.0, "delegated_cost_usd": 0.0, "tool_calls": 3,
        })
    found, totals = detectors.analyze(rows, _settings(), NOW, "24h", [], lambda *a, **k: 0.01)
    for f in found:
        f["explanation"] = EXPLANATION
        f["explanation_source"] = "summarizer"
    return found, totals


def _all_payloads(settings):
    found, totals = _findings()
    ext = [delivery.external_finding(f, settings) for f in found]
    title = delivery.digest_title(settings, "24h")
    text = delivery.digest_text(title, "A narrative.", totals, ext)
    out = {}
    for kind in config.CHANNEL_KINDS:
        out[kind] = json.dumps(delivery.build_payload(
            kind, event=delivery.EVENT_DIGEST, generated_at=NOW.isoformat(), settings=settings, window="24h",
            title=title, narrative="A narrative.", narrative_source="template", totals=totals, ext=ext,
            text=text))
    return out, found


FORBIDDEN = ("/Users/dev", "C:/Users", "\\Users", ".jsonl", "models/llama", TITLE, "merger", SECRET, "test_x.py")


@pytest.mark.parametrize("include_names", [True, False])
def test_payloads_never_carry_paths_titles_prompt_text_or_secrets(include_names):
    settings = _settings(include_project_names=include_names, share_explanations=False)
    payloads, found = _all_payloads(settings)
    assert len(found) >= 2
    for kind, body in payloads.items():
        for bad in FORBIDDEN:
            assert bad not in body, (kind, bad)
        assert ("secret-proj" in body) == include_names, kind
        assert ("other-proj" in body) == include_names, kind
        assert "Likely cause" not in body and '"explanation"' not in body


def test_explanations_only_when_shared_and_still_path_free():
    settings = _settings(share_explanations=True)
    payloads, _ = _all_payloads(settings)
    for kind, body in payloads.items():
        assert "It reran the failing test in [path]" in body, kind
        assert "test_x.py" not in body and "C:/Users" not in body


def test_payload_shapes():
    payloads, _ = _all_payloads(_settings(member_label="Asha · Payments"))
    slack = json.loads(payloads["slack"])
    assert slack["blocks"][0]["type"] == "header" and slack["text"]
    teams = json.loads(payloads["teams"])
    att = teams["attachments"][0]
    assert teams["type"] == "message"
    assert att["contentType"] == "application/vnd.microsoft.card.adaptive"
    assert att["content"]["version"] == "1.4" and att["content"]["type"] == "AdaptiveCard"
    hook = json.loads(payloads["webhook"])
    assert set(hook) >= {"event", "generated_at", "member_label", "window", "findings", "text"}
    assert hook["event"] == "spend_watch.digest" and hook["member_label"] == "Asha · Payments"
    assert all(set(f["sessions"][0]) == {"agent", "cost_usd"} for f in hook["findings"] if f["sessions"])


def test_slack_text_is_escaped():
    s = delivery.slack_payload("t", "<!channel> & <https://x|y>", None, [], "<!here>")
    assert "<!channel>" not in json.dumps(s) and "&lt;!channel&gt;" in json.dumps(s)


# ------------------------------------------------------------------- signing
def test_signature_over_timestamp_and_body():
    body = b'{"a":1}'
    expected = hmac.new(b"k", b"1700000000." + body, hashlib.sha256).hexdigest()
    assert delivery.sign("k", "1700000000", body) == "sha256=" + expected


def test_webhook_send_signs_and_slack_does_not():
    with Recorder() as rec:
        ch = {"id": "c1", "kind": "webhook", "url": rec.url, "secret": SECRET, "enabled": True}
        assert delivery.send(ch, {"event": "x"}, now=lambda: 1700000000.0) == (True, 200, None)
        req = rec.requests[0]
        ts = req["headers"]["x-tt-timestamp"]
        assert ts == "1700000000"
        assert req["headers"]["x-tt-signature"] == delivery.sign(SECRET, ts, req["body"])
        assert SECRET.encode() not in req["body"]
        delivery.send({**ch, "kind": "slack", "secret": ""}, {"text": "x"})
        assert "x-tt-signature" not in rec.requests[1]["headers"]


# ------------------------------------------------------------ retries etc.
def test_retries_on_5xx_and_429_then_succeeds():
    sleeps = []
    with Recorder(statuses=(503, 429, 200)) as rec:
        ok = delivery.send({"id": "c", "kind": "slack", "url": rec.url}, {"text": "x"}, sleep=sleeps.append)
    assert ok == (True, 200, None)
    assert len(rec.requests) == 3 and len(sleeps) == 2


def test_gives_up_after_two_retries_and_does_not_retry_4xx():
    with Recorder(statuses=(500,)) as rec:
        ok, status, err = delivery.send({"id": "c", "kind": "slack", "url": rec.url}, {}, sleep=lambda s: None)
    assert (ok, status, err) == (False, 500, "HTTP 500: no_service")
    assert len(rec.requests) == 3
    with Recorder(statuses=(404,)) as rec:
        assert delivery.send({"id": "c", "kind": "slack", "url": rec.url}, {}, sleep=lambda s: None)[0] is False
    assert len(rec.requests) == 1


def test_redirects_are_not_followed():
    with Recorder() as target, Recorder(statuses=(302,), headers={302: {"Location": "TARGET"}}) as rec:
        rec.headers[302]["Location"] = target.url
        ok, status, err = delivery.send({"id": "c", "kind": "slack", "url": rec.url}, {})
    assert (ok, status) == (False, 302) and "redirect" in err
    assert target.requests == []


def test_connection_failure_is_a_short_phrase():
    ok, status, err = delivery.send({"id": "c", "kind": "slack", "url": "http://127.0.0.1:9/x"}, {})
    assert ok is False and err in ("could not connect", f"timed out after {delivery.TIMEOUT_S} s")
    assert "127.0.0.1" not in err


# --------------------------------------------------------------- URL rules
@pytest.mark.parametrize("url", [
    "https://hooks.slack.com/services/T0/B0/XYZ",
    "https://example.webhook.office.com/workflows/abc",
    "http://127.0.0.1:8080/hook",
    "http://localhost/hook",
    "http://[::1]:9000/hook",
])
def test_valid_urls(url):
    assert config.validate_url(url) == url


@pytest.mark.parametrize("url", [
    "http://hooks.slack.com/services/x",       # plain http to a remote host
    "ftp://example.com/x",
    "https://user:pw@example.com/x",
    "https://exa mple.com/x",
    "https:///nohost",
    "javascript:alert(1)",
    # Plain http to hosts that only look local.
    "http://localhost.evil.com/x",
    "http://127.0.0.1.nip.io/x",
    "http://2130706433/x",                      # decimal 127.0.0.1
    "http://127.1/x",
    "http://0.0.0.0/x",
    "http://localhost:99999/x",                 # bad port
    "https://example.com/" + "a" * 2100,
    "",
    None,
    42,
])
def test_invalid_urls(url):
    with pytest.raises(config.ValidationError):
        config.validate_url(url)


def test_mask_url():
    assert config.mask_url("https://hooks.slack.com/services/T0/B0/XYZ1234") == "https://hooks.slack.com/…1234"


# ---------------------------------------------------- secrets on disk / logs
def test_channels_saved_separately_masked_and_private(sw_dir):
    chans = config.validate_channels(
        [{"kind": "webhook", "name": "Ops", "url": "https://example.com/hook/abcd9876", "secret": SECRET,
          "enabled": True}], [])
    config.save_channels(chans)
    config.save_settings(config.DEFAULT_SETTINGS)
    assert SECRET not in (sw_dir / "spend-watch.json").read_text()
    pub = config.public_channel(config.load_channels()[0])
    assert pub == {"id": chans[0]["id"], "kind": "webhook", "name": "Ops",
                   "url_masked": "https://example.com/…9876", "has_secret": True, "enabled": True}
    if os.name != "nt":
        assert (sw_dir / "spend-watch-channels.json").stat().st_mode & 0o777 == 0o600
    # Omitted url/secret keep the stored values; "" removes the secret.
    kept = config.validate_channels([{"id": chans[0]["id"], "kind": "webhook", "name": "Ops 2", "enabled": False}], chans)
    assert kept[0]["url"] == chans[0]["url"] and kept[0]["secret"] == SECRET
    cleared = config.validate_channels([{"id": chans[0]["id"], "kind": "webhook", "name": "Ops", "secret": ""}], chans)
    assert cleared[0]["secret"] == ""


def test_urls_and_secrets_never_reach_the_log(sw_dir, caplog):
    import asyncio
    from spend_watch import engine

    caplog.set_level(logging.DEBUG)
    config.save_settings({**config.DEFAULT_SETTINGS, "enabled": True})
    found, totals = _findings()
    with Recorder(statuses=(500,)) as rec:
        ch = {"id": "c1", "kind": "webhook", "name": "x", "url": rec.url, "secret": SECRET, "enabled": True}
        deps = engine.Deps(source=None, send=lambda c, p: delivery.send(c, p, sleep=lambda s: None))
        res = asyncio.run(engine.deliver_all(
            deps, config.load_settings(), [ch], event="spend_watch.digest", window="24h",
            generated_at=NOW.isoformat(), title="t", narrative_text=None, narrative_source=None,
            totals=totals, ext=[], text="t"))
        assert res == [{"channel_id": "c1", "ok": False, "error": "HTTP 500: no_service"}]
        asyncio.run(engine.send_test(deps, ch))
    assert "delivery to channel c1 failed" in caplog.text
    for bad in (rec.url, "127.0.0.1", "abcd1234", SECRET):
        assert bad not in caplog.text


@pytest.mark.parametrize("project,model,base", [
    ("C:\\Users\\Jane Doe\\code\\pay api", "C:\\Users\\Jane Doe\\models\\my llama.gguf", "pay api"),
    ("\\\\fileserver\\share\\team\\ledger", "\\\\fileserver\\models\\q4 model.gguf", "ledger"),
    ("~/code/ledger", "~/models/local model.gguf", "ledger"),
    ("/home/jane doe/src/ledger", "/home/jane doe/models/x y.gguf", "ledger"),
])
def test_paths_with_spaces_unc_and_home_never_reach_any_payload(project, model, base):
    # A spike, a runaway and a reasoning finding all name the project and model.
    rows = [{"agent": "claude", "id": f"b{i}", "title": TITLE, "project": project, "model": model,
             "provider": None, "start": None, "end": NOW - timedelta(days=1, hours=12 + 24 * i),
             "input": 10, "output": 10, "cached": 0, "cache_creation": 0, "reasoning": 0,
             "cost_usd": 1.0, "delegated_cost_usd": 0.0, "tool_calls": None} for i in range(14)]
    rows.append({**rows[0], "id": "w", "end": NOW - timedelta(hours=1), "cost_usd": 25.0,
                 "reasoning": 9000, "output": 100})
    found, totals = detectors.analyze(rows, _settings(), NOW, "24h", [], lambda *a, **k: 0.01)
    assert {f["kind"] for f in found} >= {"spend_spike", "runaway_session", "reasoning_waste"}
    settings = _settings(include_project_names=True, share_explanations=True)
    ext = [delivery.external_finding(f, settings) for f in found]
    title = delivery.digest_title(settings, "24h")
    text = delivery.digest_text(title, None, totals, ext)
    for kind in config.CHANNEL_KINDS:
        body = json.dumps(delivery.build_payload(
            kind, event=delivery.EVENT_DIGEST, generated_at=NOW.isoformat(), settings=settings, window="24h",
            title=title, narrative=None, narrative_source="template", totals=totals, ext=ext, text=text),
            ensure_ascii=False)
        for bad in ("Jane", "Doe", "jane", "fileserver", "share", "models", "code", "src", "~", "home"):
            assert bad not in body, (kind, bad)
        assert base in body
    # The narrative model sees the same channel-safe labels.
    assert "Doe" not in json.dumps(delivery.metrics_only(ext))
