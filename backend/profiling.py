"""Profiling, function tracing, and OpenTelemetry instrumentation.

Every layer here is OFF by default and stays off unless an environment flag is
set at runtime. This module imports no third-party package at module import
time, so the default startup path is unchanged. Optional packages (pyinstrument,
opentelemetry) are imported lazily inside the functions that need them, and
their absence degrades gracefully.

Environment flags (read dynamically at runtime, never cached at import time):

    TT_PROFILE                        request + function wall-time profiling
    TT_PROFILE_FUNCS                  function wall-time profiling only
    TT_CPROFILE                       cProfile .prof dumps for decorated functions
    TT_OTEL                           OpenTelemetry tracing (trace_span)
    TT_PROFILE_MIN_MS                 wall-time threshold below which calls are not logged
    TT_PROFILE_INTERVAL               pyinstrument sampling interval (seconds, default 0.001)
    TT_PROFILE_SAVE                   write request HTML profiles to the profiles dir
    TT_PROFILE_DIR                    where .prof / .html artifacts are written
    TT_CPROFILE_TOP                   how many cumulative-sorted functions to log
    TT_OTEL_SERVICE_NAME              resource service.name for traces
    TT_OTEL_EXPORTER_OTLP_ENDPOINT    OTLP collector URL (or OTEL_EXPORTER_OTLP_ENDPOINT)
"""

import contextlib
import cProfile
import functools
import html as _html
import inspect
import io
import logging
import os
import pstats
import re
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs

__all__ = [
    "ProfilingMiddleware",
    "profile_function",
    "trace_span",
    "reset_otel_for_testing",
    "is_request_profiling_enabled",
    "is_function_profiling_enabled",
    "is_cprofile_enabled",
    "is_otel_enabled",
    "profiles_dir",
]

logger = logging.getLogger("tokentelemetry.profiling")
if not logger.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(message)s"))
    logger.addHandler(_handler)
logger.setLevel(logging.INFO)

_TRUTHY = ("1", "true", "yes", "on")


def _env_flag(name: str) -> bool:
    """True when the named env var holds a truthy value (case-insensitive)."""
    return os.environ.get(name, "").strip().lower() in _TRUTHY


def is_request_profiling_enabled() -> bool:
    return _env_flag("TT_PROFILE")


def is_function_profiling_enabled() -> bool:
    return (
        _env_flag("TT_PROFILE")
        or _env_flag("TT_PROFILE_FUNCS")
        or _env_flag("TT_CPROFILE")
    )


def is_cprofile_enabled() -> bool:
    return _env_flag("TT_CPROFILE")


def is_otel_enabled() -> bool:
    return _env_flag("TT_OTEL")


def profiles_dir() -> Path:
    """Directory for profile artifacts. Only created when a file is saved."""
    return Path(
        os.environ.get("TT_PROFILE_DIR", "").strip()
        or (Path(__file__).resolve().parent.parent / "profiles")
    )


# --------------------------------------------------------------------------- #
# Layer 3: OpenTelemetry tracing (trace_span)
# --------------------------------------------------------------------------- #

_otel_state = {
    "provider": None,
    "tracer": None,
    "warned": False,
    "lock": threading.Lock(),
}


def reset_otel_for_testing() -> None:
    """Tear down lazy OTel state so tests start from a clean slate."""
    with _otel_state["lock"]:
        _otel_state["provider"] = None
        _otel_state["tracer"] = None
        _otel_state["warned"] = False


def _ensure_tracer():
    """Build the TracerProvider once and return a tracer, or None if the
    opentelemetry package is unavailable (warns once)."""
    if _otel_state["tracer"] is not None:
        return _otel_state["tracer"]
    if _otel_state["warned"]:
        return None
    with _otel_state["lock"]:
        if _otel_state["tracer"] is not None:
            return _otel_state["tracer"]
        if _otel_state["warned"]:
            return None
        try:
            from opentelemetry import trace as otel_trace
            from opentelemetry.sdk.resources import Resource
            from opentelemetry.sdk.trace import TracerProvider
            from opentelemetry.sdk.trace.export import (
                BatchSpanProcessor,
                ConsoleSpanExporter,
                SimpleSpanProcessor,
            )
        except ImportError:
            _otel_state["warned"] = True
            logger.warning(
                "opentelemetry is not installed; tracing is a no-op. Install it "
                "with: pip install opentelemetry-sdk opentelemetry-exporter-otlp-proto-http"
            )
            return None

        provider = TracerProvider(
            resource=Resource.create(
                {
                    "service.name": os.environ.get(
                        "TT_OTEL_SERVICE_NAME", "tokentelemetry-backend"
                    )
                }
            )
        )
        endpoint = os.environ.get("TT_OTEL_EXPORTER_OTLP_ENDPOINT") or os.environ.get(
            "OTEL_EXPORTER_OTLP_ENDPOINT"
        )
        if endpoint:
            try:
                from opentelemetry.exporter.otlp.proto.http.trace_exporter import (
                    OTLPSpanExporter,
                )

                exporter = OTLPSpanExporter(endpoint=endpoint)
                processor = BatchSpanProcessor(exporter)
            except ImportError:
                logger.warning(
                    "OTLP exporter package missing; falling back to the console exporter"
                )
                exporter = ConsoleSpanExporter()
                processor = SimpleSpanProcessor(exporter)
        else:
            exporter = ConsoleSpanExporter()
            processor = SimpleSpanProcessor(exporter)

        provider.add_span_processor(processor)
        otel_trace.set_tracer_provider(provider)
        tracer = provider.get_tracer("tokentelemetry.profiling")
        _otel_state["provider"] = provider
        _otel_state["tracer"] = tracer
        return tracer


@contextlib.contextmanager
def trace_span(name, attributes=None):
    """Context manager recording an OTel span while TT_OTEL is set.

    Yields the span (or None). Records tt.duration_ms before ending the span.
    A no-op when tracing is disabled or opentelemetry is unavailable.
    """
    if not is_otel_enabled():
        yield None
        return
    tracer = _ensure_tracer()
    if tracer is None:
        yield None
        return
    start = time.perf_counter()
    if hasattr(tracer, "start_as_current_span"):
        with tracer.start_as_current_span(name, attributes=attributes or {}) as span:
            try:
                yield span
            finally:
                if span is not None:
                    span.set_attribute(
                        "tt.duration_ms", (time.perf_counter() - start) * 1000.0
                    )
    else:
        span = tracer.start_span(name, attributes=attributes or {})
        try:
            yield span
        finally:
            span.set_attribute("tt.duration_ms", (time.perf_counter() - start) * 1000.0)
            span.end()


# --------------------------------------------------------------------------- #
# Layer 2a: ProfilingMiddleware (pure ASGI)
# --------------------------------------------------------------------------- #

_pyinstrument_warned = False
_pyinstrument_warn_lock = threading.Lock()


def _warn_pyinstrument_once() -> None:
    global _pyinstrument_warned
    if _pyinstrument_warned:
        return
    with _pyinstrument_warn_lock:
        if _pyinstrument_warned:
            return
        _pyinstrument_warned = True
        logger.warning(
            "pyinstrument is not installed; falling back to stdlib cProfile. "
            "Install it with: pip install -r backend/requirements-dev.txt"
        )


def _query_flag(query_string: bytes, name: str) -> bool:
    """True when any `name` query param holds a truthy value (case-insensitive)."""
    try:
        qs = parse_qs(query_string.decode("latin-1", errors="replace"))
    except Exception:
        return False
    values = qs.get(name) or []
    return any(v.strip().lower() in _TRUTHY for v in values)


async def _swallow_send(message) -> None:
    """Discard a downstream response message when we return our own HTML."""
    return


def _cprofile_call_tree_html(cprof: cProfile.Profile, method: str, path: str) -> str:
    stream = io.StringIO()
    stats = pstats.Stats(cprof, stream=stream)
    stats.sort_stats("cumulative")
    stats.print_stats()
    tree = _html.escape(stream.getvalue())
    return (
        "<!doctype html><html><head><meta charset='utf-8'>"
        "<title>Profile: {m} {p}</title></head><body>"
        "<h1>Profile: {m} {p}</h1>"
        "<p>pyinstrument is not installed. Install optional extras to get a "
        "flamegraph: <code>pip install -r backend/requirements-dev.txt</code></p>"
        "<pre>{tree}</pre></body></html>"
    ).format(m=_html.escape(method), p=_html.escape(path), tree=tree)


class ProfilingMiddleware:
    """Pure ASGI middleware for request wall-time profiling.

    Off unless TT_PROFILE (or TT_OTEL for tracing only) is set. When TT_PROFILE
    is on, `?profile=true` returns an HTML call tree instead of the real response
    (pyinstrument when installed, stdlib cProfile otherwise). A plain request
    gets a `server-timing: app;dur=<ms>` header and an INFO log line.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or (
            not is_request_profiling_enabled() and not is_otel_enabled()
        ):
            await self.app(scope, receive, send)
            return

        method = scope.get("method", "GET")
        path = scope.get("path", "/")
        query_string = scope.get("query_string", b"")

        with trace_span(f"{method} {path}", {"http.method": method, "http.target": path}):
            if is_request_profiling_enabled():
                if _query_flag(query_string, "profile"):
                    await self._profile_response(scope, receive, send, method, path)
                else:
                    await self._timed_pass_through(scope, receive, send, method, path)
            else:
                await self.app(scope, receive, send)

    async def _profile_response(self, scope, receive, send, method, path):
        start = time.perf_counter()
        try:
            from pyinstrument import Profiler
        except ImportError:
            Profiler = None

        if Profiler is not None:
            interval = float(os.environ.get("TT_PROFILE_INTERVAL", "0.001"))
            profiler = Profiler(interval=interval, async_mode="enabled")
            profiler.start()
            try:
                await self.app(scope, receive, _swallow_send)
            finally:
                profiler.stop()
            body = profiler.output_html()
        else:
            _warn_pyinstrument_once()
            cprof = cProfile.Profile()
            already_active = getattr(_tls, "cprofile_active", False)
            if not already_active:
                _tls.cprofile_active = True
                cprof.enable()
            try:
                await self.app(scope, receive, _swallow_send)
            finally:
                if not already_active:
                    cprof.disable()
                    _tls.cprofile_active = False
            body = _cprofile_call_tree_html(cprof, method, path)

        elapsed_ms = (time.perf_counter() - start) * 1000.0
        headers = [
            (b"content-type", b"text/html; charset=utf-8"),
            (b"server-timing", f"app;dur={elapsed_ms:.2f}".encode("latin-1")),
        ]
        await send({"type": "http.response.start", "status": 200, "headers": headers})
        await send(
            {
                "type": "http.response.body",
                "body": body.encode("utf-8"),
                "more_body": False,
            }
        )

    async def _timed_pass_through(self, scope, receive, send, method, path):
        start = time.perf_counter()
        try:
            from pyinstrument import Profiler
        except ImportError:
            Profiler = None
        profiler = None
        if Profiler is not None:
            interval = float(os.environ.get("TT_PROFILE_INTERVAL", "0.001"))
            profiler = Profiler(interval=interval, async_mode="enabled")
            profiler.start()

        status_holder = {"status": None}

        async def wrapped_send(message):
            if message["type"] == "http.response.start":
                status_holder["status"] = message.get("status")
                elapsed_ms = (time.perf_counter() - start) * 1000.0
                headers = list(message.get("headers", []))
                headers.append(
                    (b"server-timing", f"app;dur={elapsed_ms:.2f}".encode("latin-1"))
                )
                message["headers"] = headers
            await send(message)

        try:
            await self.app(scope, receive, wrapped_send)
        finally:
            if profiler is not None:
                profiler.stop()
            elapsed_ms = (time.perf_counter() - start) * 1000.0
            logger.info(
                "[profile] %s %s -> %s (%.2f ms)",
                method,
                path,
                status_holder["status"],
                elapsed_ms,
            )
            if _env_flag("TT_PROFILE_SAVE"):
                self._save_request_profile(profiler, method, path)

    def _save_request_profile(self, profiler, method, path):
        if profiler is None:
            return
        try:
            out_dir = profiles_dir()
            out_dir.mkdir(parents=True, exist_ok=True)
            slug = re.sub(r"[^A-Za-z0-9_-]+", "_", path.strip("/") or "root")
            ts = int(time.time() * 1000)
            out_path = out_dir / f"request_{method.lower()}_{slug}_{ts}.html"
            out_path.write_text(profiler.output_html(), encoding="utf-8")
            logger.info("[profile] saved %s", out_path)
        except Exception:
            logger.exception("failed to save request profile")


# --------------------------------------------------------------------------- #
# Layer 2b: @profile_function decorator
# --------------------------------------------------------------------------- #

_tls = threading.local()


def _effective_min_ms(default_min_ms: float) -> float:
    raw = os.environ.get("TT_PROFILE_MIN_MS")
    if raw is not None and raw.strip() != "":
        try:
            return float(raw)
        except ValueError:
            return default_min_ms
    return default_min_ms


def _dump_cprofile(profiler: cProfile.Profile, func_name: str) -> None:
    try:
        out_dir = profiles_dir()
        out_dir.mkdir(parents=True, exist_ok=True)
        out_path = out_dir / f"{func_name}_{int(time.time() * 1000)}.prof"
        profiler.dump_stats(str(out_path))
        top_n = int(os.environ.get("TT_CPROFILE_TOP", "15"))
        stream = io.StringIO()
        stats = pstats.Stats(profiler, stream=stream)
        stats.sort_stats("cumulative")
        stats.print_stats(top_n)
        logger.info("[cprofile] %s -> %s\n%s", func_name, out_path, stream.getvalue())
    except Exception:
        logger.exception("failed to dump cProfile stats for %s", func_name)


def _run_sync_profiled(func, func_name, min_ms, args, kwargs):
    start = time.perf_counter()
    with trace_span(func_name, {"code.function": func_name}):
        if is_cprofile_enabled() and not getattr(_tls, "cprofile_active", False):
            _tls.cprofile_active = True
            try:
                profiler = cProfile.Profile()
                profiler.enable()
                try:
                    result = func(*args, **kwargs)
                finally:
                    profiler.disable()
                _dump_cprofile(profiler, func_name)
            finally:
                _tls.cprofile_active = False
        else:
            result = func(*args, **kwargs)

        elapsed_ms = (time.perf_counter() - start) * 1000.0
        if elapsed_ms >= _effective_min_ms(min_ms):
            logger.info("[profile] %s took %.2f ms", func_name, elapsed_ms)
    return result


async def _run_async_profiled(func, func_name, min_ms, args, kwargs):
    start = time.perf_counter()
    with trace_span(func_name, {"code.function": func_name}):
        if is_cprofile_enabled() and not getattr(_tls, "cprofile_active", False):
            _tls.cprofile_active = True
            try:
                profiler = cProfile.Profile()
                profiler.enable()
                try:
                    result = await func(*args, **kwargs)
                finally:
                    profiler.disable()
                _dump_cprofile(profiler, func_name)
            finally:
                _tls.cprofile_active = False
        else:
            result = await func(*args, **kwargs)

        elapsed_ms = (time.perf_counter() - start) * 1000.0
        if elapsed_ms >= _effective_min_ms(min_ms):
            logger.info("[profile] %s took %.2f ms", func_name, elapsed_ms)
    return result


def profile_function(fn=None, *, name=None, min_ms=0.0):
    """Decorator that logs wall time (and optionally cProfile stats) per call.

    Usable bare (`@profile_function`) or with args
    (`@profile_function(name="...", min_ms=1.0)`). Supports sync and async
    functions and preserves the wrapped signature via functools.wraps so
    FastAPI's inspect.signature lookup on endpoint handlers keeps working.
    """

    def decorate(func):
        func_name = name or func.__name__

        @functools.wraps(func)
        def sync_wrapper(*args, **kwargs):
            if not is_function_profiling_enabled() and not is_otel_enabled():
                return func(*args, **kwargs)
            return _run_sync_profiled(func, func_name, min_ms, args, kwargs)

        @functools.wraps(func)
        async def async_wrapper(*args, **kwargs):
            if not is_function_profiling_enabled() and not is_otel_enabled():
                return await func(*args, **kwargs)
            return await _run_async_profiled(func, func_name, min_ms, args, kwargs)

        if inspect.iscoroutinefunction(func):
            return async_wrapper
        return sync_wrapper

    if fn is None:
        return decorate
    return decorate(fn)
