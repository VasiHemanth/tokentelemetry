"""Spend Watch persistence and input validation.

Four JSON files live in the TokenTelemetry data dir, all written atomically with
``harness_config._atomic_write_json`` (temp file + ``os.replace``):

  - ``spend-watch.json``           settings (no secrets)
  - ``spend-watch-channels.json``  channels, including webhook URLs and signing
                                   secrets. Kept apart from settings so the
                                   settings file can be shared or attached to a
                                   bug report without leaking a credential.
  - ``spend-watch-state.json``     last digest date + alert ids already sent
  - ``spend-watch-history.json``   the last ``HISTORY_MAX`` runs

The directory is read from ``harness_config.HARNESS_DIR`` at call time (not
import time) so the atomic-write helper's temp file always lands next to the
target, and tests can point both at a scratch folder.

A webhook URL is a bearer credential: anyone holding it can post to the
channel. So the API only ever returns ``url_masked`` + ``has_secret``, and
nothing in this package logs a URL or a secret.
"""
from __future__ import annotations

import copy
import ipaddress
import json
import os
import re
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

import harness_config

DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
WINDOWS = ("24h", "7d")
CHANNEL_KINDS = ("slack", "teams", "webhook")
NARRATIVE_MODES = ("off", "summarizer")
MAX_CHANNELS = 10
MAX_CHANNEL_NAME = 60
MAX_MEMBER_LABEL = 80
MAX_URL_LEN = 2048
MAX_SECRET_LEN = 256
HISTORY_MAX = 50

DEFAULT_THRESHOLDS: Dict[str, Any] = {
    "spike_ratio": 2.0,
    "spike_min_usd": 5.0,
    "runaway_session_usd": 10.0,
    "reasoning_min_tokens": 5000,
    "cache_hit_min": 0.3,
    "model_fit_max_output_tokens": 2000,
    "budget_forecast": True,
}

DEFAULT_SETTINGS: Dict[str, Any] = {
    "enabled": False,
    "digest_time": "09:00",
    "digest_days": ["mon", "tue", "wed", "thu", "fri"],
    "alerts_immediate": True,
    "narrative": "off",
    "investigate": False,
    "share_explanations": False,
    "member_label": "",
    "include_project_names": True,
    "lookback_days": 14,
    "thresholds": DEFAULT_THRESHOLDS,
}

# (kind, min, max). Ranges are deliberately generous: they exist to reject
# nonsense (negative dollars, a ratio of 1 that would fire on every day), not to
# second-guess a team's own tolerances.
_THRESHOLD_RULES: Dict[str, Tuple[str, float, float]] = {
    "spike_ratio": ("float", 1.1, 100.0),
    "spike_min_usd": ("float", 0.0, 1_000_000.0),
    "runaway_session_usd": ("float", 0.01, 1_000_000.0),
    "reasoning_min_tokens": ("int", 1, 100_000_000),
    "cache_hit_min": ("float", 0.0, 1.0),
    "model_fit_max_output_tokens": ("int", 1, 10_000_000),
    "budget_forecast": ("bool", 0, 0),
}

_HHMM_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


class ValidationError(ValueError):
    """Bad user input. The API turns it into a 422 with ``detail``."""


# --------------------------------------------------------------------------- #
# Paths + IO
# --------------------------------------------------------------------------- #
def _dir() -> Path:
    return Path(harness_config.HARNESS_DIR)


def settings_path() -> Path:
    return _dir() / "spend-watch.json"


def channels_path() -> Path:
    return _dir() / "spend-watch-channels.json"


def state_path() -> Path:
    return _dir() / "spend-watch-state.json"


def history_path() -> Path:
    return _dir() / "spend-watch-history.json"


def _read_json(path: Path) -> Any:
    """Reads never raise: a missing or corrupt file is the empty default."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _write_json(path: Path, data: Any, *, private: bool = False) -> None:
    harness_config._atomic_write_json(path, data)
    if private and os.name != "nt":
        # mkstemp already creates the temp file 0600, so the replaced file is
        # private from the first byte; the chmod keeps it that way if a user
        # or a backup tool loosened it on an earlier copy.
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


# --------------------------------------------------------------------------- #
# Settings
# --------------------------------------------------------------------------- #
def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _clean_label(v: str) -> str:
    return _CONTROL_RE.sub(" ", v).strip()


def validate_settings_patch(patch: Any, current: Dict[str, Any]) -> Dict[str, Any]:
    """Merge a partial settings object into ``current`` and return the result.
    Raises ``ValidationError`` naming the first bad field."""
    if not isinstance(patch, dict):
        raise ValidationError("settings must be an object")
    out = copy.deepcopy(current)
    for key, val in patch.items():
        if key not in DEFAULT_SETTINGS:
            raise ValidationError(f"unknown setting: {key}")
        if key in ("enabled", "alerts_immediate", "investigate", "share_explanations",
                   "include_project_names"):
            if not isinstance(val, bool):
                raise ValidationError(f"{key} must be true or false")
            out[key] = val
        elif key == "digest_time":
            if not isinstance(val, str) or not _HHMM_RE.match(val):
                raise ValidationError("digest_time must be HH:MM (24-hour, 00:00 to 23:59)")
            out[key] = val
        elif key == "digest_days":
            if not isinstance(val, list) or any(d not in DAYS for d in val):
                raise ValidationError("digest_days must be a list of mon, tue, wed, thu, fri, sat, sun")
            if len(set(val)) != len(val):
                raise ValidationError("digest_days must not repeat a day")
            out[key] = [d for d in DAYS if d in val]  # canonical order
        elif key == "narrative":
            if val not in NARRATIVE_MODES:
                raise ValidationError("narrative must be 'off' or 'summarizer'")
            out[key] = val
        elif key == "member_label":
            if not isinstance(val, str):
                raise ValidationError("member_label must be a string")
            val = _clean_label(val)
            if len(val) > MAX_MEMBER_LABEL:
                raise ValidationError(f"member_label must be at most {MAX_MEMBER_LABEL} characters")
            out[key] = val
        elif key == "lookback_days":
            if not _is_int(val) or not (7 <= val <= 60):
                raise ValidationError("lookback_days must be a whole number from 7 to 60")
            out[key] = val
        elif key == "thresholds":
            out[key] = _validate_thresholds(val, out.get("thresholds") or DEFAULT_THRESHOLDS)
    return out


def _validate_thresholds(patch: Any, current: Dict[str, Any]) -> Dict[str, Any]:
    if not isinstance(patch, dict):
        raise ValidationError("thresholds must be an object")
    out = dict(current)
    for key, val in patch.items():
        rule = _THRESHOLD_RULES.get(key)
        if rule is None:
            raise ValidationError(f"unknown threshold: {key}")
        kind, lo, hi = rule
        if kind == "bool":
            if not isinstance(val, bool):
                raise ValidationError(f"thresholds.{key} must be true or false")
            out[key] = val
            continue
        if kind == "int" and not _is_int(val):
            raise ValidationError(f"thresholds.{key} must be a whole number")
        if kind == "float" and not _is_num(val):
            raise ValidationError(f"thresholds.{key} must be a number")
        if val != val or not (lo <= val <= hi):  # val != val rejects NaN
            raise ValidationError(f"thresholds.{key} must be between {lo:g} and {hi:g}")
        out[key] = float(val) if kind == "float" else int(val)
    return out


def load_settings() -> Dict[str, Any]:
    """Stored settings over the defaults. Anything invalid on disk (a hand edit,
    an older version) falls back to the default for that key."""
    out = copy.deepcopy(DEFAULT_SETTINGS)
    raw = _read_json(settings_path())
    if not isinstance(raw, dict):
        return out
    for key, val in raw.items():
        if key not in DEFAULT_SETTINGS:
            continue
        try:
            if key == "thresholds" and isinstance(val, dict):
                for tk, tv in val.items():
                    try:
                        out = validate_settings_patch({"thresholds": {tk: tv}}, out)
                    except ValidationError:
                        pass
            else:
                out = validate_settings_patch({key: val}, out)
        except ValidationError:
            pass
    return out


def save_settings(settings: Dict[str, Any]) -> None:
    _write_json(settings_path(), settings)


# --------------------------------------------------------------------------- #
# Channels
# --------------------------------------------------------------------------- #
def _is_loopback_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def validate_url(url: Any) -> str:
    """https everywhere; plain http only to a loopback host (a local relay or a
    test receiver). No credentials in the URL, no fragments, bounded length."""
    if not isinstance(url, str) or not url.strip():
        raise ValidationError("url is required")
    url = url.strip()
    if len(url) > MAX_URL_LEN:
        raise ValidationError(f"url must be at most {MAX_URL_LEN} characters")
    if any(c.isspace() for c in url) or _CONTROL_RE.search(url):
        raise ValidationError("url must not contain spaces or control characters")
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        parts.port  # noqa: B018 -- raises ValueError on a bad port
    except ValueError:
        raise ValidationError("url is not a valid URL")
    if parts.scheme not in ("https", "http") or not host:
        raise ValidationError("url must be an https:// URL")
    if parts.username is not None or parts.password is not None:
        raise ValidationError("url must not contain a user name or password")
    if parts.scheme == "http" and not _is_loopback_host(host):
        raise ValidationError("url must use https (plain http is allowed only for localhost)")
    return url


def mask_url(url: str) -> str:
    """scheme + host + "…" + last 4 characters. Enough for a user to tell two
    channels apart, never enough to reuse."""
    try:
        parts = urlsplit(url)
        head = f"{parts.scheme}://{parts.hostname or ''}"
    except ValueError:
        head = ""
    tail = url[-4:] if len(url) > 8 else ""
    return f"{head}/…{tail}" if head else "…"


def _raw_channels() -> List[Dict[str, Any]]:
    raw = _read_json(channels_path())
    items = raw.get("channels") if isinstance(raw, dict) else None
    out: List[Dict[str, Any]] = []
    if not isinstance(items, list):
        return out
    for c in items:
        if not isinstance(c, dict):
            continue
        if c.get("kind") not in CHANNEL_KINDS or not isinstance(c.get("id"), str):
            continue
        try:
            url = validate_url(c.get("url"))
        except ValidationError:
            continue
        secret = c.get("secret") if isinstance(c.get("secret"), str) else ""
        out.append({
            "id": c["id"], "kind": c["kind"],
            "name": str(c.get("name") or c["kind"])[:MAX_CHANNEL_NAME],
            "url": url, "secret": secret if c["kind"] == "webhook" else "",
            "enabled": bool(c.get("enabled", True)),
        })
    return out[:MAX_CHANNELS]


def load_channels() -> List[Dict[str, Any]]:
    """Full channel records, secrets included. Internal use only."""
    return _raw_channels()


def public_channel(c: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": c["id"], "kind": c["kind"], "name": c["name"],
        "url_masked": mask_url(c["url"]), "has_secret": bool(c.get("secret")),
        "enabled": bool(c["enabled"]),
    }


def validate_channels(items: Any, existing: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Replace the channel list. ``url``/``secret`` omitted on an existing id
    keeps the stored value; ``secret: ""`` removes a stored secret."""
    if not isinstance(items, list):
        raise ValidationError("channels must be a list")
    if len(items) > MAX_CHANNELS:
        raise ValidationError(f"at most {MAX_CHANNELS} channels are allowed")
    by_id = {c["id"]: c for c in existing}
    out: List[Dict[str, Any]] = []
    seen = set()
    for i, c in enumerate(items):
        where = f"channels[{i}]"
        if not isinstance(c, dict):
            raise ValidationError(f"{where} must be an object")
        unknown = set(c) - {"id", "kind", "name", "url", "secret", "enabled"}
        if unknown:
            raise ValidationError(f"{where} has an unknown field: {sorted(unknown)[0]}")
        kind = c.get("kind")
        if kind not in CHANNEL_KINDS:
            raise ValidationError(f"{where}.kind must be slack, teams or webhook")
        name = c.get("name")
        if not isinstance(name, str) or not _clean_label(name):
            raise ValidationError(f"{where}.name is required")
        name = _clean_label(name)
        if len(name) > MAX_CHANNEL_NAME:
            raise ValidationError(f"{where}.name must be at most {MAX_CHANNEL_NAME} characters")
        enabled = c.get("enabled", True)
        if not isinstance(enabled, bool):
            raise ValidationError(f"{where}.enabled must be true or false")
        cid = c.get("id")
        prev = None
        if cid is not None:
            if not isinstance(cid, str) or not _ID_RE.match(cid):
                raise ValidationError(f"{where}.id is not a valid channel id")
            prev = by_id.get(cid)
        else:
            cid = uuid.uuid4().hex[:12]
        if cid in seen:
            raise ValidationError(f"{where}.id repeats another channel")
        seen.add(cid)
        if "url" in c and c["url"] is not None:
            url = validate_url(c["url"])
        elif prev is not None:
            url = prev["url"]
        else:
            raise ValidationError(f"{where}.url is required for a new channel")
        if "secret" in c and c["secret"] is not None:
            secret = c["secret"]
            if not isinstance(secret, str) or len(secret) > MAX_SECRET_LEN:
                raise ValidationError(f"{where}.secret must be a string of at most {MAX_SECRET_LEN} characters")
            if secret and kind != "webhook":
                raise ValidationError(f"{where}.secret is only used by webhook channels")
        else:
            secret = prev.get("secret", "") if prev is not None and prev["kind"] == kind else ""
        out.append({"id": cid, "kind": kind, "name": name, "url": url,
                    "secret": secret if kind == "webhook" else "", "enabled": enabled})
    return out


def save_channels(channels: List[Dict[str, Any]]) -> None:
    _write_json(channels_path(), {"channels": channels}, private=True)


# --------------------------------------------------------------------------- #
# Scheduler state + run history
# --------------------------------------------------------------------------- #
def load_state() -> Dict[str, Any]:
    raw = _read_json(state_path())
    state = {"last_digest_date": None, "alerts_sent": {}}
    if isinstance(raw, dict):
        if isinstance(raw.get("last_digest_date"), str):
            state["last_digest_date"] = raw["last_digest_date"]
        sent = raw.get("alerts_sent")
        if isinstance(sent, dict):
            state["alerts_sent"] = {
                d: [x for x in ids if isinstance(x, str)]
                for d, ids in sent.items() if isinstance(d, str) and isinstance(ids, list)
            }
    return state


def save_state(state: Dict[str, Any]) -> None:
    # Only today's alert ids matter for dedup ("once per finding per local
    # day"); keep two days so a tick right after midnight still sees
    # yesterday's set while it writes today's.
    sent = state.get("alerts_sent") or {}
    keep = sorted(sent)[-2:]
    _write_json(state_path(), {
        "last_digest_date": state.get("last_digest_date"),
        "alerts_sent": {d: sent[d] for d in keep},
    })


def load_history() -> List[Dict[str, Any]]:
    raw = _read_json(history_path())
    runs = raw.get("runs") if isinstance(raw, dict) else None
    return [r for r in runs if isinstance(r, dict)] if isinstance(runs, list) else []


def append_history(run: Dict[str, Any]) -> None:
    runs = load_history()
    runs.insert(0, run)
    _write_json(history_path(), {"runs": runs[:HISTORY_MAX]})
