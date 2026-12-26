"""Spend Watch detectors on synthetic rows, with hand-checked numbers.

Prices come from a fake table (per million tokens: input, output, cache read)
so every expected dollar figure below can be checked with a calculator.
"""
import copy
from datetime import datetime, timedelta, timezone

import pytest

from spend_watch import config, detectors

NOW = datetime(2026, 12, 10, 12, 0, tzinfo=timezone(timedelta(hours=5, minutes=30)))
WSTART = NOW - timedelta(hours=24)
PROJ = "/Users/dev/code/payments-api"

RATES = {
    "claude-opus-4-6": (5.0, 25.0, 0.5),
    "claude-sonnet-4-6": (3.0, 15.0, 0.3),
    "gpt-5.4": (2.5, 15.0, 0.25),
}


def price(model, inp, out, cached=0, provider=None, cache_creation_tokens=0, **_):
    i, o, c = RATES.get(model, (0.0, 0.0, 0.0))
    return (inp * i + out * o + cached * c) / 1e6


def row(id, *, end, cost, agent="claude", project=PROJ, model="claude-opus-4-6",
        input=1000, output=500, cached=0, reasoning=0, title="Fix the login bug", delegated=0.0):
    return {
        "agent": agent, "id": id, "title": title, "project": project, "model": model, "provider": None,
        "start": None, "end": end, "input": input, "output": output, "cached": cached,
        "cache_creation": 0, "reasoning": reasoning, "cost_usd": cost,
        "delegated_cost_usd": delegated, "tool_calls": None,
    }


def settings(**th):
    s = copy.deepcopy(config.DEFAULT_SETTINGS)
    s["thresholds"].update(th)
    return s


def baseline_rows(per_day, days=14, **kw):
    """One session per lookback block, in the middle of the block."""
    return [row(f"b{i}", end=WSTART - timedelta(days=i, hours=12), cost=per_day, **kw) for i in range(days)]


def window_rows(costs, **kw):
    return [row(f"w{i}", end=NOW - timedelta(hours=1 + i), cost=c, **kw) for i, c in enumerate(costs)]


def run(rows, s=None, budgets=(), window="24h"):
    found, totals = detectors.analyze(rows, s or settings(), NOW, window, budgets, price)
    return found, totals


def of(found, kind):
    return [f for f in found if f["kind"] == kind]


# --------------------------------------------------------------------- spike
def test_spend_spike_critical_with_hand_checked_numbers():
    # Baseline $2/day; window $10 -> expected $2, ratio 5.0, excess $8.
    # 5.0 >= 2 x spike_ratio (4.0) -> critical. Fires for project, agent, model.
    # The agent and model spikes are all this one project's spend (100% >=
    # 80%), so they are folded into the project finding's detail.
    found, totals = run(baseline_rows(2.0) + window_rows([6.0, 4.0]))
    spikes = of(found, "spend_spike")
    assert [tuple(f["scope"]) for f in spikes] == [("project",)]
    proj = spikes[0]
    assert proj["detail"].endswith("This also explains the spike on agent claude and model claude-opus-4-6.")
    assert proj["severity"] == "critical"
    assert proj["metrics"] == {"window_spend_usd": 10.0, "baseline_daily_usd": 2.0, "expected_usd": 2.0,
                               "ratio": 5.0, "excess_usd": 8.0, "sessions": 2}
    assert proj["impact_usd"] == 8.0
    assert proj["scope"]["project"] == "payments-api"  # basename, never the path
    assert PROJ not in proj["title"] + proj["detail"] + proj["recommendation"]
    assert [s["cost_usd"] for s in proj["sessions"]] == [6.0, 4.0]
    assert proj["sessions"][0]["href"] == "/sessions/w0?agent=claude&from=%2Fspend-watch"
    assert "$75.00" in proj["recommendation"]  # $2/day x 30 x 1.25
    assert totals == {"spend_usd": 10.0, "sessions": 2, "baseline_daily_usd": 2.0}


def test_spend_spike_warn_below_double_ratio():
    # $7 vs $2: ratio 3.5 (< 4.0 -> warn), excess $5 (>= $5 -> fires).
    found, _ = run(baseline_rows(2.0) + window_rows([7.0]))
    proj = next(f for f in of(found, "spend_spike") if "project" in f["scope"])
    assert proj["severity"] == "warn"
    assert proj["metrics"]["ratio"] == 3.5


@pytest.mark.parametrize("window_costs", [[4.5], [3.9]])
def test_spend_spike_no_fire_when_excess_is_small(window_costs):
    # $4.50 vs $2: ratio 2.25 passes, but excess $2.50 < $5.
    found, _ = run(baseline_rows(2.0) + window_rows(window_costs))
    assert of(found, "spend_spike") == []


def test_spend_spike_no_baseline_when_active_less_than_half_the_days():
    # Spend on 6 of 14 blocks -> median block is $0 -> no baseline, no spike.
    found, _ = run(baseline_rows(5.0, days=6) + window_rows([50.0]))
    assert of(found, "spend_spike") == []


def test_spend_spike_7d_window_compares_with_seven_days():
    # Baseline $2/day -> expected $14 for 7d. $30 -> ratio 2.14, excess $16.
    rows = [row(f"b{i}", end=NOW - timedelta(days=7 + i, hours=12), cost=2.0) for i in range(14)]
    rows += [row(f"w{i}", end=NOW - timedelta(days=i, hours=6), cost=c) for i, c in enumerate([10, 10, 10])]
    found, totals = run(rows, window="7d")
    proj = next(f for f in of(found, "spend_spike") if "project" in f["scope"])
    assert proj["metrics"]["expected_usd"] == 14.0
    assert proj["metrics"]["ratio"] == 2.14
    assert proj["severity"] == "warn"
    assert totals["spend_usd"] == 30.0


# ------------------------------------------------------------------- runaway
def test_runaway_absolute_threshold_and_critical():
    found, _ = run(window_rows([12.0, 25.0]))
    runaway = {f["sessions"][0]["id"]: f for f in of(found, "runaway_session")}
    assert runaway["w0"]["severity"] == "warn"        # 12 < 2 x 10
    assert runaway["w1"]["severity"] == "critical"    # 25 >= 20
    assert runaway["w1"]["id"] == "runaway_session:claude:w1"
    assert runaway["w1"]["impact_usd"] is None        # no median to compare with


def test_runaway_relative_rule_needs_ten_prior_sessions():
    prior = [row(f"p{i}", end=WSTART - timedelta(days=i + 1), cost=0.5) for i in range(10)]
    found, _ = run(prior + window_rows([3.0]))  # 6x the $0.50 median
    (f,) = of(found, "runaway_session")
    assert f["metrics"]["median_session_usd"] == 0.5
    assert f["metrics"]["ratio_to_median"] == 6.0
    assert f["impact_usd"] == 2.5
    found, _ = run(prior[:9] + window_rows([3.0]))
    assert of(found, "runaway_session") == []


def test_runaway_relative_rule_has_a_dollar_floor():
    prior = [row(f"p{i}", end=WSTART - timedelta(days=i + 1), cost=0.1) for i in range(12)]
    found, _ = run(prior + window_rows([0.9]))  # 9x the median but under $1
    assert of(found, "runaway_session") == []


# ----------------------------------------------------------------- reasoning
def test_reasoning_waste_fires_and_prices_the_excess():
    found, _ = run(window_rows([0.5], reasoning=8000, output=2000))
    (f,) = of(found, "reasoning_waste")
    # 6,000 excess tokens at $25/M output = $0.15
    assert f["impact_usd"] == 0.15
    assert f["metrics"]["ratio"] == 4.0
    assert f["severity"] == "warn"


@pytest.mark.parametrize("reasoning,output", [(4000, 100), (6000, 7000), (5000, 5000)])
def test_reasoning_waste_edges(reasoning, output):
    found, _ = run(window_rows([0.5], reasoning=reasoning, output=output))
    assert of(found, "reasoning_waste") == []


# ----------------------------------------------------------------- cache hit
def test_low_cache_hit_without_baseline():
    found, _ = run(window_rows([1, 1, 1], input=90_000, cached=10_000))
    (f,) = of(found, "low_cache_hit")
    assert f["metrics"]["cache_hit"] == 0.1
    assert f["metrics"]["target_cache_hit"] == 0.3
    # 300k prompt tokens; moving 20 points (60k) from $5/M to $0.50/M = $0.27
    assert f["impact_usd"] == 0.27


def test_low_cache_hit_respects_the_scope_baseline():
    prior = [row(f"p{i}", end=WSTART - timedelta(days=i + 1), cost=1, input=85_000, cached=15_000)
             for i in range(3)]  # baseline 15%
    found, _ = run(prior + window_rows([1, 1, 1], input=90_000, cached=10_000))  # 10%: only 5 pts down
    assert of(found, "low_cache_hit") == []
    found, _ = run(prior + window_rows([1, 1, 1], input=99_000, cached=1_000))  # 1%: 14 pts down
    (f,) = of(found, "low_cache_hit")
    assert f["metrics"]["baseline_cache_hit"] == 0.15


@pytest.mark.parametrize("n,inp,cached", [(2, 90_000, 10_000), (3, 40_000, 1_000), (3, 0, 0)])
def test_low_cache_hit_needs_volume(n, inp, cached):
    found, _ = run(window_rows([1] * n, input=inp, cached=cached))
    assert of(found, "low_cache_hit") == []


# ----------------------------------------------------------------- model fit
def opus_cost(inp, out):
    return price("claude-opus-4-6", inp, out)


def test_model_fit_suggests_cheaper_model_with_hand_checked_saving():
    # Each: opus $0.525, sonnet $0.315 -> $0.21 saved; 5 sessions -> $1.05.
    rows = window_rows([opus_cost(100_000, 1000)] * 5, input=100_000, output=1000)
    found, _ = run(rows)
    (f,) = of(found, "model_fit")
    assert f["severity"] == "info"
    assert f["metrics"]["cost_usd"] == 2.62 and f["metrics"]["cheaper_cost_usd"] == 1.57
    assert f["impact_usd"] == 1.05
    assert f["title"] == "5 short claude-opus-4-6 sessions might fit claude-sonnet-4-6"
    assert "If these were routine tasks" in f["recommendation"]


def test_model_fit_no_fire_under_a_dollar_or_with_long_output():
    rows = window_rows([opus_cost(100_000, 1000)] * 4, input=100_000, output=1000)  # $0.84
    assert of(run(rows)[0], "model_fit") == []
    rows = window_rows([opus_cost(100_000, 3000)] * 10, input=100_000, output=3000)
    assert of(run(rows)[0], "model_fit") == []


@pytest.mark.parametrize("model,expected", [
    ("claude-opus-4-6", "claude-sonnet-4-6"),
    ("anthropic/claude-opus-5", "claude-sonnet-5"),
    ("claude-haiku-4-5", None),
    ("gpt-5.4-mini", None),
    ("gpt-5.4", "gpt-5.4-mini"),
    ("gpt-5.6-terra", "gpt-5.6-luna"),
    ("llama3:8b", None),
    (None, None),
])
def test_cheaper_model_map(model, expected):
    assert detectors.cheaper_model(model) == expected


# ------------------------------------------------------------ budget forecast
def budget(used, *, start_days=10, reset_days=20, limit=100.0, period="monthly", reset=True):
    start = NOW - timedelta(days=start_days)
    return {"id": "b1", "period": period, "limit_type": "usd", "limit_value": limit,
            "filters": {"project": PROJ}, "used": used, "window_start": start.isoformat(),
            "reset_at": (NOW + timedelta(days=reset_days)).isoformat() if reset else None,
            "period_key": start.strftime("%Y-%m-%d")}


def test_budget_forecast_warns_with_projection():
    # $40 in 10 days = $4/day; 20 days left -> projected $120 >= $100.
    found, _ = run([], budgets=[budget(40.0)])
    (f,) = of(found, "budget_forecast")
    assert f["severity"] == "warn"
    assert f["metrics"]["projected"] == 120.0 and f["metrics"]["daily_rate"] == 4.0
    assert f["impact_usd"] == 20.0
    assert "$4.00/day" in f["detail"]
    assert "$3.00/day" in f["recommendation"]  # (100 - 40) / 20 days left
    assert f["scope"] == {"project": "payments-api"}


def test_budget_forecast_critical_when_exceeded():
    (f,) = of(run([], budgets=[budget(110.0)])[0], "budget_forecast")
    assert f["severity"] == "critical" and f["impact_usd"] == 10.0


@pytest.mark.parametrize("b", [
    budget(20.0),                       # projected $60
    budget(40.0, start_days=0.5),       # first day of the period
    budget(90.0, reset=False),          # rolling window: no reset to forecast
])
def test_budget_forecast_no_fire(b):
    assert of(run([], budgets=[b])[0], "budget_forecast") == []


def test_budget_forecast_can_be_turned_off():
    assert of(run([], settings(budget_forecast=False), budgets=[budget(110.0)])[0], "budget_forecast") == []


# ---------------------------------------------------------------- caps, ids
def test_caps_per_kind_and_overall():
    fake = []
    for kind in ("spend_spike", "runaway_session", "reasoning_waste", "low_cache_hit", "model_fit", "budget_forecast"):
        for i in range(6):
            sev = "critical" if (kind == "model_fit" and i == 0) else ("warn" if i % 2 else "info")
            fake.append({"id": f"{kind}:{i}", "kind": kind, "severity": sev, "impact_usd": float(i)})
    kept = detectors.cap(fake)
    assert len(kept) == detectors.MAX_FINDINGS == 20
    per_kind = {}
    for f in kept:
        per_kind[f["kind"]] = per_kind.get(f["kind"], 0) + 1
    assert max(per_kind.values()) <= detectors.MAX_PER_KIND == 5
    assert kept[0]["id"] == "model_fit:0"            # critical first
    assert kept[1]["severity"] == "warn"


def test_runaway_findings_are_capped_at_five():
    found, _ = run(window_rows([11.0 + i for i in range(12)]))
    assert len(of(found, "runaway_session")) == 5
    assert of(found, "runaway_session")[0]["metrics"]["cost_usd"] == 22.0  # critical, biggest first


def test_analysis_is_deterministic_and_public_view_has_no_private_keys():
    rows = baseline_rows(2.0) + window_rows([6.0, 25.0], reasoning=9000, output=100)
    a, _ = run(copy.deepcopy(rows))
    b, _ = run(copy.deepcopy(rows))
    assert [f["id"] for f in a] == [f["id"] for f in b]
    for f in a:
        pub = detectors.public(f)
        assert not any(k.startswith("_") for k in pub)
        assert PROJ not in repr(pub)


# ------------------------------------------------------- spike de-duplication
def two_project_rows(a_window, b_window):
    """Projects A and B, same agent and model, $1/day baseline each (so the
    agent and model have $2/day). Window spend per project as given."""
    rows = []
    for name in ("A", "B"):
        rows += [row(f"{name}b{i}", end=WSTART - timedelta(days=i, hours=12), cost=1.0, project=f"/p/{name}")
                 for i in range(14)]
    rows.append(row("Aw", end=NOW - timedelta(hours=2), cost=a_window, project="/p/A"))
    rows.append(row("Bw", end=NOW - timedelta(hours=3), cost=b_window, project="/p/B"))
    return rows


def test_spike_two_projects_each_half_keep_the_agent_and_model_findings():
    # A $10 vs $1 (ratio 10, excess $9) and B the same: both fire. Agent and
    # model: $20 vs $2 (ratio 10, excess $18) fire too. A and B are each 50%
    # of that spend, under 80%, so nothing is merged.
    spikes = of(run(two_project_rows(10.0, 10.0))[0], "spend_spike")
    scopes = sorted(tuple(sorted(f["scope"].items())) for f in spikes)
    assert scopes == [(("agent", "claude"),), (("model", "claude-opus-4-6"),),
                      (("project", "A"),), (("project", "B"),)]
    agent = next(f for f in spikes if "agent" in f["scope"])
    assert agent["metrics"]["window_spend_usd"] == 20.0 and agent["metrics"]["expected_usd"] == 2.0
    assert all("also explains" not in f["detail"] for f in spikes)


def test_spike_merge_threshold_is_eighty_percent_of_window_spend():
    # A $16, B $4: B is $4 vs $1 (excess $3 < $5) and does not fire. The agent
    # spends $20 vs $2; A is 16/20 = 80% of it -> merged into A.
    spikes = of(run(two_project_rows(16.0, 4.0))[0], "spend_spike")
    assert [f["scope"] for f in spikes] == [{"project": "A"}]
    assert "agent claude and model claude-opus-4-6" in spikes[0]["detail"]
    # A $15.80, B $4.20: A is 79% -> the agent and model findings stay.
    spikes = of(run(two_project_rows(15.8, 4.2))[0], "spend_spike")
    assert sorted(next(iter(f["scope"])) for f in spikes) == ["agent", "model", "project"]
    assert "also explains" not in next(f for f in spikes if "project" in f["scope"])["detail"]


def test_spike_merge_only_folds_the_scope_the_project_explains():
    # One project; the window has two models: opus $16 in /p/A and sonnet $4
    # in /p/A. Project A: $20 vs $1/day. Agent claude: $20 vs $1 -> merged.
    # Model opus: $16 vs $1 -> 100% /p/A -> merged. Sonnet has no baseline.
    rows = [row(f"b{i}", end=WSTART - timedelta(days=i, hours=12), cost=1.0, project="/p/A") for i in range(14)]
    rows += [row("w1", end=NOW - timedelta(hours=1), cost=16.0, project="/p/A"),
             row("w2", end=NOW - timedelta(hours=2), cost=4.0, project="/p/A", model="claude-sonnet-4-6")]
    spikes = of(run(rows)[0], "spend_spike")
    assert len(spikes) == 1
    assert spikes[0]["detail"].endswith("This also explains the spike on agent claude and model claude-opus-4-6.")
    # The channel view renders the same text without the project name.
    from spend_watch import delivery
    ext = delivery.external_finding(spikes[0], {"include_project_names": False})
    assert "A " not in ext["title"] and "agent claude and model claude-opus-4-6" in ext["detail"]


# --------------------------------------------------------- window boundaries
def test_window_and_lookback_boundaries_do_not_overlap_or_leak():
    # Hand-checked: lookback 7 days, 24h window ending at NOW.
    s = settings()
    s["lookback_days"] = 7
    base_start = WSTART - timedelta(days=7)
    rows = [
        row("at-now", end=NOW, cost=1.0),                                  # window
        row("at-wstart", end=WSTART, cost=2.0),                            # window (inclusive)
        row("just-before", end=WSTART - timedelta(microseconds=1), cost=4.0),  # block 0
        row("block6-end", end=base_start + timedelta(microseconds=1), cost=8.0),  # block 6
        row("at-bstart", end=base_start, cost=16.0),                       # outside: block 7
        row("future", end=NOW + timedelta(seconds=1), cost=32.0),          # outside
    ]
    ctx = detectors.Context(rows, s, NOW, "24h")
    assert sorted(r["id"] for r in ctx.in_window) == ["at-now", "at-wstart"]
    assert sorted(r["id"] for r in ctx.prior) == ["block6-end", "just-before"]
    assert ctx.daily_blocks(ctx.prior) == [4.0, 0, 0, 0, 0, 0, 8.0]
    assert detectors.totals(ctx) == {"spend_usd": 3.0, "sessions": 2, "baseline_daily_usd": 0.0}


def test_hand_computed_mixed_fixture():
    # Agent "codex" on gpt-5.4 in /w/billing (Windows-style path), 14 days of
    # $3/day, then a 24h window with three sessions: $9, $6 and $12.
    #   spend $27 vs expected $3 -> ratio 9.0, excess $24 -> critical (>= 4.0)
    #   runaway: $12 >= $10 -> warn ($12 < $20); median of 14 x $3 = $3,
    #     ratio 4.0 (< 5 so only the absolute rule), impact $12 - $3 = $9
    #   reasoning: the $6 session has 9,000 reasoning vs 1,500 output ->
    #     excess 7,500 x $15/M = $0.1125 -> $0.11, ratio 6.0
    proj = "C:\\Users\\dev\\w\\billing"
    kw = dict(agent="codex", model="gpt-5.4", project=proj)
    rows = [row(f"b{i}", end=WSTART - timedelta(days=i, hours=6), cost=3.0, **kw) for i in range(14)]
    rows += [row("w9", end=NOW - timedelta(hours=1), cost=9.0, **kw),
             row("w6", end=NOW - timedelta(hours=5), cost=6.0, reasoning=9000, output=1500, **kw),
             row("w12", end=NOW - timedelta(hours=20), cost=12.0, **kw)]
    found, totals = run(rows)
    (spike,) = of(found, "spend_spike")
    assert spike["scope"] == {"project": "billing"}
    assert spike["metrics"] == {"window_spend_usd": 27.0, "baseline_daily_usd": 3.0, "expected_usd": 3.0,
                                "ratio": 9.0, "excess_usd": 24.0, "sessions": 3}
    assert spike["severity"] == "critical" and spike["impact_usd"] == 24.0
    assert "agent codex and model gpt-5.4" in spike["detail"]
    (runaway,) = of(found, "runaway_session")
    assert runaway["severity"] == "warn" and runaway["metrics"]["ratio_to_median"] == 4.0
    assert runaway["impact_usd"] == 9.0 and runaway["id"] == "runaway_session:codex:w12"
    (reas,) = of(found, "reasoning_waste")
    assert reas["impact_usd"] == 0.11 and reas["metrics"]["ratio"] == 6.0
    # gpt-5.4-mini is not in the fake price table ($0), so each short session
    # "saves" its whole cost: one finding for the agent + model, all 3 sessions.
    (fit,) = of(found, "model_fit")
    assert fit["metrics"]["sessions"] == 3 and fit["title"].startswith("3 short gpt-5.4 sessions")
    assert totals == {"spend_usd": 27.0, "sessions": 3, "baseline_daily_usd": 3.0}
    assert "Users" not in repr([detectors.public(f) for f in found])


# -------------------------------------------------------------- data source
def test_source_rows_drop_nan_inf_and_negative_values():
    from spend_watch import source
    base = {"agent": "claude", "id": "s1", "timestamp": "2026-12-10T05:00:00Z", "project": "C:\\code\\api",
            "model": "m", "cost": float("inf"), "delegated_cost": float("nan"),
            "tokens": {"input": float("inf"), "output": -5, "cached": None, "reasoning": "12", "_cached_sum": 7}}
    r = source.normalize_row(base)
    assert r["cost_usd"] == 0.0 and r["delegated_cost_usd"] == 0.0
    assert (r["input"], r["output"], r["cached"], r["reasoning"]) == (0, 0, 7, 12)
    assert r["end"].tzinfo is not None and r["project"].endswith("api")
    # A naive timestamp is read as UTC; stubs and rows with no timestamp are skipped.
    assert source.normalize_row({**base, "timestamp": "2026-12-10T05:00:00"})["end"].utcoffset() == timedelta(0)
    assert source.normalize_row({**base, "stub": True}) is None
    assert source.normalize_row({**base, "timestamp": None}) is None
    # Range is half-open [start, end).
    start = datetime(2026, 12, 10, 5, 0, tzinfo=timezone.utc)
    assert len(source.rows_in_range([base], start, start + timedelta(seconds=1))) == 1
    assert source.rows_in_range([base], start - timedelta(hours=1), start) == []
