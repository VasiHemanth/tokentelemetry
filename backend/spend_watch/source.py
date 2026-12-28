"""The data-access seam for Spend Watch.

Detectors never see the scanner's session dicts. They see ``Row`` dicts built
here, for one half-open time range ``[start, end)``. Today the rows come from
this machine (live scan merged with the durable history store, the same merge
``/analytics`` uses). A future team collector only has to provide another
``SessionSource`` that returns the same row shape; detectors do not change.

Row shape (all keys always present):

    agent, id, title (str|None), project (canonical path|None), model (str|None),
    provider (str|None), start (datetime|None), end (aware datetime),
    input, output, cached, cache_creation, reasoning (int tokens),
    cost_usd (float, own + delegated), delegated_cost_usd (float),
    tool_calls (int|None)

``end`` is the session's last activity: the dashboard buckets sessions by it,
so Spend Watch does too and the numbers agree with the Analytics page.
"""
from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Dict, Iterable, List, Optional

from tt_paths import canonical_project

Row = Dict[str, Any]
# (start, end) -> rows whose ``end`` falls in [start, end). Async because the
# local source awaits the shared session cache.
SessionSource = Callable[[datetime, datetime], Awaitable[List[Row]]]


def _int(v: Any) -> int:
    try:
        return max(0, int(v or 0))
    except (TypeError, ValueError, OverflowError):  # OverflowError: int(inf)
        return 0


def _float(v: Any) -> float:
    try:
        f = float(v or 0.0)
    except (TypeError, ValueError, OverflowError):
        return 0.0
    # Drop NaN, +/-inf and negatives: one bad row must not turn every total
    # into inf/NaN (which JSON responses cannot even carry).
    return f if math.isfinite(f) and f > 0 else 0.0


def _aware(v: Any) -> Optional[datetime]:
    if isinstance(v, datetime):
        return v if v.tzinfo else v.replace(tzinfo=timezone.utc)
    if isinstance(v, str) and v:
        try:
            dt = datetime.fromisoformat(v.replace("Z", "+00:00"))
        except ValueError:
            return None
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    return None


def _tool_calls(s: Dict[str, Any]) -> Optional[int]:
    tc = s.get("tool_calls")
    if isinstance(tc, int) and not isinstance(tc, bool):
        return max(0, tc)
    counts = s.get("tool_counts")
    if isinstance(counts, dict):
        return sum(_int(v) for v in counts.values())
    return None


def normalize_row(s: Dict[str, Any]) -> Optional[Row]:
    """One scanner/history session dict -> Row, or None for rows that carry no
    signal (scan stubs, zero-value placeholders)."""
    if not isinstance(s, dict) or not s.get("agent") or not s.get("id"):
        return None
    if s.get("stub"):
        return None
    end = _aware(s.get("timestamp"))
    if end is None:
        return None
    tok = s.get("tokens") or {}
    own_cost = _float(s.get("cost"))
    delegated = _float(s.get("delegated_cost"))
    # Cumulative cache reads where the scanner tracks them (``_cached_sum``);
    # some scanners keep ``cached`` as a per-session high-water mark, which
    # would understate the hit rate. Same rule as /analytics.
    cached = tok["_cached_sum"] if "_cached_sum" in tok else tok.get("cached", 0)
    row: Row = {
        "agent": str(s["agent"]),
        "id": str(s["id"]),
        "title": (s.get("display") or s.get("title") or None),
        "project": canonical_project(s.get("project")) or None,
        "model": s.get("model") or None,
        "provider": s.get("provider") or None,
        "start": _aware(s.get("started_at") or s.get("first_ts")),
        "end": end,
        "input": _int(tok.get("input")),
        "output": _int(tok.get("output")),
        "cached": _int(cached),
        "cache_creation": _int(tok.get("cache_creation")),
        "reasoning": _int(tok.get("reasoning")),
        "cost_usd": own_cost + delegated,
        "delegated_cost_usd": delegated,
        "tool_calls": _tool_calls(s),
    }
    if row["cost_usd"] == 0 and not (row["input"] or row["output"] or row["cached"] or row["reasoning"]):
        return None
    return row


def rows_in_range(sessions: Iterable[Dict[str, Any]], start: datetime, end: datetime) -> List[Row]:
    out: List[Row] = []
    for s in sessions:
        r = normalize_row(s)
        if r is not None and start <= r["end"] < end:
            out.append(r)
    return out
