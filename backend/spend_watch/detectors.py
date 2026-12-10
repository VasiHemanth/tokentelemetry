"""Spend Watch detectors.

Every detector is a pure function of (rows, settings, now[, budgets, price]):
no IO, no clock, no randomness. Same input, same findings, same ids. That is
what makes alert dedup work and what lets the tests check numbers by hand.

Definitions shared by all detectors
-----------------------------------
- **Window**: ``[now - 24h, now]`` for "24h", ``[now - 7d, now]`` for "7d".
  A row is in the window when its last activity (``end``) is.
- **Lookback**: ``lookback_days`` consecutive 24-hour blocks immediately
  before the window start, ``(window_start - lookback_days, window_start)``;
  block ``i`` is ``(window_start - (i+1) days, window_start - i days]``. A "day" here is one of those blocks, not a
  calendar day, so a 24h window is always compared with 24h blocks and the
  window itself is never part of its own baseline.
- **Baseline daily spend** of a scope: the median of its lookback block sums,
  counting blocks with no spend as $0.

Caps (so a digest stays readable): at most ``MAX_PER_KIND`` (5) findings per
kind and ``MAX_FINDINGS`` (20) overall, ranked by severity (critical, warn,
info), then estimated impact in dollars, then id. Each finding lists at most
``MAX_SESSIONS_PER_FINDING`` (3) sessions.
"""
from __future__ import annotations

import hashlib
import re
import statistics
from datetime import datetime, timedelta
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
from urllib.parse import quote

from .source import Row

MAX_PER_KIND = 5
MAX_FINDINGS = 20
MAX_SESSIONS_PER_FINDING = 3

# spend_spike: a project spike "explains" an agent or model spike when that
# project's sessions are at least this share of the agent/model window spend.
SPIKE_EXPLAINED_SHARE = 0.8

# runaway_session: the relative rule (5x the scope's median) needs this many
# earlier sessions to trust the median, and never fires below this floor, so a
# $0.40 session is not "runaway" just because its project usually costs $0.05.
RUNAWAY_MEDIAN_MULTIPLIER = 5.0
RUNAWAY_MIN_PRIOR_SESSIONS = 10
RUNAWAY_RELATIVE_FLOOR_USD = 1.0

# low_cache_hit: only sessions whose prompt side (input + cache reads) is at
# least this large are counted. Below it, a cold cache costs cents and the
# ratio is noise (a short session legitimately starts cold).
CACHE_MIN_PROMPT_TOKENS = 50_000
# ...and a scope needs this many such sessions in the window (and, for a
# baseline, in the lookback) before a ratio means anything.
CACHE_MIN_SESSIONS = 3
# With a baseline, fire only when the window is this many points below it, so
# an agent that never caches well is not reported every single day.
CACHE_BASELINE_DROP = 0.10

# model_fit: an aggregate estimated saving below this is not worth a line in a
# team channel.
MODEL_FIT_MIN_IMPACT_USD = 1.0

# budget_forecast: extrapolating from less than a day of a period is noise.
BUDGET_MIN_ELAPSED = timedelta(days=1)

# model_fit: expensive model (matched as a prefix of the lower-cased model id,
# after any "provider/" prefix) -> a cheaper model of the same provider family.
# Order matters: the first matching prefix wins, so list longer prefixes first.
# Keep this small and obvious; edit it when a provider ships a new tier. An
# entry is skipped for a model that already starts with its target (so
# gpt-5.4-mini does not match the gpt-5.4 entry).
CHEAPER_MODEL: Sequence[Tuple[str, str]] = (
    ("claude-fable-5", "claude-sonnet-5"),
    ("claude-mythos-5", "claude-sonnet-5"),
    ("claude-opus-5", "claude-sonnet-5"),
    ("claude-opus-4", "claude-sonnet-4-6"),
    ("claude-sonnet-5", "claude-haiku-4-5"),
    ("claude-sonnet-4", "claude-haiku-4-5"),
    ("gpt-5.6-sol", "gpt-5.6-terra"),
    ("gpt-5.6-terra", "gpt-5.6-luna"),
    ("gpt-5.5-pro", "gpt-5.5"),
    ("gpt-5.5", "gpt-5.4-mini"),
    ("gpt-5.4", "gpt-5.4-mini"),
    ("gemini-3.1-pro", "gemini-3.1-flash"),
    ("gemini-3-pro", "gemini-3-flash"),
    ("gemini-2.5-pro", "gemini-2.5-flash"),
)

_SEVERITY_RANK = {"critical": 0, "warn": 1, "info": 2}
WINDOW_SPAN = {"24h": timedelta(hours=24), "7d": timedelta(days=7)}

# Stands in for the project name in a finding's text templates, so the same
# finding can be rendered with the basename (in the app) or without it (to a
# channel when include_project_names is off). A NUL never occurs in a name.
PROJECT_TOKEN = "\x00project\x00"

Price = Callable[..., float]


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #
def project_basename(project: Optional[str]) -> str:
    """Last path segment only. Rows carry the canonical path, which on Windows
    uses forward slashes; a stray backslash is folded too."""
    if not project:
        return "unknown"
    p = str(project).replace("\\", "/").rstrip("/")
    return p.rsplit("/", 1)[-1] or p or "unknown"


def path_safe_label(value: str) -> str:
    """A scope label that may be a local path (a model id that is a GGUF file,
    say) reduced to its last segment; anything else unchanged."""
    v = str(value)
    if re.match(r"^(?:[A-Za-z]:[\\/]|\\\\|/|~[\\/])", v):
        return project_basename(v)
    return v


def short_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()[:10]


def session_href(agent: str, sid: str) -> str:
    # Same shape as the Recall page's links (frontend/src/lib/recall.ts),
    # with JS encodeURIComponent's safe set so both encode identically.
    safe = "!~*'()"
    return (f"/sessions/{quote(sid, safe=safe)}?agent={quote(agent, safe=safe)}"
            f"&from={quote('/spend-watch', safe=safe)}")


def plural(n: int, word: str) -> str:
    return f"{n:,} {word}" + ("" if n == 1 else "s")


def _usd(v: float) -> str:
    return f"${v:,.2f}"


def _pct(v: float) -> str:
    return f"{v * 100:.0f}%"


def _r(v: float, nd: int = 2) -> float:
    return round(float(v), nd)


def _session_ref(r: Row) -> Dict[str, Any]:
    return {
        "agent": r["agent"], "id": r["id"], "title": r.get("title"),
        "cost_usd": _r(r["cost_usd"], 4), "href": session_href(r["agent"], r["id"]),
    }


def _top_sessions(rows: Sequence[Row], key: Callable[[Row], float] = lambda r: r["cost_usd"]) -> List[Dict[str, Any]]:
    ranked = sorted(rows, key=lambda r: (-key(r), r["agent"], r["id"]))
    return [_session_ref(r) for r in ranked[:MAX_SESSIONS_PER_FINDING]]


def _scope_text(scope: Dict[str, str]) -> str:
    """Human scope label with the project as PROJECT_TOKEN."""
    parts = []
    if "project" in scope:
        parts.append(PROJECT_TOKEN)
    if "agent" in scope:
        parts.append(scope["agent"])
    if "model" in scope:
        parts.append(scope["model"])
    return " · ".join(parts) or "all spend"


def render(text: str, project_label: str) -> str:
    return text.replace(PROJECT_TOKEN, project_label)


def _finding(kind: str, severity: str, fid: str, scope: Dict[str, str], *,
             title: str, detail: str, recommendation: str,
             metrics: Dict[str, float], sessions: List[Dict[str, Any]],
             impact: Optional[float], project_path: Optional[str] = None) -> Dict[str, Any]:
    """Build a Finding. Text fields are kept as templates in ``_text`` (with
    PROJECT_TOKEN) and rendered with the project basename for the app; the
    delivery layer re-renders them for channels. ``_project_path`` is the full
    path, kept server-side only (never serialized, never sent)."""
    label = project_basename(project_path) if project_path else "unknown"
    texts = {"title": title, "detail": detail, "recommendation": recommendation}
    public_scope = dict(scope)
    if "project" in public_scope:
        public_scope["project"] = label
    return {
        "id": fid,
        "kind": kind,
        "severity": severity,
        "title": render(title, label),
        "detail": render(detail, label),
        "scope": public_scope,
        "metrics": {k: v for k, v in metrics.items() if v is not None},
        "sessions": sessions,
        "recommendation": render(recommendation, label),
        "impact_usd": None if impact is None else _r(impact),
        "explanation": None,
        "explanation_source": None,
        "_text": texts,
        "_project_path": project_path,
    }


class Context:
    """Window arithmetic shared by the detectors."""

    def __init__(self, rows: Sequence[Row], settings: Dict[str, Any], now: datetime, window: str):
        if now.tzinfo is None:
            raise ValueError("now must be timezone-aware")
        self.now = now
        self.window = window
        self.settings = settings
        self.th = settings["thresholds"]
        self.lookback_days = int(settings["lookback_days"])
        self.span = WINDOW_SPAN[window]
        self.window_days = self.span / timedelta(days=1)
        self.window_start = now - self.span
        self.baseline_start = self.window_start - timedelta(days=self.lookback_days)
        # Local day for ids. Callers pass a local-time ``now`` (the scheduler's
        # clock), so ids and the scheduler's "today" agree on the date.
        self.date = now.strftime("%Y-%m-%d")
        self.in_window = [r for r in rows if self.window_start <= r["end"] <= now]
        # Strict at baseline_start: a row exactly there would be block
        # ``lookback_days``, outside the blocks, so it must not count anywhere.
        self.prior = [r for r in rows if self.baseline_start < r["end"] < self.window_start]

    def block_index(self, r: Row) -> int:
        """0 = the 24h block right before the window start."""
        return int((self.window_start - r["end"]) / timedelta(days=1))

    def daily_blocks(self, rows: Sequence[Row]) -> List[float]:
        blocks = [0.0] * self.lookback_days
        for r in rows:
            i = self.block_index(r)
            if 0 <= i < self.lookback_days:
                blocks[i] += r["cost_usd"]
        return blocks

    def baseline_daily(self, rows: Sequence[Row]) -> float:
        return float(statistics.median(self.daily_blocks(rows))) if self.lookback_days else 0.0


# --------------------------------------------------------------------------- #
# Detectors
# --------------------------------------------------------------------------- #
def detect_spend_spike(ctx: Context) -> List[Dict[str, Any]]:
    """Window spend per project, agent and model vs baseline daily spend x
    window days. Fires when ratio >= spike_ratio AND excess >= spike_min_usd;
    critical at >= 2 x spike_ratio. A scope with a $0 baseline (no spend on
    at least half the lookback days) has no baseline and never fires here;
    bursty spend is covered by runaway_session and budget_forecast.

    Duplicates: one project's spike usually also lifts its agent and its
    model. When a project spike fires in the same run and that project's
    sessions make up at least ``SPIKE_EXPLAINED_SHARE`` (80%) of an agent or
    model spike's window spend, the agent/model finding is dropped and its
    name is added to the project finding's detail instead. If no single
    project reaches 80% (two projects each driving half, say), the agent or
    model finding stays."""
    ratio_min = float(ctx.th["spike_ratio"])
    min_usd = float(ctx.th["spike_min_usd"])
    out = []
    window_rows: Dict[str, List[Row]] = {}
    for key in ("project", "agent", "model"):
        groups: Dict[str, Tuple[List[Row], List[Row]]] = {}
        for r in ctx.in_window:
            if r.get(key):
                groups.setdefault(r[key], ([], []))[0].append(r)
        for r in ctx.prior:
            if r.get(key) in groups:
                groups[r[key]][1].append(r)
        for value, (win, prior) in groups.items():
            spend = sum(r["cost_usd"] for r in win)
            baseline = ctx.baseline_daily(prior)
            if baseline <= 0:
                continue
            expected = baseline * ctx.window_days
            ratio = spend / expected
            excess = spend - expected
            if ratio < ratio_min or excess < min_usd:
                continue
            severity = "critical" if ratio >= 2 * ratio_min else "warn"
            scope = {key: value}
            label = _scope_text(scope)
            top = sorted(win, key=lambda r: -r["cost_usd"])[:MAX_SESSIONS_PER_FINDING]
            top_cost = sum(r["cost_usd"] for r in top)
            id_part = short_hash(value) if key == "project" else value
            out.append(_finding(
                "spend_spike", severity, f"spend_spike:{key}:{id_part}:{ctx.date}", scope,
                title=f"Spend spike: {label} at {ratio:.1f}x usual",
                detail=(f"{label} spent {_usd(spend)} in the last {ctx.window} across "
                        f"{plural(len(win), 'session')}, against a usual {_usd(expected)} "
                        f"(median {_usd(baseline)}/day over {ctx.lookback_days} days)."),
                recommendation=(f"Review the top {plural(len(top), 'session')} first: they cost {_usd(top_cost)}, "
                                f"{_pct(top_cost / spend) if spend else '0%'} of this spend. To be warned "
                                f"earlier, set a monthly budget near {_usd(baseline * 30 * 1.25)} "
                                f"(25% above the usual pace)."),
                metrics={"window_spend_usd": _r(spend), "baseline_daily_usd": _r(baseline),
                         "expected_usd": _r(expected), "ratio": _r(ratio), "excess_usd": _r(excess),
                         "sessions": len(win)},
                sessions=_top_sessions(win), impact=excess,
                project_path=value if key == "project" else None,
            ))
            window_rows[out[-1]["id"]] = win
    return _merge_explained_spikes(out, window_rows)


def _merge_explained_spikes(found: List[Dict[str, Any]], window_rows: Dict[str, List[Row]]
                            ) -> List[Dict[str, Any]]:
    """Drop agent/model spikes that one project spike explains (see
    detect_spend_spike) and name them in that project finding's detail."""
    projects = [f for f in found if "project" in f["scope"]]
    if not projects:
        return found
    explained: Dict[str, List[str]] = {}
    kept = []
    for f in found:
        if "project" in f["scope"]:
            kept.append(f)
            continue
        win = window_rows[f["id"]]
        spend = sum(r["cost_usd"] for r in win)
        owner = None
        for p in projects:
            share = (sum(r["cost_usd"] for r in win if r["project"] == p["_project_path"]) / spend
                     if spend > 0 else 0.0)
            if share >= SPIKE_EXPLAINED_SHARE:
                owner = p
                break
        if owner is None:
            kept.append(f)
            continue
        key = "agent" if "agent" in f["scope"] else "model"
        # The project finding's text is sent to channels, which must never
        # see a path, so a path-like model id is named by its last segment.
        explained.setdefault(owner["id"], []).append(f"{key} {path_safe_label(f['scope'][key])}")
    for p in kept:
        names = explained.get(p["id"])
        if not names:
            continue
        p["_text"]["detail"] += f" This also explains the spike on {' and '.join(names)}."
        p["detail"] = render(p["_text"]["detail"], project_basename(p["_project_path"]))
    return kept


def detect_runaway_session(ctx: Context) -> List[Dict[str, Any]]:
    """One session costing >= runaway_session_usd, or >= 5x the median cost of
    the same agent + project's sessions in the lookback (needs >= 10 of them,
    and the session must cost at least $1). Critical at >= 2 x the threshold."""
    limit = float(ctx.th["runaway_session_usd"])
    prior_costs: Dict[Tuple[str, Any], List[float]] = {}
    for r in ctx.prior:
        prior_costs.setdefault((r["agent"], r["project"]), []).append(r["cost_usd"])
    out = []
    for r in ctx.in_window:
        cost = r["cost_usd"]
        prior = prior_costs.get((r["agent"], r["project"]), [])
        median = float(statistics.median(prior)) if len(prior) >= RUNAWAY_MIN_PRIOR_SESSIONS else None
        abs_hit = cost >= limit
        rel_hit = (median is not None and median > 0 and cost >= RUNAWAY_MEDIAN_MULTIPLIER * median
                   and cost >= RUNAWAY_RELATIVE_FLOOR_USD)
        if not (abs_hit or rel_hit):
            continue
        severity = "critical" if cost >= 2 * limit else "warn"
        scope = {"agent": r["agent"]}
        if r["project"]:
            scope["project"] = r["project"]
        if r["model"]:
            scope["model"] = r["model"]
        where = f"{r['agent']} in {PROJECT_TOKEN}" if r["project"] else r["agent"]
        if median:
            vs = f", {cost / median:.1f}x the usual {_usd(median)} for {where}"
            rec = (f"Check this session for a loop or repeated retries. Starting a fresh session for "
                   f"each finished task keeps {r['agent']} sessions near the usual {_usd(median)}; "
                   f"this one cost {_usd(cost - median)} more than that.")
        else:
            vs = ""
            rec = (f"Check this session for a loop or repeated retries. Splitting long tasks into "
                   f"separate sessions keeps each under the {_usd(limit)} runaway threshold.")
        out.append(_finding(
            "runaway_session", severity, f"runaway_session:{r['agent']}:{r['id']}", scope,
            title=f"Expensive session: {_usd(cost)} on {r['agent']}",
            detail=(f"One {r['agent']} session cost {_usd(cost)}"
                    + (f" (threshold {_usd(limit)})" if abs_hit else "") + vs + "."),
            recommendation=rec,
            metrics={"cost_usd": _r(cost), "threshold_usd": _r(limit),
                     "median_session_usd": None if median is None else _r(median),
                     "ratio_to_median": None if not median else _r(cost / median),
                     "prior_sessions": len(prior), "input_tokens": r["input"],
                     "output_tokens": r["output"], "tool_calls": r.get("tool_calls")},
            sessions=[_session_ref(r)],
            impact=(cost - median) if median else None,
            project_path=r["project"],
        ))
    return out


def detect_reasoning_waste(ctx: Context, price: Price) -> List[Dict[str, Any]]:
    """reasoning > output AND reasoning >= reasoning_min_tokens, for any agent
    that records reasoning tokens (generalizes the Hermes cost_anomaly flag).
    Impact: the excess reasoning (reasoning - output) priced at the model's
    output rate, as an upper bound on what a lower effort would save."""
    min_tokens = int(ctx.th["reasoning_min_tokens"])
    out = []
    for r in ctx.in_window:
        reas, outp = r["reasoning"], r["output"]
        if not (reas > outp and reas >= min_tokens):
            continue
        excess = reas - outp
        impact = None
        if r["model"]:
            try:
                impact = float(price(r["model"], 0, excess, provider=r.get("provider"))) or None
            except Exception:
                impact = None
        scope = {"agent": r["agent"]}
        if r["model"]:
            scope["model"] = r["model"]
        if r["project"]:
            scope["project"] = r["project"]
        ratio = reas / outp if outp else None
        times = f"{ratio:.1f}x the" if ratio else "with no"
        save = (f" would save up to about {_usd(impact)} on a session like this"
                if impact else " would cut this cost on similar sessions")
        out.append(_finding(
            "reasoning_waste", "warn", f"reasoning_waste:{r['agent']}:{r['id']}", scope,
            title=f"Reasoning outweighs output on {r['model'] or r['agent']}",
            detail=f"A session spent {reas:,} reasoning tokens, {times} {outp:,} output tokens.",
            recommendation=(f"Lower the reasoning effort or thinking budget for routine tasks on "
                            f"{r['model'] or r['agent']}: {excess:,} reasoning tokens beyond the output"
                            f"{save}."),
            metrics={"reasoning_tokens": reas, "output_tokens": outp,
                     "ratio": None if ratio is None else _r(ratio), "cost_usd": _r(r["cost_usd"])},
            sessions=[_session_ref(r)], impact=impact, project_path=r["project"],
        ))
    return out


def detect_low_cache_hit(ctx: Context, price: Price) -> List[Dict[str, Any]]:
    """Per agent + model that reports cache reads (some session in the range
    has cached > 0): cache hit = cached / (input + cached) over sessions with
    >= 50,000 prompt tokens, needing >= 3 such sessions in the window. Fires
    below cache_hit_min; when the lookback also has >= 3 such sessions, it
    must also be >= 10 points under that baseline. Impact: moving the missing
    share of prompt tokens from the input rate to the cache-read rate."""
    hit_min = float(ctx.th["cache_hit_min"])
    reports = {(r["agent"], r["model"]) for r in ctx.in_window + ctx.prior if r["cached"] > 0}

    def big(r: Row) -> bool:
        return r["input"] + r["cached"] >= CACHE_MIN_PROMPT_TOKENS

    out = []
    for agent, model in sorted(reports, key=lambda k: (k[0], k[1] or "")):
        if not model:
            continue
        win = [r for r in ctx.in_window if r["agent"] == agent and r["model"] == model and big(r)]
        if len(win) < CACHE_MIN_SESSIONS:
            continue
        prompt = sum(r["input"] + r["cached"] for r in win)
        current = sum(r["cached"] for r in win) / prompt
        prior = [r for r in ctx.prior if r["agent"] == agent and r["model"] == model and big(r)]
        baseline = None
        if len(prior) >= CACHE_MIN_SESSIONS:
            baseline = sum(r["cached"] for r in prior) / sum(r["input"] + r["cached"] for r in prior)
        if current >= hit_min:
            continue
        if baseline is not None and current > baseline - CACHE_BASELINE_DROP:
            continue
        target = min(1.0, max(hit_min, baseline or 0.0))
        moved = int(round((target - current) * prompt))
        impact = None
        try:
            impact = float(price(model, moved, 0)) - float(price(model, 0, 0, moved))
        except Exception:
            impact = None
        if impact is not None and impact <= 0:
            impact = None
        scope = {"agent": agent, "model": model}
        usual = f"usual {_pct(baseline)}" if baseline is not None else f"target {_pct(hit_min)}"
        save = f" would save about {_usd(impact)} on this volume" if impact else ""
        out.append(_finding(
            "low_cache_hit", "warn", f"low_cache_hit:{agent}:{model}:{ctx.date}", scope,
            title=f"Low cache hits on {model}: {_pct(current)}",
            detail=(f"{agent} on {model} reused cached prompt tokens {_pct(current)} of the time across "
                    f"{len(win)} large sessions ({prompt:,} prompt tokens); {usual}."),
            recommendation=(f"Getting back to {_pct(target)}{save}. Keep the system prompt, tool list "
                            f"and early context stable between turns so the provider can reuse its cache."),
            metrics={"cache_hit": _r(current, 4), "baseline_cache_hit": None if baseline is None else _r(baseline, 4),
                     "target_cache_hit": _r(target, 4), "prompt_tokens": prompt, "sessions": len(win)},
            sessions=_top_sessions(win), impact=impact,
        ))
    return out


def cheaper_model(model: Optional[str]) -> Optional[str]:
    if not model:
        return None
    m = str(model).lower().rsplit("/", 1)[-1]
    for prefix, target in CHEAPER_MODEL:
        if m.startswith(prefix) and not m.startswith(target):
            return target
    return None


def detect_model_fit(ctx: Context, price: Price) -> List[Dict[str, Any]]:
    """Sessions on a model listed in CHEAPER_MODEL whose output stayed at or
    under model_fit_max_output_tokens. Impact per session: its own cost minus
    calculate_cost of the same tokens on the cheaper model (only positive
    savings count). One info finding per agent + model when the total estimated
    saving is >= $1. It is a suggestion: short output does not prove the task
    was easy."""
    max_out = int(ctx.th["model_fit_max_output_tokens"])
    groups: Dict[Tuple[str, str], List[Tuple[Row, float, float]]] = {}
    for r in ctx.in_window:
        target = cheaper_model(r["model"])
        own = r["cost_usd"] - r["delegated_cost_usd"]
        if not target or own <= 0 or r["output"] > max_out:
            continue
        try:
            cheap = float(price(target, r["input"], r["output"], r["cached"],
                                cache_creation_tokens=r["cache_creation"]))
        except Exception:
            continue
        if own - cheap > 0:
            groups.setdefault((r["agent"], r["model"]), []).append((r, own, cheap))
    out = []
    for (agent, model), items in sorted(groups.items()):
        now_cost = sum(o for _, o, _ in items)
        cheap_cost = sum(c for _, _, c in items)
        impact = now_cost - cheap_cost
        if impact < MODEL_FIT_MIN_IMPACT_USD:
            continue
        target = cheaper_model(model)
        savings = {id(r): o - c for r, o, c in items}
        out.append(_finding(
            "model_fit", "info", f"model_fit:{agent}:{model}:{ctx.date}", {"agent": agent, "model": model},
            title=f"{plural(len(items), f'short {model} session')} might fit {target}",
            detail=(f"{plural(len(items), f'{agent} session')} on {model} produced at most {max_out:,} "
                    f"output tokens each and cost {_usd(now_cost)}."),
            recommendation=(f"If these were routine tasks, {target} could have handled them for about "
                            f"{_usd(cheap_cost)}, an estimated {_usd(impact)} less. Worth trying for similar "
                            f"work; keep {model} for the hard problems."),
            metrics={"sessions": len(items), "cost_usd": _r(now_cost), "cheaper_cost_usd": _r(cheap_cost),
                     "max_output_tokens": max_out},
            sessions=_top_sessions([r for r, _, _ in items], key=lambda r: savings[id(r)]),
            impact=impact,
        ))
    return out


def detect_budget_forecast(ctx: Context, budgets: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """For each budget status (from main._compute_budget_status) with a fixed
    reset (weekly / monthly; rolling_30d has none and is skipped), project the
    period end linearly from the burn rate so far. Warn when the projection
    reaches the limit before the reset; critical when the limit is already
    reached. Skipped during the first day of a period."""
    if not ctx.th.get("budget_forecast", True):
        return []
    out = []
    for b in budgets:
        try:
            start = datetime.fromisoformat(b["window_start"])
            reset = datetime.fromisoformat(b["reset_at"]) if b.get("reset_at") else None
            used = float(b["used"])
            limit = float(b["limit_value"])
        except (KeyError, TypeError, ValueError):
            continue
        if reset is None or limit <= 0 or ctx.now >= reset:
            continue
        elapsed = ctx.now - start
        if elapsed < BUDGET_MIN_ELAPSED:
            continue
        rate = used / (elapsed / timedelta(days=1))  # per day
        days_left = (reset - ctx.now) / timedelta(days=1)
        projected = used + rate * days_left
        if projected < limit:
            continue
        usd = b.get("limit_type") == "usd"
        fmt = _usd if usd else (lambda v: f"{int(round(v)):,} tokens")
        filters = b.get("filters") or {}
        scope = {k: filters[k] for k in ("project", "agent", "model") if filters.get(k)}
        label = _scope_text(scope) if scope else "Global"
        reset_s = reset.strftime("%b %d").replace(" 0", " ")
        if used >= limit:
            severity, title = "critical", f"Budget exceeded: {label}"
            detail = (f"{fmt(used)} used of the {fmt(limit)} {b.get('period', '')} budget "
                      f"({_pct(used / limit)}), {days_left:.1f} days before it resets on {reset_s}.")
            rec = (f"At the current pace the period ends near {fmt(projected)}. Raise the limit to at "
                   f"least {fmt(projected)} or pause non-essential runs until {reset_s}.")
            impact = used - limit
        else:
            hit_at = ctx.now + timedelta(days=(limit - used) / rate)
            hit_s = hit_at.strftime("%b %d").replace(" 0", " ")
            allowed = (limit - used) / days_left if days_left > 0 else 0.0
            severity, title = "warn", f"Budget on track to run out: {label}"
            detail = (f"{fmt(used)} used of the {fmt(limit)} {b.get('period', '')} budget. At "
                      f"{fmt(rate)}/day it reaches the limit around {hit_s}, before it resets on {reset_s}.")
            rec = (f"Keep spend under {fmt(allowed)}/day for the remaining {days_left:.1f} days to stay "
                   f"within the budget; the current pace ends the period near {fmt(projected)}.")
            impact = projected - limit
        out.append(_finding(
            "budget_forecast", severity,
            f"budget_forecast:{short_hash(str(b.get('id')))}:{b.get('period_key')}:{ctx.date}", scope,
            title=title, detail=detail, recommendation=rec,
            metrics={"used": _r(used), "limit": _r(limit), "projected": _r(projected),
                     "fraction_used": _r(used / limit, 4), "daily_rate": _r(rate),
                     "days_left": _r(days_left)},
            sessions=[], impact=impact if usd else None,
            project_path=filters.get("project"),
        ))
    return out


# --------------------------------------------------------------------------- #
# Orchestration
# --------------------------------------------------------------------------- #
def rank_key(f: Dict[str, Any]):
    # Severity, then estimated impact, then the finding's own dollar size (a
    # runaway session with no median has no impact estimate but still has a
    # cost), then id so the order is total and stable.
    m = f.get("metrics") or {}
    size = m.get("cost_usd") or m.get("window_spend_usd") or m.get("used") or 0.0
    return (_SEVERITY_RANK.get(f["severity"], 9), -(f.get("impact_usd") or 0.0), -size, f["id"])


def cap(findings: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    per_kind: Dict[str, int] = {}
    kept = []
    for f in sorted(findings, key=rank_key):
        n = per_kind.get(f["kind"], 0)
        if n >= MAX_PER_KIND:
            continue
        per_kind[f["kind"]] = n + 1
        kept.append(f)
    return kept[:MAX_FINDINGS]


def totals(ctx: Context) -> Dict[str, Any]:
    return {
        "spend_usd": _r(sum(r["cost_usd"] for r in ctx.in_window)),
        "sessions": len(ctx.in_window),
        "baseline_daily_usd": _r(ctx.baseline_daily(ctx.prior)),
    }


def analyze(rows: Sequence[Row], settings: Dict[str, Any], now: datetime, window: str,
            budgets: Sequence[Dict[str, Any]] = (), price: Optional[Price] = None
            ) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Run every detector and return (capped findings, totals)."""
    if price is None:
        from pricing import calculate_cost as price  # late: keeps the pure path import-light
    ctx = Context(rows, settings, now, window)
    found: List[Dict[str, Any]] = []
    found += detect_spend_spike(ctx)
    found += detect_runaway_session(ctx)
    found += detect_reasoning_waste(ctx, price)
    found += detect_low_cache_hit(ctx, price)
    found += detect_model_fit(ctx, price)
    found += detect_budget_forecast(ctx, budgets)
    return cap(found), totals(ctx)


def public(finding: Dict[str, Any]) -> Dict[str, Any]:
    """The API shape: drop the server-side template and path keys."""
    return {k: v for k, v in finding.items() if not k.startswith("_")}
