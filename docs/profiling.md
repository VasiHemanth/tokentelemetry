# Profiling TokenTelemetry

This page covers how to measure where request time goes in the FastAPI backend,
how to read the results, and why the tooling is split into three layers. It is
aimed at someone who has a slow `/sessions` or `/analytics` response and wants
to know which function to fix, not at an introduction to profiling in general.

## Overview

The backend has one hot path and several things that can make it slow: a cold
`/sessions` scan re-reads and re-parses every agent transcript on disk, and
`/analytics` runs that scan plus a SQLite query plus an aggregation pass. No
single profiler answers every question well, so the tooling is split into three
layers that complement each other:

1. **Per-request profiling** (`pyinstrument` middleware). Answers "what did this
   one request spend its wall time on". Turns one response into an interactive
   call tree. It instruments every function, so it has real overhead, which is
   why it only runs when you opt in per request.

2. **Function decorators** (`@profile_function` plus `cProfile`). Answers "how
   much time does this specific hot function take, and how many times is it
   called". Deterministic, low noise, cheap. Only the five known hot paths are
   decorated, not every function.

3. **Process sampling** (`py-spy`). Answers "what is the whole process doing
   right now, across every thread". Zero instrumentation overhead, and it sees
   work that `cProfile` cannot: `cProfile` only profiles the thread it runs in,
   so it misses `_scan_sessions_sync()` when that function runs in an
   `asyncio.to_thread` worker thread. `py-spy` samples the OS-level call stack of
   every thread.

An optional fourth layer adds **OpenTelemetry spans** (`TT_OTEL=1`) for tracing a
request across process boundaries and into an external backend like Jaeger.

Every layer is **off by default**. The runtime dependencies for all of them
(`pyinstrument`, `py-spy`, `opentelemetry-api`/`sdk`/`exporter-otlp`,
`snakeviz`) live in `backend/requirements-dev.txt` and in the `profiling` extra
of `backend/pyproject.toml`, not in `backend/requirements.txt`. The production
install stays a zero-config `pip install -r backend/requirements.txt` with no
profiling imports at all. Each layer checks for its dependency at runtime and
degrades gracefully (for example, the middleware falls back to a stdlib
`cProfile`-based HTML report when `pyinstrument` is not installed).

## Installation

The default install is unchanged:

```sh
pip install -r backend/requirements.txt
```

To add the profiling tooling, install the dev requirements or the extra:

```sh
pip install -r backend/requirements-dev.txt
# or, from a checkout with a pyproject.toml:
pip install -e "backend[profiling]"
```

Nothing in this list is required to run the server. If a profiling env var is
set but its library is missing, the backend logs a one-line notice and skips that
layer rather than failing.

## Layer 1: Per-request profiling (`pyinstrument` middleware)

A `ProfilingMiddleware` wraps the app and can capture a single request's call
tree on demand.

### Enabling

```sh
TT_PROFILE=1 ./start.sh
# or, for a manual uvicorn launch:
TT_PROFILE=1 uvicorn backend.main:app --port 8000
```

`TT_PROFILE=1` turns the middleware on. With the flag set, the middleware
measures every request and adds a `Server-Timing` header plus an INFO log line;
`?profile=true` additionally swaps the response body for the interactive HTML.
With the flag unset the middleware is a no-op and requests pass straight through.

### Inspecting one request in the browser

Append `?profile=true` to any endpoint to make the middleware return the
profile as the response body instead of the normal JSON:

```
http://127.0.0.1:8000/sessions?fresh=1&profile=true
http://127.0.0.1:8000/analytics?profile=true
http://127.0.0.1:8000/sessions/abc123?agent=claude&profile=true
```

The response is `text/html`. Any browser opens it directly, and `pyinstrument`
renders its interactive call tree with per-function time and a collapsed view
you can expand. If `pyinstrument` is not installed, the middleware writes the
same HTML using the stdlib `cProfile` + `pstats` report as a fallback, so the
flag still works on a plain install.

### `Server-Timing` and saving without `?profile=true`

When `?profile=true` is omitted the middleware does not change the response
body. Instead it measures the request and:

- Adds a `Server-Timing: app;dur=<ms>` header with the request's total wall time
  (readable in the browser dev tools or `curl -i`), so you can spot slow
  requests without a dedicated profile view.
- Saves the interactive HTML to disk when `TT_PROFILE_SAVE=1` is also set.
  Files land in `TT_PROFILE_DIR` (default `profiles/`) as
  `profiles/request_<method>_<path>_<timestamp>.html`, one per profiled request.

### Security: why the middleware sits inside auth

`ProfilingMiddleware` is registered **inside** `RemoteAuthMiddleware`, so the
effective stack (outermost first) is:

```
CORSMiddleware -> RemoteAuthMiddleware -> ProfilingMiddleware -> app
```

When `TT_AUTH_TOKEN` is set, a remote request must present the token to
`RemoteAuthMiddleware` before it ever reaches the profiler. Profiling is
loopback-only in practice: a remote caller cannot force the server to burn CPU
on a profile, or read a profile of someone else's session, without already
holding the access token. On a default loopback-only setup there is no token and
the gate is a no-op, which keeps the operator's own browser profile workflow
unchanged.

## Layer 2: Function decorator (`@profile_function` and `cProfile`)

The middleware answers per-request questions but its overhead makes it wrong for
steady-state measurement. The decorator layer measures specific functions
directly, with wall-time logging and an optional deterministic `cProfile` dump.

### Which functions are instrumented

Five functions are decorated:

| Function | Module | Why it is hot |
| --- | --- | --- |
| `_scan_sessions_sync` | `backend/main.py` | The whole cold scan; re-reads every transcript |
| `_claude_subagent_usage` | `backend/main.py` | Rolls up subagent transcripts per Claude session |
| `calculate_cost` | `backend/pricing.py` | Called once per assistant message and per subagent |
| `get_session_detail` | `backend/main.py` | Per-session timeline; re-parses one transcript |
| `get_analytics` | `backend/main.py` | Scan + SQLite query + aggregation |

Only these are decorated, not every function, because decorating every function
adds noise and import-time cost to functions that are never slow. The five above
are where the scan and aggregation time actually concentrates.

### Wall-time logging

Set `TT_PROFILE=1` or the narrower `TT_PROFILE_FUNCS=1` to enable per-call wall
clock logging for the decorated functions. Each call logs its duration at INFO
level through the `tokentelemetry.profiling` logger. `TT_PROFILE_MIN_MS`
(default 0) suppresses any call faster than the threshold, so you can raise it
to only see the long scans instead of a wall of sub-millisecond `calculate_cost`
lines.

### Deterministic `cProfile` stats

```sh
TT_CPROFILE=1 ./start.sh
```

This wraps each decorated function in `cProfile` and writes a `.prof` file per
call to `TT_PROFILE_DIR` (default `profiles/`):

```
profiles/_scan_sessions_sync_<ts>.prof
profiles/calculate_cost_<ts>.prof
```

`TT_CPROFILE_TOP` (default 15) controls how many functions `pstats` prints to
the log on each dump. `cProfile` is deterministic (it counts exact calls and
time per function), so the same workload gives the same shape run to run.

### Reading the `.prof` files

**SnakeViz** opens a `.prof` as an interactive icicle/ sunburst flame graph:

```sh
snakeviz profiles/_scan_sessions_sync_<ts>.prof
```

For the terminal, `pstats` prints the same numbers sorted by cumulative or
self time:

```sh
python3 -m pstats profiles/_scan_sessions_sync_<ts>.prof
# sort cumulative, print top 20, then sort by self time
sort cumulative
stats 20
sort tottime
stats 20
```

## Layer 3: Process sampling with `py-spy` (Speedscope flame graphs)

`cProfile` and `@profile_function` measure only the thread they run in. The scan
runs inside `asyncio.to_thread`, so `cProfile` on the main thread sees almost
none of the scan's work. `py-spy` is a sampling profiler that attaches to the
whole process and samples the call stack of every thread, with no code changes
and effectively no overhead.

### Running it

Three entry points, all equivalent:

```sh
make profile                              # attach to the running server, 15s
make profile-workload                     # attach while firing request traffic at it
./scripts/profile_server.sh --duration 15 --rate 100
```

`--duration` is how long to sample in seconds. `--rate` is the samples per
second (higher = finer resolution, slightly more overhead). The script finds the
backend PID by looking up the listener on `TT_API_PORT` (default 8000) or
`pgrep`-ing for the backend process, runs `py-spy record --format speedscope`,
and drops the result in `profiles/`. On macOS it re-runs `py-spy` through `sudo`,
because attaching to another process needs `task_for_pid`.

### Reading the output

**Speedscope** renders `py-spy`'s output. Open the file either in the hosted app
or locally:

```
https://www.speedscope.app/
npx speedscope profiles/speedscope_<ts>.json
```

Speedscope has three views over the same data:

- **Time Order**: the call stacks in chronological order, so you see what the
  process was doing at each instant and when work moved between threads.
- **Left Heavy**: the classic flame graph, sorted so the widest frames are on
  the left. Width is share of total time. Good for finding the single biggest
  function.
- **Sandwich**: a selected frame in the middle, with its callers above and its
  callees below. Good for asking "what calls `_scan_sessions_sync`, and what
  does it call".

## Optional layer: OpenTelemetry tracing spans (`TT_OTEL=1`)

For distributed tracing across the server and any downstream services, the
backend can emit OpenTelemetry spans.

```sh
TT_OTEL=1 ./start.sh
```

With only `TT_OTEL=1`, spans are exported to the console (stdout) in a readable
one-line-per-span format, useful for a quick look without any external service.

To send spans to **Jaeger** over OTLP:

```sh
TT_OTEL=1 \
TT_OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318/v1/traces \
./start.sh
```

Run Jaeger's all-in-one container, then open the UI at `http://localhost:16686`:

```sh
docker run --rm -p 16686:16686 -p 4318:4318 jaegertracing/all-in-one:latest
```

Each request produces a span tree (middleware -> handler -> `get_sessions_cached`
-> `_scan_sessions_sync`), and the `pyinstrument`/`py-spy` layers can be used
alongside it because spans are turned off unless `TT_OTEL` is set.

## Summary table

| Layer | Env var / command | Output artifact | UI viewer | Best used for |
| --- | --- | --- | --- | --- |
| Per-request | `TT_PROFILE=1` + `?profile=true` | inline HTML body | browser (`pyinstrument`) | one slow request, interactively |
| Per-request (silent) | `TT_PROFILE=1`, `TT_PROFILE_SAVE=1` | `profiles/*.html`, `Server-Timing` | browser | find slow endpoints without changing the response |
| Function decorator | `TT_PROFILE_FUNCS=1` / `TT_CPROFILE=1` | log lines, `profiles/*.prof` | SnakeViz, `pstats` | exact calls and time per hot function |
| Process sampling | `make profile` / `./scripts/profile_server.sh` | `profiles/speedscope_*.json` | Speedscope | whole process, all threads, zero overhead |
| Tracing | `TT_OTEL=1`, `TT_OTEL_EXPORTER_OTLP_ENDPOINT` | spans (console or OTLP) | Jaeger UI | cross-service request flow |

## Worked example: profiling `GET /sessions?fresh=1` and `GET /analytics`

This walks a real run against the endpoint and explains what the call tree and
flame graph show. The numbers below are from a synthetic 80-session dataset (55
Claude sessions with subagents, 25 Codex sessions) measured with `cProfile`;
your absolute times will differ, but the shape is representative.

### Step 1: profile one cold scan

```sh
TT_PROFILE=1 ./start.sh
```

Then open:

```
http://127.0.0.1:8000/sessions?fresh=1&profile=true
```

The call hierarchy the browser shows is:

```
get_sessions (GET /sessions)
  get_sessions_cached(fresh=True)
    asyncio.to_thread
      _scan_sessions_sync
        _load_project_aliases
        # 1. Claude
        claude_file_map build (iterdir + glob over ~/.claude/projects)
        history.jsonl overlay
        per-session "derive project/display" pass   (reads each .jsonl)
        per-session token pass                      (reads each .jsonl again)
          json.loads                                (per line)
          calculate_cost                            (per assistant message)
          _count_tool / _attach_tool_usage
          _claude_subagent_usage                    (per spawned session)
            json.loads                              (per subagent line)
            calculate_cost                          (per subagent)
        # 2. Codex, 3..N. other agents
```

The widest frame is `json.loads`: 11,016 calls consuming roughly a third of the
scan's wall time. `calculate_cost` is next (4,293 calls), then
`_claude_subagent_usage` (55 calls) and the ~200 `io.open` calls that open the
transcript files.

### Step 2: read the flame graph

The key to reading a `pyinstrument` tree or a `py-spy`/Speedscope Left Heavy
view is the horizontal axis. Width is the share of total wall time, and each
frame's width includes everything it called. So:

- `_scan_sessions_sync` spans nearly the whole width on a cold request, because
  everything happens inside it.
- `json.loads` is a wide plateau: many tiny calls, each cheap, but there are so
  many of them that their sum dominates. That is the signature of the scan
  re-parsing every line of every transcript on every cold request.
- The two read passes over each Claude file (the derive-project pass then the
  token pass) mean the same file is opened and parsed twice with no cache, and
  `calculate_cost` runs once per assistant message, so its wide frame sits right
  next to the `json.loads` plateau. The subagent rollup re-reads yet another
  set of files under `subagents/agent-*.jsonl` for the same parent session.

### Step 3: compare with the analytics endpoint

```
http://127.0.0.1:8000/analytics?profile=true
```

`get_analytics` adds a `history_store.query()` (a SQLite read over
`sessions.last_ts`) before the aggregation, and its own pass over the merged
sessions. Two things show up here that the `/sessions` profile did not:

1. `get_analytics` still calls `get_sessions_cached`, so it inherits the whole
   scan cost above whenever the window includes today.
2. `load_power_config()` -> `estimated_watts()` shells out (`subprocess.run`)
   to detect the chip on first call, which appears as a subprocess frame. It is
   a one-time cost per process, not per request, but it is worth knowing about
   when you see it in a flame graph.

Note also what `cProfile` on `get_analytics` does **not** show: the scan running
in the `asyncio.to_thread` worker. `cProfile` profiles only the thread it runs
in, so the `_scan_sessions_sync` work is invisible there. That is exactly the
gap `py-spy` closes: run `make profile-workload` and the scan shows up again in
the Speedscope Time Order view, attributed to its worker thread.

### What to optimize first

The top bottleneck to fix is the repeated uncached re-read and re-parse of the
same transcript files inside `_scan_sessions_sync`. The scan opens each Claude
file twice and re-runs `json.loads` over every line on every cold request, and
the `calculate_cost` calls ride on top of that. A first pass that caches parsed
transcript bytes or reuses the already-parsed lines across the derive and token
passes removes most of the `json.loads` plateau, and memoizing the pricing
lookup removes the repeated `_normalize_model_id` work inside `calculate_cost`.
The 30s in-RAM cache in `get_sessions_cached` already shields warm requests; the
cold path is where the time goes.
