"""One Spend Watch run, the background scheduler, and run history.

Everything with side effects is injected through ``Deps`` (the session source,
budgets, the summarizer, the notification sink, the HTTP sender and the
clock), so the scheduler can be driven tick by tick in tests with a fake clock
and a fake sender, and so a future team collector only swaps ``source``.

Scheduler rules (local time):
  - Disabled: a tick reads the settings file and returns. Nothing else runs.
    ``deliver_all`` re-reads the switch just before sending, so turning Spend
    Watch off mid-run stops that run's delivery. (The per-channel "Send test"
    is the one send allowed while off: it is an explicit user action.)
  - Digest: once per local day, on a day in ``digest_days``, at or after
    ``digest_time``. A tick later the same day catches up if the app was off at
    that time; earlier missed days are not replayed, and a clock that moves
    back to an earlier day does not re-send that day. The day is recorded
    *before* sending, so a crash mid-send can never post twice (at most once).
  - Alerts (``alerts_immediate``): critical findings are sent as soon as a tick
    sees them, once per finding id per local day. Ids are recorded before
    sending, for the same reason. A digest that already carried a critical
    finding counts as its alert.
  - Two TokenTelemetry processes (dashboard + desktop app, say) share the data
    dir. A tick runs only while holding the interprocess lock on the state file
    (the ``quotas._CacheFileLock`` helper), taken without waiting: the process
    that loses simply skips that tick, and the state it then reads already
    shows what the winner sent.
  - In-app notifications: every warn/critical finding seen by a tick is posted
    to the notification center, de-duplicated on the finding id.
"""
from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Awaitable, Callable, Dict, List, Optional, Sequence, Tuple

from quotas import _CacheFileLock

from . import config, delivery, detectors, narrative
from .source import SessionSource

_log = logging.getLogger("tokentelemetry.spend_watch")

DEFAULT_INTERVAL_S = 600
FIRST_TICK_DELAY_S = 60
NOTIFY_BODY_MAX = 280


def _local_now() -> datetime:
    return datetime.now().astimezone()


@dataclass
class Deps:
    source: SessionSource
    budgets: Optional[Callable[[datetime], Awaitable[List[Dict[str, Any]]]]] = None
    load_events: Optional[Callable[[str, str], Optional[List[Dict[str, Any]]]]] = None
    get_llm: Callable[[], Optional[narrative.LLM]] = lambda: None
    emit: Optional[Callable[..., Any]] = None
    send: Callable[..., Tuple[bool, Optional[int], Optional[str]]] = delivery.send
    now: Callable[[], datetime] = _local_now
    price: Optional[Callable[..., float]] = None
    extra: Dict[str, Any] = field(default_factory=dict)


# --------------------------------------------------------------------------- #
# Analysis
# --------------------------------------------------------------------------- #
async def compute(deps: Deps, settings: Dict[str, Any], window: str, now: datetime
                  ) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    span = detectors.WINDOW_SPAN[window]
    start = now - span - timedelta(days=int(settings["lookback_days"]))
    # +1 s so a session whose last event is stamped exactly "now" is included.
    rows = await deps.source(start, now + timedelta(seconds=1))
    budgets: List[Dict[str, Any]] = []
    if deps.budgets is not None and settings["thresholds"].get("budget_forecast", True):
        try:
            budgets = await deps.budgets(now)
        except Exception as e:  # noqa: BLE001 - a budget read error must not sink the run
            _log.warning("spend watch: budget statuses unavailable (%s)", type(e).__name__)
    return await asyncio.to_thread(detectors.analyze, rows, settings, now, window, budgets, deps.price)


async def deliver_all(deps: Deps, settings: Dict[str, Any], channels: Sequence[Dict[str, Any]], *,
                      event: str, window: str, generated_at: str, title: str,
                      narrative_text: Optional[str], narrative_source: Optional[str],
                      totals: Optional[Dict[str, Any]], ext: Sequence[Dict[str, Any]],
                      text: str) -> List[Dict[str, Any]]:
    targets = [c for c in channels if c.get("enabled")]
    # The master switch is absolute for every automatic or bulk send: while it
    # is off nothing is sent, whatever the caller asked for. It is re-read from
    # disk here, not only taken from ``settings`` (read when the run started),
    # so turning Spend Watch off while a run is narrating or investigating
    # still stops that run's delivery.
    still_on = settings.get("enabled") and targets and \
        (await asyncio.to_thread(config.load_settings)).get("enabled")
    if not still_on:
        return [{"channel_id": c["id"], "ok": False, "error": "Spend Watch is off; nothing was sent."}
                for c in targets]
    out = []
    for c in targets:
        payload = delivery.build_payload(
            c["kind"], event=event, generated_at=generated_at, settings=settings, window=window,
            title=title, narrative=narrative_text, narrative_source=narrative_source,
            totals=totals, ext=ext, text=text)
        try:
            ok, _status, err = await asyncio.to_thread(deps.send, c, payload)
        except Exception as e:  # noqa: BLE001
            ok, err = False, f"send failed ({type(e).__name__})"
        if not ok:
            # Channel id and the fixed error phrase only: never the URL.
            _log.warning("spend watch: delivery to channel %s failed: %s", c["id"], err)
        out.append({"channel_id": c["id"], "ok": bool(ok), "error": None if ok else err})
    return out


async def run(deps: Deps, *, window: str = "24h", deliver: bool = False, trigger: str = "manual",
              settings: Optional[Dict[str, Any]] = None, channels: Optional[List[Dict[str, Any]]] = None,
              now: Optional[datetime] = None, agent_steps: bool = True, record: bool = True
              ) -> Dict[str, Any]:
    """Analyze, optionally narrate/investigate, optionally deliver, record.
    Returns the RunResult; findings still carry their private ``_`` keys so
    the caller can reuse them (``detectors.public`` strips them for the API)."""
    if settings is None:
        settings = await asyncio.to_thread(config.load_settings)
    now = now or deps.now()
    findings, totals = await compute(deps, settings, window, now)

    llm = None
    if agent_steps and (settings["narrative"] == "summarizer" or settings["investigate"]):
        try:
            # Off the loop: resolving a CLI backend checks that its binary runs.
            llm = await asyncio.to_thread(deps.get_llm)
        except Exception:  # noqa: BLE001
            llm = None
    if agent_steps and settings["investigate"] and llm is not None and deps.load_events is not None:
        await narrative.investigate(findings, load_events=deps.load_events, llm=llm)

    ext = [delivery.external_finding(f, settings) for f in findings]
    mode = settings["narrative"] if agent_steps else "off"
    text_n, source = await narrative.build_narrative(
        mode, window, totals, ext, delivery.metrics_only(ext), llm if mode == "summarizer" else None)
    title = delivery.digest_title(settings, window)
    digest = {"title": title, "narrative": text_n, "narrative_source": source,
              "text": delivery.digest_text(title, text_n, totals, ext)}
    generated_at = now.isoformat()

    delivered: List[Dict[str, Any]] = []
    if deliver:
        if channels is None:
            channels = await asyncio.to_thread(config.load_channels)
        delivered = await deliver_all(
            deps, settings, channels, event=delivery.EVENT_DIGEST, window=window,
            generated_at=generated_at, title=title, narrative_text=text_n, narrative_source=source,
            totals=totals, ext=ext, text=digest["text"])

    result = {
        "run_id": uuid.uuid4().hex[:16], "generated_at": generated_at, "window": window,
        "findings": findings, "totals": totals, "digest": digest, "delivered": delivered,
    }
    if record:
        await record_run(result, trigger)
    return result


def public_result(result: Dict[str, Any]) -> Dict[str, Any]:
    return {**result, "findings": [detectors.public(f) for f in result["findings"]]}


async def record_run(result: Dict[str, Any], trigger: str) -> None:
    entry = {
        "run_id": result["run_id"], "at": result["generated_at"], "trigger": trigger,
        "window": result["window"], "findings_count": len(result["findings"]),
        "delivered": result["delivered"],
    }

    def write():
        # Short wait: history is append-only and losing a race costs one entry
        # at worst, but two processes appending at once should still queue.
        with _CacheFileLock(config.history_path(), timeout=5):
            config.append_history(entry)

    try:
        await asyncio.to_thread(write)
    except Exception as e:  # noqa: BLE001 - history is best effort
        _log.warning("spend watch: could not record run history (%s)", type(e).__name__)


async def send_test(deps: Deps, channel: Dict[str, Any]) -> Dict[str, Any]:
    """Send a fixed test message to one channel. This works while Spend Watch
    is off: pressing "Send test" on one channel is the user's explicit consent
    for that one message. Everything automatic (the scheduler, and
    ``run(deliver=True)``) stays blocked by ``deliver_all`` while off. The
    message carries no findings, totals or session data, only the member
    label."""
    settings = await asyncio.to_thread(config.load_settings)
    title = delivery.digest_title(settings, "24h", delivery.EVENT_TEST)
    text = (f"{title}\n\nThis is a test message from TokenTelemetry Spend Watch. "
            f"If you can read it, this channel is set up correctly.")
    payload = delivery.build_payload(
        channel["kind"], event=delivery.EVENT_TEST, generated_at=deps.now().isoformat(), settings=settings,
        window="24h", title=title, narrative=text.split("\n\n", 1)[1], narrative_source=None,
        totals=None, ext=[], text=text)
    try:
        ok, status, err = await asyncio.to_thread(deps.send, channel, payload)
    except Exception as e:  # noqa: BLE001
        ok, status, err = False, None, f"send failed ({type(e).__name__})"
    if not ok:
        _log.warning("spend watch: test message to channel %s failed: %s", channel["id"], err)
    return {"ok": bool(ok), "status": status, "error": None if ok else err}


# --------------------------------------------------------------------------- #
# Scheduler
# --------------------------------------------------------------------------- #
def _notify(deps: Deps, findings: Sequence[Dict[str, Any]]) -> None:
    if deps.emit is None:
        return
    for f in findings:
        if f["severity"] not in ("warn", "critical"):
            continue
        body = f["recommendation"]
        if len(body) > NOTIFY_BODY_MAX:
            body = body[: NOTIFY_BODY_MAX - 1] + "…"
        try:
            deps.emit(kind="spend_watch", dedup_key=f"spend_watch:{f['id']}", title=f["title"],
                      # The bell styles "over" as danger; budgets use it the same way.
                      severity="over" if f["severity"] == "critical" else "warn",
                      body=body, href="/spend-watch")
        except Exception:  # noqa: BLE001 - notifications are best effort
            pass


class Scheduler:
    def __init__(self, deps: Deps, *, interval_s: float = DEFAULT_INTERVAL_S,
                 first_delay_s: float = FIRST_TICK_DELAY_S,
                 sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep):
        self.deps = deps
        self.interval_s = interval_s
        self.first_delay_s = first_delay_s
        self._sleep = sleep
        self._task: Optional[asyncio.Task] = None

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.get_running_loop().create_task(self._loop(), name="spend-watch")

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass
            self._task = None

    async def _loop(self) -> None:
        await self._sleep(self.first_delay_s)
        while True:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 - the loop must survive a bad tick
                _log.warning("spend watch: tick failed (%s)", type(e).__name__)
            await self._sleep(self.interval_s)

    async def tick(self) -> Dict[str, Any]:
        settings = await asyncio.to_thread(config.load_settings)
        if not settings.get("enabled"):
            return {"ran": False, "reason": "disabled"}
        lock = _CacheFileLock(config.state_path(), timeout=0)
        # Shielded: if the task is cancelled (shutdown, stop()) while the
        # worker thread is taking the lock, the thread still finishes, and a
        # lock it took must be released here, or this process would hold the
        # in-process half of it forever and skip every later tick.
        enter = asyncio.ensure_future(asyncio.to_thread(lock.__enter__))
        try:
            acquired = await asyncio.shield(enter)
        except asyncio.CancelledError:
            if await enter:
                lock.__exit__(None, None, None)
            raise
        if not acquired:
            return {"ran": False, "reason": "locked"}
        try:
            return await self._tick_locked(settings)
        finally:
            # Synchronous: unlocking and closing one file is quick, and an
            # await here could itself be cancelled and skip the release.
            lock.__exit__(None, None, None)

    async def _tick_locked(self, settings: Dict[str, Any]) -> Dict[str, Any]:
        deps = self.deps
        now = deps.now()
        today = now.strftime("%Y-%m-%d")
        state = await asyncio.to_thread(config.load_state)
        channels = await asyncio.to_thread(config.load_channels)
        sent_today = set(state["alerts_sent"].get(today, []))
        report: Dict[str, Any] = {"ran": True, "digest": False, "alerts": 0}

        digest_due = (config.DAYS[now.weekday()] in settings["digest_days"]
                      and now.strftime("%H:%M") >= settings["digest_time"]
                      # "<", not "!=": if the clock goes back to an earlier
                      # day after a digest went out, that day is not re-sent.
                      and (state["last_digest_date"] or "") < today)
        findings: Optional[List[Dict[str, Any]]] = None
        totals: Optional[Dict[str, Any]] = None
        if digest_due:
            state["last_digest_date"] = today
            await asyncio.to_thread(config.save_state, state)
            result = await run(deps, window="24h", deliver=True, trigger="schedule",
                               settings=settings, channels=channels, now=now)
            findings, totals = result["findings"], result["totals"]
            report["digest"] = True
            carried = {f["id"] for f in findings if f["severity"] == "critical"}
            if carried - sent_today:
                sent_today |= carried
                state["alerts_sent"][today] = sorted(sent_today)
                await asyncio.to_thread(config.save_state, state)

        if findings is None:
            findings, totals = await compute(deps, settings, "24h", now)

        if settings["alerts_immediate"]:
            fresh = [f for f in findings if f["severity"] == "critical" and f["id"] not in sent_today]
            if fresh:
                sent_today |= {f["id"] for f in fresh}
                state["alerts_sent"][today] = sorted(sent_today)
                await asyncio.to_thread(config.save_state, state)
                await self._send_alert(settings, channels, fresh, totals, now)
                report["alerts"] = len(fresh)

        _notify(deps, findings)
        return report

    async def _send_alert(self, settings: Dict[str, Any], channels: List[Dict[str, Any]],
                          fresh: List[Dict[str, Any]], totals: Dict[str, Any], now: datetime) -> None:
        ext = [delivery.external_finding(f, settings) for f in fresh]
        title = delivery.digest_title(settings, "24h", delivery.EVENT_ALERT)
        text = delivery.digest_text(title, None, totals, ext)
        generated_at = now.isoformat()
        delivered = await deliver_all(
            self.deps, settings, channels, event=delivery.EVENT_ALERT, window="24h",
            generated_at=generated_at, title=title, narrative_text=None, narrative_source=None,
            totals=totals, ext=ext, text=text)
        await record_run({"run_id": uuid.uuid4().hex[:16], "generated_at": generated_at, "window": "24h",
                          "findings": fresh, "delivered": delivered}, "alert")
