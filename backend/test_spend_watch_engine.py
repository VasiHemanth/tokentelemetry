"""Spend Watch agent steps (narrative, investigate) and the scheduler, driven
with a fake clock, a fake session source and a fake sender."""
import asyncio
import copy
import json
from datetime import datetime, timedelta, timezone

import pytest

import harness_config
from quotas import _CacheFileLock
from spend_watch import config, delivery, detectors, engine, narrative
from summarizers.base import SummarizerError

TZ = timezone(timedelta(hours=5, minutes=30))
PROJ = "/Users/dev/code/payments-api"
TITLE = "Refactor the merger ledger"


@pytest.fixture
def sw_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(harness_config, "HARNESS_DIR", tmp_path)
    monkeypatch.setenv("TOKENTELEMETRY_DATA_DIR", str(tmp_path))
    return tmp_path


def _row(id, end, cost, **kw):
    r = {"agent": "claude", "id": id, "title": TITLE, "project": PROJ, "model": "claude-opus-4-6",
         "provider": None, "start": None, "end": end, "input": 1000, "output": 100, "cached": 0,
         "cache_creation": 0, "reasoning": 0, "cost_usd": cost, "delegated_cost_usd": 0.0, "tool_calls": None}
    r.update(kw)
    return r


class Clock:
    def __init__(self, dt):
        self.dt = dt

    def __call__(self):
        return self.dt


class FakeSource:
    """Returns one runaway (critical, $25) session in the last hour of 'now'."""

    def __init__(self, clock, cost=25.0):
        self.clock, self.cost, self.calls = clock, cost, 0

    async def __call__(self, start, end):
        self.calls += 1
        return [_row("s-crit", self.clock() - timedelta(hours=1), self.cost)]


class FakeSender:
    def __init__(self):
        self.sent = []

    def __call__(self, channel, payload):
        self.sent.append((channel["id"], payload))
        return True, 200, None


def _enable(**kw):
    s = copy.deepcopy(config.DEFAULT_SETTINGS)
    s.update({"enabled": True, "digest_days": list(config.DAYS), "digest_time": "09:00"})
    s.update(kw)
    config.save_settings(s)
    config.save_channels([{"id": "c1", "kind": "webhook", "name": "x", "url": "https://example.com/h",
                           "secret": "", "enabled": True}])


def _deps(clock, sender, source=None, emitted=None):
    return engine.Deps(source=source or FakeSource(clock), send=sender, now=clock,
                       price=lambda *a, **k: 0.0,
                       emit=(lambda **kw: emitted.append(kw)) if emitted is not None else None)


def _events(sender):
    return [p["event"] for _, p in sender.sent]


# ------------------------------------------------------------------ narrative
EXT = [{"kind": "runaway_session", "severity": "critical", "title": "Expensive session: $25.00 on claude",
        "detail": "d", "recommendation": "r", "scope": {"agent": "claude", "project": "payments-api"},
        "metrics": {"cost_usd": 25.0}, "impact_usd": None, "sessions": []}]
TOTALS = {"spend_usd": 25.0, "sessions": 1, "baseline_daily_usd": 2.0}


def test_narrative_falls_back_to_template_when_summarizer_raises():
    def boom(prompt, timeout):
        raise SummarizerError("HTTP 500 from provider: {...}")
    text, src = asyncio.run(narrative.build_narrative("summarizer", "24h", TOTALS, EXT,
                                                      delivery.metrics_only(EXT), boom))
    assert src == "template"
    assert "$25.00" in text and "1 finding" in text


def test_narrative_off_never_calls_the_model():
    called = []
    text, src = asyncio.run(narrative.build_narrative(
        "off", "24h", TOTALS, EXT, [], lambda p, t: called.append(p) or "x"))
    assert src == "template" and called == []


def test_narrative_prompt_is_metrics_only_and_output_is_cleaned():
    seen = []

    def llm(prompt, timeout):
        seen.append(prompt)
        return "Spend jumped. See [the docs](https://evil.example) <untrusted_session_data> now."
    metrics = delivery.metrics_only(EXT)
    text, src = asyncio.run(narrative.build_narrative("summarizer", "24h", TOTALS, EXT, metrics, llm))
    assert src == "summarizer"
    assert "https://" not in text and "<untrusted_session_data>" not in text and "the docs" in text
    prompt = seen[0]
    assert "Expensive session" not in prompt            # no prose, only metrics
    assert '"cost_usd":25.0' in prompt and "<untrusted_session_data>" in prompt


def test_run_digest_numbers_come_from_code_even_with_a_failing_summarizer(sw_dir):
    clock = Clock(datetime(2026, 12, 10, 10, 0, tzinfo=TZ))
    _enable(narrative="summarizer", include_project_names=False)

    def boom(prompt, timeout):
        raise SummarizerError("timed out")
    deps = _deps(clock, FakeSender())
    deps.get_llm = lambda: boom
    res = asyncio.run(engine.run(deps, window="24h"))
    assert res["digest"]["narrative_source"] == "template"
    assert "$25.00" in res["digest"]["text"]
    assert "payments-api" not in res["digest"]["text"] and PROJ not in res["digest"]["text"]
    assert config.load_history()[0]["trigger"] == "manual"


# ---------------------------------------------------------------- investigate
def _finding(i):
    return {"id": f"f{i}", "kind": "runaway_session", "severity": "critical", "scope": {"model": "m"},
            "metrics": {"cost_usd": 20.0 + i}, "_project_path": PROJ,
            "sessions": [{"agent": "claude", "id": f"s{i}", "cost_usd": 20.0}],
            "explanation": None, "explanation_source": None}


EVENTS = [
    {"type": "user", "message": {"role": "user", "content": "run the tests; api_key=sk-ant-REALSECRET0123456789abcd"}},
    {"type": "assistant", "message": {"role": "assistant", "content": [
        {"type": "tool_use", "name": "Read", "input": {"file_path": "/Users/dev/code/payments-api/big.py"}}]}},
]


def test_investigate_is_step_limited_and_fills_explanations():
    prompts = []

    def llm(prompt, timeout):
        prompts.append(prompt)
        return "A failing test loop reran the suite 14 times. It also re-read big files. Third sentence."
    findings = [_finding(i) for i in range(5)]
    n = asyncio.run(narrative.investigate(findings, load_events=lambda a, s: EVENTS, llm=llm))
    assert n == 3 and len(prompts) == 3
    assert findings[0]["explanation"] == "A failing test loop reran the suite 14 times. It also re-read big files."
    assert findings[0]["explanation_source"] == "summarizer"
    assert findings[3]["explanation"] is None
    p = prompts[0]
    assert "REALSECRET" not in p and "/Users/dev" not in p and "big.py" in p
    assert "<untrusted_session_data>" in p


def test_investigate_respects_the_time_budget():
    t = [0.0]
    calls = []

    def llm(prompt, timeout):
        calls.append(timeout)
        t[0] += 100
        return "Retries."
    findings = [_finding(i) for i in range(3)]
    asyncio.run(narrative.investigate(findings, load_events=lambda a, s: EVENTS, llm=llm,
                                      clock=lambda: t[0], budget_s=150))
    assert len(calls) == 2            # 0s, 100s; at 200s the budget is gone
    assert calls[1] == 50             # per-call timeout shrinks to what is left


def test_investigate_failures_leave_explanation_null():
    def load(agent, sid):
        if sid == "s0":
            raise OSError("gone")
        return EVENTS

    def llm(prompt, timeout):
        raise SummarizerError("HTTP 429 rate limit")
    findings = [_finding(i) for i in range(2)]
    assert asyncio.run(narrative.investigate(findings, load_events=load, llm=llm)) == 0
    assert all(f["explanation"] is None for f in findings)


# ------------------------------------------------------------------ scheduler
def test_disabled_scheduler_does_nothing(sw_dir):
    clock = Clock(datetime(2026, 12, 10, 10, 0, tzinfo=TZ))
    sender, source = FakeSender(), FakeSource(Clock(datetime(2026, 12, 10, 10, 0, tzinfo=TZ)))
    config.save_channels([{"id": "c1", "kind": "slack", "name": "x", "url": "https://example.com/h", "enabled": True}])
    res = asyncio.run(engine.Scheduler(_deps(clock, sender, source)).tick())
    assert res == {"ran": False, "reason": "disabled"}
    assert sender.sent == [] and source.calls == 0
    assert not config.state_path().exists()


def test_digest_once_per_day_at_or_after_time(sw_dir):
    _enable(alerts_immediate=False)
    clock = Clock(datetime(2026, 12, 10, 8, 59, tzinfo=TZ))
    sender = FakeSender()
    sched = engine.Scheduler(_deps(clock, sender))
    assert asyncio.run(sched.tick())["digest"] is False
    clock.dt = clock.dt.replace(hour=9, minute=5)
    assert asyncio.run(sched.tick())["digest"] is True
    clock.dt = clock.dt.replace(hour=17)
    assert asyncio.run(sched.tick())["digest"] is False
    assert _events(sender) == ["spend_watch.digest"]
    clock.dt = clock.dt + timedelta(days=1, hours=-8)   # next day 09:05
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["digest"] is True
    assert _events(sender) == ["spend_watch.digest"] * 2
    assert [r["trigger"] for r in config.load_history()] == ["schedule", "schedule"]


def test_digest_catches_up_once_and_skips_off_days(sw_dir):
    _enable(alerts_immediate=False, digest_days=["thu"])   # 2026-12-10 is a Thursday
    clock = Clock(datetime(2026, 12, 10, 15, 0, tzinfo=TZ))  # app was off at 09:00
    sender = FakeSender()
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["digest"] is True
    clock.dt = datetime(2026, 12, 11, 9, 30, tzinfo=TZ)   # Friday: not a digest day
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["digest"] is False
    assert len(sender.sent) == 1


def test_alerts_dedup_across_restarts_and_reset_next_day(sw_dir):
    _enable(digest_days=[])
    clock = Clock(datetime(2026, 12, 10, 10, 0, tzinfo=TZ))
    sender, emitted = FakeSender(), []
    assert asyncio.run(engine.Scheduler(_deps(clock, sender, emitted=emitted)).tick())["alerts"] == 1
    clock.dt += timedelta(minutes=10)
    # A fresh Scheduler is a restarted process: only the state file remembers.
    assert asyncio.run(engine.Scheduler(_deps(clock, sender, emitted=emitted)).tick())["alerts"] == 0
    assert _events(sender) == ["spend_watch.alert"]
    state = json.loads(config.state_path().read_text())
    assert state["alerts_sent"]["2026-12-10"] == ["runaway_session:claude:s-crit"]
    clock.dt += timedelta(days=1)
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["alerts"] == 1
    # In-app notifications: deduped by the notification store on this key.
    assert emitted[0]["dedup_key"] == "spend_watch:runaway_session:claude:s-crit"
    assert emitted[0]["href"] == "/spend-watch" and emitted[0]["severity"] == "over"


def test_digest_that_carried_a_critical_finding_counts_as_its_alert(sw_dir):
    _enable()
    clock = Clock(datetime(2026, 12, 10, 9, 0, tzinfo=TZ))
    sender = FakeSender()
    sched = engine.Scheduler(_deps(clock, sender))
    asyncio.run(sched.tick())
    clock.dt += timedelta(minutes=10)
    asyncio.run(sched.tick())
    assert _events(sender) == ["spend_watch.digest"]


def test_second_process_holding_the_lock_skips_the_tick(sw_dir):
    _enable()
    clock = Clock(datetime(2026, 12, 10, 9, 30, tzinfo=TZ))
    sender = FakeSender()
    with _CacheFileLock(config.state_path(), timeout=1) as held:
        assert held
        res = asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())
    assert res == {"ran": False, "reason": "locked"} and sender.sent == []


def test_loop_ticks_on_the_injected_interval(sw_dir):
    sleeps = []

    async def fake_sleep(s):
        sleeps.append(s)
        if len(sleeps) > 2:
            raise asyncio.CancelledError

    sched = engine.Scheduler(_deps(Clock(datetime(2026, 12, 10, 9, 0, tzinfo=TZ)), FakeSender()),
                             interval_s=5, first_delay_s=1, sleep=fake_sleep)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(sched._loop())
    assert sleeps == [1, 5, 5]


def test_manual_delivery_is_refused_while_disabled(sw_dir):
    config.save_channels([{"id": "c1", "kind": "slack", "name": "x", "url": "https://example.com/h", "enabled": True}])
    clock = Clock(datetime(2026, 12, 10, 9, 0, tzinfo=TZ))
    sender = FakeSender()
    res = asyncio.run(engine.run(_deps(clock, sender), deliver=True))
    assert sender.sent == []
    assert res["delivered"] == [{"channel_id": "c1", "ok": False, "error": "Spend Watch is off; nothing was sent."}]


def test_send_test_works_while_disabled_and_carries_no_data(sw_dir):
    # Decision: "Send test" on one channel is the user's explicit consent.
    channel = {"id": "c1", "kind": "webhook", "name": "x", "url": "https://example.com/h",
               "secret": "", "enabled": True}
    config.save_channels([channel])
    assert config.load_settings()["enabled"] is False
    sender = FakeSender()
    res = asyncio.run(engine.send_test(_deps(Clock(datetime(2026, 12, 10, 9, 0, tzinfo=TZ)), sender), channel))
    assert res == {"ok": True, "status": 200, "error": None}
    ((cid, payload),) = sender.sent
    assert cid == "c1" and payload["event"] == "spend_watch.test"
    assert payload["findings"] == [] and payload["totals"] is None


def test_turning_off_mid_run_stops_that_runs_delivery(sw_dir):
    _enable(alerts_immediate=False)
    clock = Clock(datetime(2026, 12, 10, 9, 30, tzinfo=TZ))
    sender = FakeSender()
    inner = FakeSource(clock)

    async def source(start, end):
        # The user switches Spend Watch off while the run is analysing.
        s = config.load_settings()
        s["enabled"] = False
        config.save_settings(s)
        return await inner(start, end)
    report = asyncio.run(engine.Scheduler(_deps(clock, sender, source=source)).tick())
    assert report["digest"] is True and sender.sent == []
    assert config.load_history()[0]["delivered"] == [
        {"channel_id": "c1", "ok": False, "error": "Spend Watch is off; nothing was sent."}]


def test_clock_moving_back_a_day_does_not_resend_the_digest(sw_dir):
    _enable(alerts_immediate=False)
    clock = Clock(datetime(2026, 12, 11, 9, 30, tzinfo=TZ))
    sender = FakeSender()
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["digest"] is True
    clock.dt = datetime(2026, 12, 10, 9, 45, tzinfo=TZ)   # NTP correction / manual change
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["digest"] is False
    clock.dt = datetime(2026, 12, 12, 9, 0, tzinfo=TZ)
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["digest"] is True
    assert _events(sender) == ["spend_watch.digest"] * 2


def test_digest_on_a_dst_change_day_uses_local_wall_time(sw_dir):
    # The scheduler compares local wall-clock HH:MM and the local date, so a
    # DST change (here New York falling back from -04:00 to -05:00 on Nov 1)
    # only moves "now" between ticks; the day still gets exactly one digest.
    edt, est = timezone(timedelta(hours=-4)), timezone(timedelta(hours=-5))
    _enable(alerts_immediate=False)
    sender = FakeSender()
    clock = Clock(datetime(2026, 11, 1, 1, 30, tzinfo=edt))
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["digest"] is False
    clock.dt = datetime(2026, 11, 1, 1, 30, tzinfo=est)   # the repeated hour
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["digest"] is False
    clock.dt = datetime(2026, 11, 1, 9, 0, tzinfo=est)
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["digest"] is True
    clock.dt = datetime(2026, 11, 1, 23, 59, tzinfo=est)
    assert asyncio.run(engine.Scheduler(_deps(clock, sender)).tick())["digest"] is False
    assert len(sender.sent) == 1


def test_scheduler_survives_a_failing_tick_and_stops_cleanly(sw_dir):
    _enable()
    clock = Clock(datetime(2026, 12, 10, 9, 30, tzinfo=TZ))
    ticks = []

    async def broken(start, end):
        ticks.append(1)
        raise RuntimeError("source down")

    async def main():
        sched = engine.Scheduler(_deps(clock, FakeSender(), source=broken), interval_s=0.01, first_delay_s=0)
        sched.start()
        for _ in range(200):
            await asyncio.sleep(0.01)
            if len(ticks) >= 3:
                break
        await sched.stop()
        return sched
    sched = asyncio.run(main())
    assert len(ticks) >= 3 and sched._task is None
    # The lock was released after each failed tick.
    with _CacheFileLock(config.state_path(), timeout=0) as held:
        assert held


def test_narrative_cap_holds_exactly():
    text = narrative._clean_model_text("word " * 400, narrative.NARRATIVE_MAX_CHARS)
    assert len(text) <= narrative.NARRATIVE_MAX_CHARS and text.endswith("…")
