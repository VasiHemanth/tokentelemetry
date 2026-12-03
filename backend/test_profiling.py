"""Tests for the profiling / tracing layers in backend/profiling.py.

Covers the default-off state, ProfilingMiddleware (server-timing, ?profile=true
HTML call trees via pyinstrument and the stdlib cProfile fallback, and remote
auth ordering), the @profile_function decorator (sync + async, signature
preservation, cProfile dumps, nesting, min_ms thresholding), and trace_span
(graceful degradation plus mock tracer span creation).

Run directly:  python backend/test_profiling.py
Run via pytest: pytest backend/test_profiling.py
"""
import asyncio
import inspect
import logging
import os
import shutil
import sys
import tempfile
import time
import types

sys.path.insert(0, os.path.dirname(__file__))

import profiling  # noqa: E402
from profiling import (  # noqa: E402
    ProfilingMiddleware,
    is_cprofile_enabled,
    is_function_profiling_enabled,
    is_otel_enabled,
    is_request_profiling_enabled,
    profile_function,
    profiles_dir,
    reset_otel_for_testing,
    trace_span,
)
from main import app  # noqa: E402


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #

_SENTINEL = object()
_PROFILE_ENV_VARS = [
    "TT_PROFILE",
    "TT_PROFILE_FUNCS",
    "TT_CPROFILE",
    "TT_OTEL",
    "TT_PROFILE_MIN_MS",
    "TT_PROFILE_INTERVAL",
    "TT_PROFILE_SAVE",
    "TT_PROFILE_DIR",
    "TT_CPROFILE_TOP",
    "TT_OTEL_SERVICE_NAME",
    "TT_OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
]


def _set(name, value):
    if value is None:
        os.environ.pop(name, None)
    else:
        os.environ[name] = value


def _clear_profiling_env():
    for k in _PROFILE_ENV_VARS:
        os.environ.pop(k, None)


class _ListHandler(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records = []

    def emit(self, record):
        self.records.append(record)


def _capture():
    lg = logging.getLogger("tokentelemetry.profiling")
    lg.setLevel(logging.INFO)
    lg.propagate = False
    handler = _ListHandler()
    lg.addHandler(handler)
    return lg, handler


def _release(lg, handler):
    lg.removeHandler(handler)
    lg.propagate = True


def _messages(handler):
    return [r.getMessage() for r in handler.records]


async def _request(method, path, *, headers=None, query=b"", client=("127.0.0.1", 5555)):
    raw_headers = [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()]
    scope = {
        "type": "http",
        "http_version": "1.1",
        "method": method,
        "path": path,
        "raw_path": path.encode(),
        "query_string": query if isinstance(query, bytes) else query.encode(),
        "headers": raw_headers,
        "client": client,
        "server": ("testserver", 80),
        "scheme": "http",
    }
    status = {"code": None}
    resp_headers = []
    body_parts = []
    pending = [{"type": "http.request", "body": b"", "more_body": False}]

    async def receive():
        return pending.pop(0) if pending else {"type": "http.disconnect"}

    async def send(message):
        if message["type"] == "http.response.start":
            status["code"] = message["status"]
            resp_headers.extend(message.get("headers", []))
        elif message["type"] == "http.response.body":
            body_parts.append(message.get("body", b""))

    await app(scope, receive, send)
    hdrs = {k.decode().lower(): v.decode() for k, v in resp_headers}
    return status["code"], hdrs, b"".join(body_parts)


def _get(*args, **kwargs):
    return asyncio.run(_request(*args, **kwargs))


# --- fake pyinstrument injection -------------------------------------------

class FakeProfiler:
    instances = []

    def __init__(self, interval=0.001, async_mode="enabled"):
        self.interval = interval
        self.async_mode = async_mode
        self.started = False
        self.stopped = False
        FakeProfiler.instances.append(self)

    def start(self):
        self.started = True

    def stop(self):
        self.stopped = True

    def output_html(self):
        return "<html><body>FAKE-PYINSTRUMENT-TREE</body></html>"


def _install_fake_pyinstrument():
    mod = types.ModuleType("pyinstrument")
    mod.Profiler = FakeProfiler
    sys.modules["pyinstrument"] = mod


def _remove_fake_pyinstrument():
    sys.modules.pop("pyinstrument", None)
    FakeProfiler.instances = []


# --- fake OpenTelemetry tracer ---------------------------------------------

class _FakeSpan:
    def __init__(self):
        self.attrs = {}
        self.ended = False
        self.name = None

    def set_attribute(self, key, value):
        self.attrs[key] = value

    def end(self):
        self.ended = True


class _FakeTracer:
    def __init__(self):
        self.spans = []

    def start_span(self, name, attributes=None):
        span = _FakeSpan()
        span.name = name
        span.attrs.update(attributes or {})
        self.spans.append(span)
        return span


# --------------------------------------------------------------------------- #
# 1. Default-off state
# --------------------------------------------------------------------------- #

def test_default_flags_off():
    _clear_profiling_env()
    assert not is_request_profiling_enabled()
    assert not is_function_profiling_enabled()
    assert not is_cprofile_enabled()
    assert not is_otel_enabled()


def test_no_server_timing_when_off():
    _clear_profiling_env()
    status, hdrs, body = _get("GET", "/pricing")
    assert status == 200, status
    assert "server-timing" not in hdrs, hdrs
    assert b"updated" in body  # normal JSON response, not a profile tree


def test_profile_true_ignored_when_off():
    _clear_profiling_env()
    status, hdrs, body = _get("GET", "/pricing", query=b"profile=true")
    assert status == 200, status
    assert hdrs.get("content-type", "").startswith("application/json"), hdrs
    assert b"<pre>" not in body
    assert b"updated" in body


# --------------------------------------------------------------------------- #
# 2. ProfilingMiddleware with TT_PROFILE=1
# --------------------------------------------------------------------------- #

def test_normal_request_adds_server_timing():
    _clear_profiling_env()
    _set("TT_PROFILE", "1")
    lg, handler = _capture()
    try:
        status, hdrs, body = _get("GET", "/pricing")
        assert status == 200, status
        assert "server-timing" in hdrs, hdrs
        assert hdrs["server-timing"].startswith("app;dur="), hdrs
        assert b"updated" in body  # still the real JSON response
        assert any("[profile] GET /pricing -> 200" in m for m in _messages(handler))
    finally:
        _release(lg, handler)
        _clear_profiling_env()


def test_profile_true_returns_html_fallback():
    _clear_profiling_env()
    prev = sys.modules.get("pyinstrument", _SENTINEL)
    sys.modules["pyinstrument"] = None  # force ImportError for the stdlib cProfile fallback
    _set("TT_PROFILE", "1")
    try:
        status, hdrs, body = _get("GET", "/pricing", query=b"profile=true")
        assert status == 200, status
        assert hdrs.get("content-type", "").startswith("text/html"), hdrs
        assert "server-timing" in hdrs, hdrs
        assert b"<pre>" in body
        assert b"pip install -r backend/requirements-dev.txt" in body
        assert b"pyinstrument" in body.lower()
    finally:
        if prev is _SENTINEL:
            sys.modules.pop("pyinstrument", None)
        else:
            sys.modules["pyinstrument"] = prev
        _clear_profiling_env()


def test_profile_true_returns_pyinstrument_html():
    _clear_profiling_env()
    _set("TT_PROFILE", "1")
    _install_fake_pyinstrument()
    try:
        status, hdrs, body = _get("GET", "/pricing", query=b"profile=true")
        assert status == 200, status
        assert hdrs.get("content-type", "").startswith("text/html"), hdrs
        assert "server-timing" in hdrs, hdrs
        assert b"FAKE-PYINSTRUMENT-TREE" in body
        assert len(FakeProfiler.instances) == 1
        assert FakeProfiler.instances[0].started is True
        assert FakeProfiler.instances[0].stopped is True
    finally:
        _remove_fake_pyinstrument()
        _clear_profiling_env()


def test_remote_auth_blocks_profile_call_tree():
    _clear_profiling_env()
    _set("TT_PROFILE", "1")
    _set("TT_AUTH_TOKEN", "s3cret-token-value")
    try:
        status, hdrs, body = _get(
            "GET", "/pricing", query=b"profile=true", client=("203.0.113.7", 5555)
        )
        assert status == 401, status
        assert hdrs.get("content-type", "").startswith("application/json"), hdrs
        assert b"<pre>" not in body
        assert b"FAKE-PYINSTRUMENT-TREE" not in body
    finally:
        _set("TT_AUTH_TOKEN", None)
        _clear_profiling_env()


def test_middleware_skips_non_http_scope():
    """The fast path must pass non-http scopes through without touching profiling."""
    _clear_profiling_env()
    _set("TT_PROFILE", "1")

    async def run():
        called = {"n": 0}

        async def inner(scope, receive, send):
            called["n"] += 1
            await send({"type": "lifespan.startup.complete"})

        mw = ProfilingMiddleware(inner)
        received = []

        async def receive():
            return {"type": "lifespan.startup"}

        async def send(message):
            received.append(message)

        await mw({"type": "lifespan"}, receive, send)
        assert called["n"] == 1

    asyncio.run(run())
    _clear_profiling_env()


# --------------------------------------------------------------------------- #
# 3. @profile_function decorator
# --------------------------------------------------------------------------- #

def test_sync_wall_time_logging():
    _clear_profiling_env()
    _set("TT_PROFILE", "1")
    lg, handler = _capture()
    try:

        @profile_function
        def unit_sync_fn():
            return 42

        assert unit_sync_fn() == 42
        assert any("unit_sync_fn took" in m for m in _messages(handler))
    finally:
        _release(lg, handler)
        _clear_profiling_env()


def test_async_wall_time_logging():
    _clear_profiling_env()
    _set("TT_PROFILE", "1")
    lg, handler = _capture()
    try:

        @profile_function
        async def unit_async_fn():
            return "ok"

        assert asyncio.run(unit_async_fn()) == "ok"
        assert any("unit_async_fn took" in m for m in _messages(handler))
    finally:
        _release(lg, handler)
        _clear_profiling_env()


def test_signature_preservation_sync():
    def original(a: int, b: str = "x", *, c: float = 1.0):
        return a

    decorated = profile_function(original)
    assert str(inspect.signature(decorated)) == str(inspect.signature(original))


def test_signature_preservation_async():
    async def original(a: int, b: str = "x"):
        return a

    decorated = profile_function(original)
    assert str(inspect.signature(decorated)) == str(inspect.signature(original))
    assert inspect.iscoroutinefunction(decorated)


def test_cprofile_writes_prof_file():
    _clear_profiling_env()
    tmpdir = tempfile.mkdtemp(prefix="tt_prof_")
    _set("TT_CPROFILE", "1")
    _set("TT_PROFILE_DIR", tmpdir)
    try:

        @profile_function
        def unit_cprof_fn(n):
            return sum(range(n))

        assert unit_cprof_fn(1000) == sum(range(1000))
        files = os.listdir(tmpdir)
        profs = [f for f in files if f.startswith("unit_cprof_fn_") and f.endswith(".prof")]
        assert len(profs) == 1, files
    finally:
        _clear_profiling_env()
        shutil.rmtree(tmpdir, ignore_errors=True)


def test_cprofile_nested_no_crash():
    _clear_profiling_env()
    tmpdir = tempfile.mkdtemp(prefix="tt_prof_")
    _set("TT_CPROFILE", "1")
    _set("TT_PROFILE_DIR", tmpdir)
    try:

        @profile_function
        def unit_inner():
            return 1

        @profile_function
        def unit_outer():
            return unit_inner() + 1

        assert unit_outer() == 2
        # Only the outermost active call dumps stats; the inner call reuses it.
        profs = [f for f in os.listdir(tmpdir) if f.endswith(".prof")]
        assert len(profs) == 1, profs
    finally:
        _clear_profiling_env()
        shutil.rmtree(tmpdir, ignore_errors=True)


def test_min_ms_threshold():
    _clear_profiling_env()
    _set("TT_PROFILE", "1")
    lg, handler = _capture()
    try:

        @profile_function(min_ms=1.0)
        def unit_fast():
            return 1

        @profile_function(min_ms=1.0)
        def unit_slow():
            time.sleep(0.01)
            return 1

        unit_fast()
        unit_slow()
        messages = _messages(handler)
        assert any("unit_slow took" in m for m in messages)
        assert not any("unit_fast took" in m for m in messages)
    finally:
        _release(lg, handler)
        _clear_profiling_env()


def test_min_ms_override_zero():
    _clear_profiling_env()
    _set("TT_PROFILE", "1")
    _set("TT_PROFILE_MIN_MS", "0")
    lg, handler = _capture()
    try:

        @profile_function(min_ms=1.0)
        def unit_fast():
            return 1

        unit_fast()
        assert any("unit_fast took" in m for m in _messages(handler))
    finally:
        _release(lg, handler)
        _clear_profiling_env()


# --------------------------------------------------------------------------- #
# 4. trace_span with TT_OTEL=1
# --------------------------------------------------------------------------- #

def test_trace_span_graceful_degradation():
    reset_otel_for_testing()
    _set("TT_OTEL", "1")
    prev = sys.modules.get("opentelemetry", _SENTINEL)
    sys.modules["opentelemetry"] = None  # force ImportError to test missing-package path
    lg, handler = _capture()
    try:
        with trace_span("unit.test") as span:
            assert span is None
        with trace_span("unit.test") as span:
            assert span is None
        messages = _messages(handler)
        assert sum("opentelemetry is not installed" in m for m in messages) == 1
    finally:
        if prev is _SENTINEL:
            sys.modules.pop("opentelemetry", None)
        else:
            sys.modules["opentelemetry"] = prev
        _release(lg, handler)
        _set("TT_OTEL", None)
        reset_otel_for_testing()


def test_trace_span_mock_tracer():
    reset_otel_for_testing()
    _set("TT_OTEL", "1")
    fake = _FakeTracer()
    orig = profiling._ensure_tracer
    profiling._ensure_tracer = lambda: fake
    try:
        with trace_span("unit.test", {"code.function": "unit.test"}) as span:
            assert span is not None
        assert len(fake.spans) == 1
        s = fake.spans[0]
        assert s.name == "unit.test"
        assert s.ended is True
        assert s.attrs["code.function"] == "unit.test"
        assert s.attrs["tt.duration_ms"] >= 0.0
    finally:
        profiling._ensure_tracer = orig
        _set("TT_OTEL", None)
        reset_otel_for_testing()


def test_profiles_dir_default():
    _clear_profiling_env()
    _set("TT_PROFILE_DIR", None)
    assert profiles_dir().name == "profiles"


def test_profiles_dir_env_override():
    _set("TT_PROFILE_DIR", "/tmp/tt_custom_profiles")
    try:
        assert str(profiles_dir()) == "/tmp/tt_custom_profiles"
    finally:
        _set("TT_PROFILE_DIR", None)


# --------------------------------------------------------------------------- #

if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    failed = 0
    for t in tests:
        try:
            t()
            print(f"  PASS  {t.__name__}")
        except Exception as e:  # noqa: BLE001
            failed += 1
            print(f"  FAIL  {t.__name__}: {e}")
    _clear_profiling_env()
    _remove_fake_pyinstrument()
    print(f"\n{len(tests) - failed}/{len(tests)} passed")
    sys.exit(1 if failed else 0)
