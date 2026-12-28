"""Native live quota collection for coding-agent providers.

Provider credentials are read only for the lifetime of a refresh. The persisted
cache contains normalized quota values and safe error messages only.
"""

from __future__ import annotations

import base64
import json
import re
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import closing
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Protocol
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

from tt_paths import data_dir


SCHEMA = "tokentelemetry.quotas.v1"
FRESHNESS = timedelta(minutes=5)
CACHE_LOCK_TIMEOUT_SECONDS = 15
# A fetchedAt read off disk this far ahead of the loader's own clock cannot
# be trusted; treat it as no cached snapshot rather than an indefinitely
# fresh one.
MAX_FUTURE_SKEW = timedelta(minutes=5)

# ``flock``/``msvcrt.locking`` coordinate separate processes, but their
# same-process behaviour differs by platform. Keep a per-cache thread lock as
# well, so two independently constructed services in one app cannot bypass the
# interprocess lock while another process is also using the cache.
_cache_locks: Dict[str, threading.Lock] = {}
_cache_locks_guard = threading.Lock()

# Some provider edges (OpenCode sits behind Cloudflare) reject the stdlib's
# default "Python-urllib/x.y" agent with a 1010 browser-signature ban, which
# looks exactly like an auth failure. Always identify ourselves instead.
USER_AGENT = "TokenTelemetry"

# Refresh failures are raised as RuntimeError with one of these messages so the
# service can tell "you were never signed in" from "your session died" from
# "this account has no entitlement" — three different things for the user to do.
NOT_SIGNED_IN = "not logged in"
SESSION_EXPIRED = "session expired"
NOT_ENTITLED = "not entitled"
LOGIN_REJECTED = "local login was rejected"


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _cache_lock_for(path: Path) -> threading.Lock:
    key = str(path.resolve())
    with _cache_locks_guard:
        return _cache_locks.setdefault(key, threading.Lock())


class _CacheFileLock:
    """A bounded advisory lock that works on the supported desktop platforms."""

    def __init__(self, cache_path: Path, timeout: float = CACHE_LOCK_TIMEOUT_SECONDS) -> None:
        self.path = cache_path.with_name(f"{cache_path.name}.lock")
        self.timeout = timeout
        self._thread_lock = _cache_lock_for(cache_path)
        self._handle: Optional[Any] = None
        self._acquired = False

    def __enter__(self) -> bool:
        if not self._thread_lock.acquire(timeout=self.timeout):
            return False
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self._handle = self.path.open("a+b")
            self._handle.seek(0, os.SEEK_END)
            if self._handle.tell() == 0:
                self._handle.write(b"0")
                self._handle.flush()

            deadline = time.monotonic() + self.timeout
            while True:
                if self._try_acquire():
                    self._acquired = True
                    return True
                if time.monotonic() >= deadline:
                    self._handle.close()
                    self._handle = None
                    self._thread_lock.release()
                    return False
                time.sleep(0.05)
        except OSError:
            if self._handle is not None:
                self._handle.close()
                self._handle = None
            self._thread_lock.release()
            return False

    def __exit__(self, exc_type: Any, exc_value: Any, traceback: Any) -> None:
        if self._handle is not None:
            try:
                if self._acquired:
                    self._release()
            finally:
                self._handle.close()
                self._handle = None
        if self._acquired:
            self._thread_lock.release()
            self._acquired = False

    def _try_acquire(self) -> bool:
        assert self._handle is not None
        try:
            if os.name == "nt":
                import msvcrt

                self._handle.seek(0)
                msvcrt.locking(self._handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(self._handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except (BlockingIOError, OSError):
            return False

    def _release(self) -> None:
        assert self._handle is not None
        try:
            if os.name == "nt":
                import msvcrt

                self._handle.seek(0)
                msvcrt.locking(self._handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(self._handle.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _date(value: Any) -> Optional[datetime]:
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(float(value), tz=timezone.utc)
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)
    except ValueError:
        return None


def _number(value: Any) -> Optional[float]:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            return None
    return None


def _title(value: Any) -> Optional[str]:
    if not isinstance(value, str) or not value.strip():
        return None
    return value.replace("_", " ").title()


@dataclass
class QuotaResource:
    kind: str
    unit: str
    used: Optional[float] = None
    available: Optional[float] = None
    limit: Optional[float] = None
    resets_at: Optional[datetime] = None
    window_seconds: Optional[float] = None
    expires_at: List[datetime] = field(default_factory=list)
    estimated: bool = False

    def wire(self) -> Dict[str, Any]:
        result: Dict[str, Any] = {"kind": self.kind, "unit": self.unit}
        if self.used is not None:
            used = max(0.0, self.used)
            result["used"] = used
            if self.limit is not None:
                limit = max(0.0, self.limit)
                result["limit"] = limit
                result["remaining"] = max(0.0, limit - used)
                result["utilization"] = used / limit if limit else None
        if self.available is not None:
            result["available"] = max(0.0, self.available)
        if self.resets_at:
            result["resetsAt"] = _iso(self.resets_at)
        if self.window_seconds is not None:
            result["windowSeconds"] = self.window_seconds
        if self.expires_at:
            result["expiresAt"] = [_iso(value) for value in sorted(self.expires_at)]
        if self.estimated:
            result["estimated"] = True
        return {key: value for key, value in result.items() if value is not None}

    @classmethod
    def from_wire(cls, value: Dict[str, Any]) -> "QuotaResource":
        return cls(
            kind=str(value.get("kind") or "consumption"),
            unit=str(value.get("unit") or "count"),
            used=_number(value.get("used")),
            available=_number(value.get("available")),
            limit=_number(value.get("limit")),
            resets_at=_date(value.get("resetsAt")),
            window_seconds=_number(value.get("windowSeconds")),
            expires_at=[parsed for item in value.get("expiresAt", []) if (parsed := _date(item))],
            estimated=value.get("estimated") is True,
        )


@dataclass
class QuotaSnapshot:
    provider_id: str
    display_name: str
    fetched_at: datetime
    resources: Dict[str, QuotaResource]
    plan: Optional[str] = None

    def wire(self, generated_at: datetime) -> Dict[str, Any]:
        expires = self.fetched_at + FRESHNESS
        return {
            "displayName": self.display_name,
            "plan": self.plan,
            "fetchedAt": _iso(self.fetched_at),
            "expiresAt": _iso(expires),
            "stale": generated_at >= expires,
            "resources": {key: value.wire() for key, value in self.resources.items()},
        }

    @classmethod
    def from_wire(cls, provider_id: str, value: Dict[str, Any], now: datetime) -> Optional["QuotaSnapshot"]:
        fetched_at = _date(value.get("fetchedAt"))
        resources = value.get("resources")
        if not fetched_at or not isinstance(resources, dict):
            return None
        if fetched_at > now + MAX_FUTURE_SKEW:
            return None
        parsed = {
            str(key): QuotaResource.from_wire(resource)
            for key, resource in resources.items()
            if isinstance(resource, dict)
        }
        return cls(
            provider_id=provider_id,
            display_name=str(value.get("displayName") or provider_id),
            plan=value.get("plan") if isinstance(value.get("plan"), str) else None,
            fetched_at=fetched_at,
            resources=parsed,
        )


class QuotaProvider(Protocol):
    provider_id: str
    display_name: str

    def has_local_credentials(self) -> bool: ...
    def refresh(self, now: datetime) -> QuotaSnapshot: ...


FetchJSON = Callable[[str, Dict[str, str]], tuple[int, Dict[str, Any]]]


def _fetch_json(url: str, headers: Dict[str, str]) -> tuple[int, Dict[str, Any]]:
    request = Request(url, headers={"Accept": "application/json", "User-Agent": USER_AGENT, **headers})
    try:
        with urlopen(request, timeout=10) as response:
            status = response.status
            body = response.read()
    except HTTPError as error:
        status, body = error.code, error.read()
    except (URLError, OSError) as error:
        raise RuntimeError("network") from error
    try:
        decoded = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("invalid response") from error
    if not isinstance(decoded, dict):
        raise RuntimeError("invalid response")
    return status, decoded


def _post_json(url: str, headers: Dict[str, str], body: Optional[Dict[str, Any]] = None) -> tuple[int, Dict[str, Any]]:
    request = Request(url, data=json.dumps(body or {}).encode("utf-8"), method="POST", headers={
        "Accept": "application/json",
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        **headers,
    })
    try:
        with urlopen(request, timeout=10) as response:
            status = response.status
            body = response.read()
    except HTTPError as error:
        status, body = error.code, error.read()
    except (URLError, OSError) as error:
        raise RuntimeError("network") from error
    try:
        decoded = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("invalid response") from error
    if not isinstance(decoded, dict):
        raise RuntimeError("invalid response")
    return status, decoded


def _post_form(url: str, body: Dict[str, str]) -> tuple[int, Dict[str, Any]]:
    request = Request(url, data=urlencode(body).encode("utf-8"), method="POST", headers={
        "Accept": "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
    })
    try:
        with urlopen(request, timeout=10) as response:
            status = response.status
            body = response.read()
    except HTTPError as error:
        status, body = error.code, error.read()
    except (URLError, OSError) as error:
        raise RuntimeError("network") from error
    try:
        decoded = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("invalid response") from error
    if not isinstance(decoded, dict):
        raise RuntimeError("invalid response")
    return status, decoded


def _read_keychain(service: str) -> Optional[str]:
    """Fetch a generic-password secret from the macOS login Keychain.

    Only ever called for a service TokenTelemetry knows a coding agent wrote.
    The first read of an item the user has not yet approved shows a macOS
    consent dialog, so the call is bounded by a timeout: an unanswered prompt
    must degrade to "no credentials", never hang the /quotas request thread.
    """
    if sys.platform != "darwin":
        return None
    try:
        result = subprocess.run(
            ["security", "find-generic-password", "-s", service, "-w"],
            capture_output=True, text=True, timeout=10, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    secret = result.stdout.strip()
    return secret or None


class CodexQuotaProvider:
    provider_id = "codex"
    display_name = "Codex"
    sign_in_hint = "Codex's saved login has expired. Run `codex` and sign in again."
    usage_url = "https://chatgpt.com/backend-api/wham/usage"
    reset_credits_url = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"

    def __init__(
        self,
        home: Optional[Path] = None,
        fetch_json: FetchJSON = _fetch_json,
        environment: Optional[Dict[str, str]] = None,
    ) -> None:
        self.home = home or Path.home()
        self.fetch_json = fetch_json
        self.environment = environment if environment is not None else os.environ

    def _auth_paths(self) -> Iterable[Path]:
        configured = self.environment.get("CODEX_HOME")
        if configured and configured.strip():
            yield Path(configured).expanduser() / "auth.json"
            return
        yield self.home / ".codex" / "auth.json"
        yield self.home / ".config" / "codex" / "auth.json"

    def _auth(self) -> Optional[Dict[str, str]]:
        for path in self._auth_paths():
            try:
                value = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            tokens = value.get("tokens") if isinstance(value, dict) else None
            if not isinstance(tokens, dict):
                continue
            access = tokens.get("access_token")
            if isinstance(access, str) and access.strip():
                account = tokens.get("account_id")
                return {"access": access.strip(), "account": account if isinstance(account, str) else ""}
        return None

    def has_local_credentials(self) -> bool:
        return self._auth() is not None

    def refresh(self, now: datetime) -> QuotaSnapshot:
        auth = self._auth()
        if not auth:
            raise RuntimeError(NOT_SIGNED_IN)
        headers = {"Authorization": f"Bearer {auth['access']}", "User-Agent": "TokenTelemetry"}
        if auth["account"]:
            headers["ChatGPT-Account-Id"] = auth["account"]
        status, payload = self.fetch_json(self.usage_url, headers)
        if status in (401, 403):
            raise RuntimeError(LOGIN_REJECTED)
        if not 200 <= status < 300:
            raise RuntimeError("usage request failed")

        resources = self._resources(payload, now)
        try:
            reset_status, reset_payload = self.fetch_json(
                self.reset_credits_url,
                {**headers, "OpenAI-Beta": "codex-1", "originator": "Codex Desktop"},
            )
        except RuntimeError:
            reset_status, reset_payload = 0, {}
        self._add_reset_credits(resources, payload, reset_payload if 200 <= reset_status < 300 else {})
        return QuotaSnapshot(
            provider_id=self.provider_id,
            display_name=self.display_name,
            plan={"prolite": "Pro 5x", "pro": "Pro 20x"}.get(str(payload.get("plan_type", "")).lower(), _title(payload.get("plan_type"))),
            fetched_at=now,
            resources=resources,
        )

    @staticmethod
    def _window_resource(window: Dict[str, Any], now: datetime) -> Optional[QuotaResource]:
        used = _number(window.get("used_percent"))
        if used is None:
            return None
        reset = _date(window.get("reset_at"))
        after = _number(window.get("reset_after_seconds"))
        if reset is None and after is not None:
            reset = now + timedelta(seconds=after)
        period = _number(window.get("limit_window_seconds"))
        return QuotaResource(
            kind="consumption", unit="percent", used=min(100.0, max(0.0, used)), limit=100,
            resets_at=reset, window_seconds=period,
        )

    def _resources(self, payload: Dict[str, Any], now: datetime) -> Dict[str, QuotaResource]:
        resources: Dict[str, QuotaResource] = {}
        rate_limit = payload.get("rate_limit")
        if isinstance(rate_limit, dict):
            for fallback_key, fallback_name in (("primary_window", "session"), ("secondary_window", "weekly")):
                window = rate_limit.get(fallback_key)
                if not isinstance(window, dict):
                    continue
                resource = self._window_resource(window, now)
                if not resource:
                    continue
                period = resource.window_seconds
                key = "session" if period and abs(period - 18_000) < 60 else "weekly" if period and abs(period - 604_800) < 60 else fallback_name
                resources[key] = resource
        extras = payload.get("additional_rate_limits")
        if isinstance(extras, list):
            for entry in extras:
                if not isinstance(entry, dict) or "spark" not in f"{entry.get('limit_name', '')} {entry.get('metered_feature', '')}".lower():
                    continue
                rate_limit = entry.get("rate_limit")
                if not isinstance(rate_limit, dict):
                    continue
                for source, key in (("primary_window", "spark"), ("secondary_window", "sparkWeekly")):
                    if isinstance(rate_limit.get(source), dict):
                        resource = self._window_resource(rate_limit[source], now)
                        if resource:
                            resources[key] = resource
                break
        credits = payload.get("credits")
        if isinstance(credits, dict):
            balance = _number(credits.get("balance"))
            if balance is not None:
                resources["credits"] = QuotaResource(kind="balance", unit="credits", available=balance)
            elif credits.get("has_credits") is False:
                resources["credits"] = QuotaResource(kind="balance", unit="credits", available=0)
        return resources

    @staticmethod
    def _add_reset_credits(resources: Dict[str, QuotaResource], usage: Dict[str, Any], dedicated: Dict[str, Any]) -> None:
        source = dedicated if _number(dedicated.get("available_count")) is not None else usage.get("rate_limit_reset_credits")
        if not isinstance(source, dict):
            return
        count = _number(source.get("available_count"))
        if count is None or count < 0:
            return
        expiries = []
        # The usage response is authoritative for the count when the optional
        # endpoint omits it, but a successful dedicated response can still add
        # per-credit expiry details. Keep both rather than discarding useful
        # reset timing just because one optional scalar was absent.
        credits = dedicated.get("credits") if isinstance(dedicated.get("credits"), list) else source.get("credits")
        if isinstance(credits, list):
            for credit in credits:
                if not isinstance(credit, dict) or credit.get("status") not in (None, "available"):
                    continue
                parsed = _date(credit.get("expires_at"))
                if parsed:
                    expiries.append(parsed)
        resources["rateLimitResets"] = QuotaResource(
            kind="balance", unit="resets", available=float(int(count)), expires_at=expiries,
        )


class ClaudeQuotaProvider:
    """Read a Claude Code OAuth session and map Anthropic's native usage response.

    Claude Code keeps the same ``claudeAiOauth`` blob in one of two places. On
    Linux and Windows it is a file; on macOS the CLI stores it in the login
    Keychain and no file exists, which is why a file-only probe reported a
    signed-in user as signed out. Both sources are read here, file first.

    ``~/.claude.json`` also caches a ``cachedUsageUtilization`` block, but it is
    only rewritten when the CLI next talks to the API and is routinely days old,
    so it is used as a clearly-marked fallback rather than a live reading.
    """

    provider_id = "claude"
    display_name = "Claude Code"
    sign_in_hint = "Claude Code's saved login has expired. Run `claude` and sign in again."
    usage_url = "https://api.anthropic.com/api/oauth/usage"
    keychain_service = "Claude Code-credentials"

    def __init__(
        self,
        home: Optional[Path] = None,
        fetch_json: FetchJSON = _fetch_json,
        environment: Optional[Dict[str, str]] = None,
        read_keychain: Optional[Callable[[str], Optional[str]]] = None,
    ) -> None:
        self.home = home or Path.home()
        self.fetch_json = fetch_json
        self.environment = environment if environment is not None else os.environ
        self.read_keychain = read_keychain if read_keychain is not None else _read_keychain

    def _credentials_path(self) -> Path:
        configured = self.environment.get("CLAUDE_CONFIG_DIR")
        if configured and configured.strip():
            return Path(configured).expanduser() / ".credentials.json"
        return self.home / ".claude" / ".credentials.json"

    def _raw_credentials(self) -> Iterable[Any]:
        try:
            yield json.loads(self._credentials_path().read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            pass
        secret = self.read_keychain(self.keychain_service)
        if secret:
            try:
                yield json.loads(secret)
            except json.JSONDecodeError:
                pass

    def _auth(self) -> Optional[Dict[str, str]]:
        for raw in self._raw_credentials():
            oauth = raw.get("claudeAiOauth") if isinstance(raw, dict) else None
            if not isinstance(oauth, dict):
                continue
            token = oauth.get("accessToken")
            if not isinstance(token, str) or not token.strip():
                continue
            metadata = {"access": token.strip()}
            expiry = _number(oauth.get("expiresAt"))
            if expiry is not None:
                metadata["expiresAt"] = str(expiry)
            for source, destination in (("subscriptionType", "subscription"), ("rateLimitTier", "tier")):
                value = oauth.get(source)
                if isinstance(value, str) and value.strip():
                    metadata[destination] = value.strip()
            return metadata
        return None

    def has_local_credentials(self) -> bool:
        return self._auth() is not None

    def refresh(self, now: datetime) -> QuotaSnapshot:
        auth = self._auth()
        if not auth:
            raise RuntimeError(NOT_SIGNED_IN)
        status, payload = self.fetch_json(self.usage_url, {
            "Authorization": f"Bearer {auth['access']}",
            "anthropic-beta": "oauth-2025-04-20",
            "User-Agent": "TokenTelemetry",
        })
        if status in (401, 403):
            raise RuntimeError(LOGIN_REJECTED)
        if not 200 <= status < 300:
            raise RuntimeError("usage request failed")
        resources: Dict[str, QuotaResource] = {}
        for source, key, duration in (
            ("five_hour", "session", 5 * 60 * 60),
            ("seven_day", "weekly", 7 * 24 * 60 * 60),
            ("seven_day_sonnet", "sonnetWeekly", 7 * 24 * 60 * 60),
        ):
            window = payload.get(source)
            if not isinstance(window, dict):
                continue
            used = _number(window.get("utilization"))
            if used is not None:
                resources[key] = QuotaResource(
                    kind="consumption", unit="percent", used=min(100, max(0, used)), limit=100,
                    resets_at=_date(window.get("resets_at")), window_seconds=duration,
                )
        extra = payload.get("extra_usage")
        if isinstance(extra, dict) and extra.get("is_enabled") is True:
            cents = _number(extra.get("used_credits"))
            limit_cents = _number(extra.get("monthly_limit"))
            if cents is not None:
                resources["extraUsage"] = QuotaResource(
                    kind="spend", unit="usd", used=max(0, cents) / 100,
                    limit=max(0, limit_cents) / 100 if limit_cents is not None else None,
                    window_seconds=30 * 24 * 60 * 60, estimated=limit_cents is None,
                )
        plan = _title(auth.get("subscription"))
        tier = auth.get("tier", "")
        import re
        match = re.search(r"(\d+x)", tier)
        if plan and match:
            plan = f"{plan} {match.group(1)}"
        return QuotaSnapshot(self.provider_id, self.display_name, now, resources, plan)


def _opencode_data_dirs(home: Path, environment: Dict[str, str]) -> List[Path]:
    dirs: List[Path] = []
    data_dir_override = (environment.get("OPENCODE_DATA_DIR") or "").strip()
    xdg = (environment.get("XDG_DATA_HOME") or "").strip()
    if data_dir_override:
        dirs.append(Path(data_dir_override).expanduser())
    elif xdg:
        dirs.append(Path(xdg).expanduser() / "opencode")
    default = home / ".local" / "share" / "opencode"
    if default not in dirs:
        dirs.append(default)
    return dirs


def _opencode_credentials(home: Path, environment: Dict[str, str], integration: str) -> Iterable[Dict[str, Any]]:
    """Yield the logins OpenCode saved for one integration, best first.

    OpenCode 2.x keeps logins in the ``credential`` table of its database and
    never writes ``auth.json``; 1.x used only that file. An upgraded install
    can have both, with the file left behind, so the database goes first.
    """
    dirs = _opencode_data_dirs(home, environment)
    for directory in dirs:
        # Non-default release channels name the file opencode-<channel>.db.
        try:
            databases = sorted(directory.glob("opencode*.db"), key=lambda path: (path.name != "opencode.db", path.name))
        except OSError:
            continue
        for database in databases:
            try:
                with closing(sqlite3.connect(f"{database.absolute().as_uri()}?mode=ro", uri=True, timeout=2)) as connection:
                    connection.row_factory = sqlite3.Row
                    rows = [dict(row) for row in connection.execute(
                        "SELECT * FROM credential WHERE integration_id = ?", (integration,),
                    )]
            except sqlite3.Error:
                continue  # 1.x database without the table, or unreadable
            # OpenCode's own choice: the active login, else the newest.
            rows.sort(key=lambda row: (bool(row.get("active")), row.get("time_created") or 0), reverse=True)
            for row in rows:
                try:
                    value = json.loads(row.get("value") or "")
                except (TypeError, ValueError):
                    continue
                if isinstance(value, dict):
                    yield value
    for directory in dirs:
        try:
            raw = json.loads((directory / "auth.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        entry = raw.get(integration) if isinstance(raw, dict) else None
        if isinstance(entry, dict):
            yield entry


class OpenCodeQuotaProvider:
    provider_id = "opencode"
    display_name = "OpenCode"
    sign_in_hint = "OpenCode's saved login has expired. Open OpenCode to renew it, or run `opencode auth login` again."
    entitlement_hint = "Signed in to OpenCode, but this workspace has no OpenCode Go plan."
    usage_url = "https://opencode.ai/zen/go/v1/usage"

    def __init__(
        self,
        home: Optional[Path] = None,
        fetch_json: FetchJSON = _fetch_json,
        environment: Optional[Dict[str, str]] = None,
    ) -> None:
        self.home = home or Path.home()
        self.fetch_json = fetch_json
        self.environment = environment if environment is not None else os.environ

    def _api_keys(self) -> List[str]:
        keys: List[str] = []
        for entry in _opencode_credentials(self.home, self.environment, "opencode-go"):
            key = entry.get("key")
            if isinstance(key, str) and key.strip() and key.strip() not in keys:
                keys.append(key.strip())
        return keys

    def _account(self) -> Optional[Dict[str, Any]]:
        """The OpenCode account login, which covers Go without a separate key."""
        for entry in _opencode_credentials(self.home, self.environment, "opencode"):
            metadata = entry.get("metadata")
            if entry.get("type") == "oauth" and isinstance(metadata, dict) and isinstance(metadata.get("orgID"), str):
                return entry
        return None

    def has_local_credentials(self) -> bool:
        return bool(self._api_keys()) or self._account() is not None

    def _account_usage(self, account: Dict[str, Any], now: datetime) -> Dict[str, Any]:
        access = account.get("access")
        expires = _number(account.get("expires"))
        # Only OpenCode may renew this login: refresh tokens rotate, so spending
        # one here would sign the user out of OpenCode itself. 0 = no expiry.
        if not isinstance(access, str) or not access.strip() or (expires and expires <= now.timestamp() * 1000):
            raise RuntimeError(SESSION_EXPIRED)
        metadata = account["metadata"]
        url = self.usage_url
        server = metadata.get("server")
        if isinstance(server, str) and server.strip():
            parts = urlsplit(server.strip())
            if parts.scheme != "https" or not parts.netloc:
                raise RuntimeError("usage request failed")
            url = f"https://{parts.netloc}/zen/go/v1/usage"
        status, payload = self.fetch_json(url, {
            "Authorization": f"Bearer {access.strip()}",
            "x-opencode-org-id": metadata["orgID"],
        })
        if status == 401:
            raise RuntimeError(SESSION_EXPIRED)
        if status == 403:  # signed in, but this workspace has no Go plan
            raise RuntimeError(NOT_ENTITLED)
        if not 200 <= status < 300:
            raise RuntimeError("usage request failed")
        return payload

    def _usage_payload(self, now: datetime) -> Dict[str, Any]:
        keys = self._api_keys()
        account = self._account()
        for key in keys:
            status, payload = self.fetch_json(self.usage_url, {"Authorization": f"Bearer {key}"})
            if status in (401, 403):
                continue  # e.g. a revoked key left in auth.json
            if not 200 <= status < 300:
                raise RuntimeError("usage request failed")
            return payload
        if account is not None:
            return self._account_usage(account, now)
        raise RuntimeError(LOGIN_REJECTED if keys else NOT_SIGNED_IN)

    def refresh(self, now: datetime) -> QuotaSnapshot:
        payload = self._usage_payload(now)
        usage = payload.get("usage")
        if not isinstance(usage, dict):
            raise RuntimeError("invalid response")
        resources: Dict[str, QuotaResource] = {}
        for source, key_name, duration in (
            ("rolling", "session", 5 * 60 * 60),
            ("weekly", "weekly", 7 * 24 * 60 * 60),
            ("monthly", "monthly", 30 * 24 * 60 * 60),
        ):
            window = usage.get(source)
            percent = _number(window.get("percent")) if isinstance(window, dict) else None
            if percent is not None:
                resources[key_name] = QuotaResource(
                    kind="consumption", unit="percent", used=min(100, max(0, percent)), limit=100,
                    resets_at=_date(window.get("resetsAt")), window_seconds=duration,
                )
        if not resources:
            raise RuntimeError("invalid response")
        return QuotaSnapshot(self.provider_id, self.display_name, now, resources)


class CopilotQuotaProvider:
    provider_id = "copilot"
    display_name = "GitHub Copilot"
    sign_in_hint = "The saved GitHub Copilot login has expired. Sign in to Copilot again."
    usage_url = "https://api.github.com/copilot_internal/user"

    def __init__(
        self,
        home: Optional[Path] = None,
        fetch_json: FetchJSON = _fetch_json,
        environment: Optional[Dict[str, str]] = None,
    ) -> None:
        self.home = home or Path.home()
        self.fetch_json = fetch_json
        self.environment = environment if environment is not None else os.environ

    def _token(self) -> Optional[str]:
        for path in (
            self.home / ".config" / "github-copilot" / "apps.json",
            self.home / ".config" / "github-copilot" / "hosts.json",
        ):
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(raw, dict):
                continue
            for host, entry in raw.items():
                token = entry.get("oauth_token") if (host == "github.com" or host.startswith("github.com:")) and isinstance(entry, dict) else None
                if isinstance(token, str) and token.strip():
                    return token.strip()
        hosts = self.home / ".config" / "gh" / "hosts.yml"
        try:
            lines = hosts.read_text(encoding="utf-8").splitlines()
        except OSError:
            lines = []
        in_github = False
        for line in lines:
            if line and not line[0].isspace():
                in_github = line.strip() == "github.com:"
                continue
            if in_github and line.strip().startswith("oauth_token:"):
                token = line.split(":", 1)[1].strip().strip("\"'")
                if token:
                    return token
        return self._opencode_copilot_token()

    def _opencode_copilot_token(self) -> Optional[str]:
        """Use the Copilot token OpenCode stores, when no editor plugin has one.

        Someone who drives Copilot through OpenCode rather than through VS Code
        has a perfectly good local Copilot login, just not where the editor
        plugin keeps it. This is the same class of file as every other source
        here — local, on the user's own machine, read immediately before the
        request — and is documented as a fallback in the design note.
        """
        for entry in _opencode_credentials(self.home, self.environment, "github-copilot"):
            token = entry.get("access")
            if isinstance(token, str) and token.strip():
                return token.strip()
        return None

    def has_local_credentials(self) -> bool:
        return self._token() is not None

    def refresh(self, now: datetime) -> QuotaSnapshot:
        token = self._token()
        if not token:
            raise RuntimeError(NOT_SIGNED_IN)
        status, payload = self.fetch_json(self.usage_url, {
            "Authorization": f"token {token}",
            "Editor-Version": "vscode/1.96.2",
            "Editor-Plugin-Version": "copilot-chat/0.26.7",
            "User-Agent": "GitHubCopilotChat/0.26.7",
            "X-Github-Api-Version": "2025-04-01",
        })
        if status in (401, 403):
            raise RuntimeError(LOGIN_REJECTED)
        if not 200 <= status < 300:
            raise RuntimeError("usage request failed")
        reset = _date(payload.get("quota_reset_date")) or _date(payload.get("limited_user_reset_date"))
        resources: Dict[str, QuotaResource] = {}
        snapshots = payload.get("quota_snapshots")
        if isinstance(snapshots, dict):
            for source, key in (("premium_interactions", "credits"), ("chat", "chat"), ("completions", "completions")):
                entry = snapshots.get(source)
                if not isinstance(entry, dict) or entry.get("unlimited") is True:
                    continue
                entitlement, remaining = _number(entry.get("entitlement")), _number(entry.get("remaining"))
                if entitlement is None or entitlement <= 0 or entitlement == -1 or remaining == -1:
                    continue
                resources[key] = QuotaResource(
                    kind="consumption", unit="percent", used=min(100, max(0, 100 - (remaining / entitlement) * 100)),
                    limit=100, resets_at=reset, window_seconds=30 * 24 * 60 * 60,
                )
                if source == "premium_interactions" and entry.get("overage_permitted") is True:
                    resources["extraUsage"] = QuotaResource(
                        kind="usage", unit="credits", used=max(0, _number(entry.get("overage_count")) or 0),
                        estimated=True,
                    )
        if not resources:
            limited = payload.get("limited_user_quotas")
            monthly = payload.get("monthly_quotas")
            if isinstance(limited, dict) and isinstance(monthly, dict):
                for key in ("chat", "completions"):
                    remaining, total = _number(limited.get(key)), _number(monthly.get(key))
                    if remaining is not None and total and total > 0:
                        resources[key] = QuotaResource(
                            kind="consumption", unit="percent", used=min(100, max(0, (total - remaining) / total * 100)),
                            limit=100, resets_at=reset, window_seconds=30 * 24 * 60 * 60,
                        )
        if not resources and payload.get("token_based_billing") is not True:
            raise RuntimeError("invalid response")
        return QuotaSnapshot(self.provider_id, self.display_name, now, resources, _title(payload.get("copilot_plan")))


class CursorQuotaProvider:
    """Read Cursor's local VS Code state database and its dashboard quota API.

    Cursor also keeps credentials in Keychain on some installations. The state
    database is intentionally the only source here: it is a read-only, local
    probe that never causes a Keychain prompt or changes an installed session.
    """

    provider_id = "cursor"
    display_name = "Cursor"
    sign_in_hint = "Cursor's saved session has expired. Sign in again in the Cursor app."
    usage_url = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage"

    def __init__(self, home: Optional[Path] = None, post_json: FetchJSON = _post_json) -> None:
        self.home = home or Path.home()
        self.post_json = post_json

    @property
    def _state_path(self) -> Path:
        return self.home / "Library" / "Application Support" / "Cursor" / "User" / "globalStorage" / "state.vscdb"

    def _state_value(self, key: str) -> Optional[str]:
        if not self._state_path.exists():
            return None
        try:
            with sqlite3.connect(f"file:{self._state_path}?mode=ro", uri=True) as connection:
                row = connection.execute("SELECT value FROM ItemTable WHERE key = ? LIMIT 1", (key,)).fetchone()
        except sqlite3.Error:
            return None
        value = row[0] if row else None
        return value.strip() if isinstance(value, str) and value.strip() else None

    def _auth(self) -> Optional[Dict[str, str]]:
        access = self._state_value("cursorAuth/accessToken")
        if not access:
            return None
        membership = self._state_value("cursorAuth/stripeMembershipType")
        return {"access": access, "membership": membership or ""}

    def has_local_credentials(self) -> bool:
        return self._auth() is not None

    @staticmethod
    def _expired(token: str, now: datetime) -> bool:
        """Read the session JWT's own ``exp`` claim before spending a request.

        Cursor leaves the last token in its state database after it lapses, so a
        stale entry is indistinguishable from a live one until the server
        answers ERROR_NOT_LOGGED_IN. The claim is only read to decide whether
        asking is worthwhile; the signature is never trusted for anything.
        """
        parts = token.split(".")
        if len(parts) != 3:
            return False
        payload = parts[1] + "=" * (-len(parts[1]) % 4)
        try:
            claims = json.loads(base64.urlsafe_b64decode(payload).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return False
        expiry = _number(claims.get("exp")) if isinstance(claims, dict) else None
        return expiry is not None and expiry <= now.timestamp()

    @staticmethod
    def _cycle(value: Dict[str, Any]) -> tuple[Optional[datetime], Optional[float]]:
        start, end = _number(value.get("billingCycleStart")), _number(value.get("billingCycleEnd"))
        if end is None:
            return None, None
        # Cursor's dashboard RPC uses epoch milliseconds. Do not guess a reset
        # when the response no longer contains those documented bounds.
        reset = datetime.fromtimestamp(end / 1000, tz=timezone.utc)
        return reset, (end - start) / 1000 if start is not None and end > start else None

    def refresh(self, now: datetime) -> QuotaSnapshot:
        auth = self._auth()
        if not auth:
            raise RuntimeError(NOT_SIGNED_IN)
        if self._expired(auth["access"], now):
            raise RuntimeError(SESSION_EXPIRED)
        status, payload = self.post_json(self.usage_url, {
            "Authorization": f"Bearer {auth['access']}",
            "Connect-Protocol-Version": "1",
        })
        if status in (401, 403):
            raise RuntimeError(SESSION_EXPIRED)
        if not 200 <= status < 300 or payload.get("enabled") is False:
            raise RuntimeError("usage request failed")

        reset, duration = self._cycle(payload)
        resources: Dict[str, QuotaResource] = {}
        usage = payload.get("planUsage")
        if isinstance(usage, dict):
            total = _number(usage.get("totalPercentUsed"))
            if total is None:
                limit, spent = _number(usage.get("limit")), _number(usage.get("totalSpend"))
                total = (spent / limit * 100) if limit and limit > 0 and spent is not None else None
            for source, key in ((total, "monthly"), (_number(usage.get("autoPercentUsed")), "cursorModels"), (_number(usage.get("apiPercentUsed")), "otherModels")):
                if source is not None:
                    resources[key] = QuotaResource(
                        kind="consumption", unit="percent", used=min(100, max(0, source)), limit=100,
                        resets_at=reset, window_seconds=duration,
                    )
        spend = payload.get("spendLimitUsage")
        if isinstance(spend, dict):
            # A present individual field of 0 is a real reading, not an absent one:
            # `or` treats it as falsy and substitutes the team pool's figure instead.
            individual_limit = _number(spend.get("individualLimit"))
            individual_remaining = _number(spend.get("individualRemaining"))
            individual_used = _number(spend.get("individualUsed"))
            limit = individual_limit if individual_limit is not None else _number(spend.get("pooledLimit"))
            remaining = individual_remaining if individual_remaining is not None else _number(spend.get("pooledRemaining"))
            used = individual_used if individual_used is not None else _number(spend.get("pooledUsed"))
            if used is None and limit is not None and remaining is not None:
                used = max(0, limit - remaining)
            if used is not None:
                resources["onDemand"] = QuotaResource(
                    kind="spend", unit="usd", used=max(0, used) / 100,
                    limit=max(0, limit) / 100 if limit is not None else None,
                    resets_at=reset, window_seconds=duration,
                )
        if not resources:
            raise RuntimeError("invalid response")
        return QuotaSnapshot(self.provider_id, self.display_name, now, resources, _title(auth["membership"]))


class GrokQuotaProvider:
    provider_id = "grok"
    display_name = "Grok Code Fast"
    sign_in_hint = "Grok's saved login has expired. Run `grok` and sign in again."
    billing_url = "https://cli-chat-proxy.grok.com/v1/billing?format=credits"
    settings_url = "https://cli-chat-proxy.grok.com/v1/settings"

    token_url = "https://auth.x.ai/oauth2/token"

    def __init__(
        self,
        home: Optional[Path] = None,
        fetch_json: FetchJSON = _fetch_json,
        post_form: Callable[[str, Dict[str, str]], tuple[int, Dict[str, Any]]] = _post_form,
    ) -> None:
        self.home = home or Path.home()
        self.fetch_json = fetch_json
        self.post_form = post_form

    def _auth(self) -> Optional[Dict[str, Any]]:
        try:
            raw = json.loads((self.home / ".grok" / "auth.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(raw, dict):
            return None
        for entry in raw.values():
            token = entry.get("key") if isinstance(entry, dict) else None
            if isinstance(token, str) and token.strip():
                return entry
        return None

    def has_local_credentials(self) -> bool:
        return self._auth() is not None

    def _refreshed_token(self, entry: Dict[str, Any]) -> Optional[str]:
        """Exchange the stored refresh token for a live one, in memory only.

        The Grok CLI's access token lasts six hours, so a machine that has not
        run Grok today always holds a dead one. ``~/.grok/auth.json`` is never
        rewritten: mutating another agent's session file could log the user out
        of their own CLI, so the fresh token lives only for this request.

        That is only safe because x.ai's rotation is non-invalidating. It does
        return a new refresh token each time, but the stored one keeps working
        (verified by replaying the same token twice: both calls answer 200). A
        provider that invalidated on use would need the opposite design, since
        discarding the rotated token would break the user's own CLI.
        """
        refresh, client = entry.get("refresh_token"), entry.get("oidc_client_id")
        if not isinstance(refresh, str) or not refresh.strip() or not isinstance(client, str) or not client.strip():
            return None
        try:
            status, payload = self.post_form(self.token_url, {
                "grant_type": "refresh_token",
                "refresh_token": refresh.strip(),
                "client_id": client.strip(),
            })
        except RuntimeError:
            return None
        token = payload.get("access_token") if 200 <= status < 300 else None
        return token.strip() if isinstance(token, str) and token.strip() else None

    def _access_token(self, entry: Dict[str, Any], now: datetime) -> tuple[str, bool]:
        stored = str(entry.get("key") or "").strip()
        expiry = _date(entry.get("expires_at"))
        if expiry is None or expiry > now:
            return stored, False
        return self._refreshed_token(entry) or stored, True

    def refresh(self, now: datetime) -> QuotaSnapshot:
        entry = self._auth()
        if not entry:
            raise RuntimeError(NOT_SIGNED_IN)
        token, was_stale = self._access_token(entry, now)
        headers = {"Authorization": f"Bearer {token}", "X-XAI-Token-Auth": "xai-grok-cli"}
        status, payload = self.fetch_json(self.billing_url, headers)
        if status in (401, 403):
            raise RuntimeError(SESSION_EXPIRED if was_stale else LOGIN_REJECTED)
        if not 200 <= status < 300:
            raise RuntimeError("usage request failed")
        config = payload.get("config")
        period = config.get("currentPeriod") if isinstance(config, dict) else None
        if not isinstance(config, dict) or not isinstance(period, dict):
            raise RuntimeError("invalid response")
        start, end = _date(period.get("start")), _date(period.get("end"))
        if period.get("type") != "USAGE_PERIOD_TYPE_WEEKLY" or not start or not end or end <= start:
            raise RuntimeError("invalid response")
        percent = _number(config.get("creditUsagePercent"))
        if percent is None:
            raise RuntimeError("invalid response")
        try:
            settings_status, settings = self.fetch_json(self.settings_url, headers)
        except RuntimeError:
            settings_status, settings = 0, {}
        plan = settings.get("subscription_tier_display") if 200 <= settings_status < 300 else None
        return QuotaSnapshot(
            self.provider_id, self.display_name, now,
            {"weekly": QuotaResource(
                kind="consumption", unit="percent", used=min(100, max(0, percent)), limit=100,
                resets_at=end, window_seconds=(end - start).total_seconds(),
            )},
            plan if isinstance(plan, str) and plan.strip() else None,
        )


def _gemini_cli_roots(home: Path, environment: Dict[str, str]) -> Iterable[Path]:
    """Plausible install roots for the @google/gemini-cli package."""
    seen: set[Path] = set()
    candidates = [
        home / ".nvm" / "versions" / "node",
        Path("/opt/homebrew/lib/node_modules"),
        Path("/usr/local/lib/node_modules"),
        home / ".npm-global" / "lib" / "node_modules",
    ]
    for base in candidates:
        if not base.exists():
            continue
        roots = [base] if base.name == "node_modules" else [
            version / "lib" / "node_modules" for version in sorted(base.iterdir()) if version.is_dir()
        ]
        for root in roots:
            package = root / "@google" / "gemini-cli"
            if package.exists() and package not in seen:
                seen.add(package)
                yield package


def _lacks_code_assist_licence(payload: Dict[str, Any]) -> bool:
    """Tell "this account has no Code Assist entitlement" from "bad token".

    Google answers both with 403. The individual free tier was retired in favour
    of Antigravity, so an ordinary personal Gemini CLI login now returns
    SUBSCRIPTION_REQUIRED — an accurate account state, not a failure to fix.
    """
    error = payload.get("error")
    if not isinstance(error, dict):
        return False
    if str(error.get("status")) == "PERMISSION_DENIED" and "license" in str(error.get("message", "")).lower():
        return True
    for detail in error.get("details", []) if isinstance(error.get("details"), list) else []:
        if isinstance(detail, dict) and detail.get("reason") in ("SUBSCRIPTION_REQUIRED", "UNSUPPORTED_CLIENT"):
            return True
    return False


class GeminiQuotaProvider:
    """Read Gemini CLI OAuth credentials and Google Code Assist quota RPCs.

    The access token in ``~/.gemini/oauth_creds.json`` is short lived. When it
    has expired, it is refreshed in memory with Google's token endpoint using
    the OAuth client that ships inside the public Gemini CLI. The credentials
    file itself is never modified, so the agent's own session state is left
    untouched.
    """

    provider_id = "gemini"
    display_name = "Gemini CLI"
    sign_in_hint = "Gemini's saved login has expired. Run `gemini` and sign in again."
    entitlement_hint = ("This Google account has no Gemini Code Assist licence, so there is no quota to read. "
                        "The individual free tier was retired in favour of Antigravity.")
    assist_url = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"
    usage_url = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota"
    token_url = "https://oauth2.googleapis.com/token"
    # The installed CLI's own OAuth client. Google issues a "secret" to
    # installed apps that is not actually confidential, but committing one to a
    # public repository trips secret scanning and reads like a real leak, so it
    # is located in the installed bundle at run time instead of being vendored.
    # No CLI on the machine simply means no refresh, and an expired session is
    # reported as such.
    client_id = "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com"
    client_secret_pattern = "GOCSPX-[A-Za-z0-9_-]{16,}"

    def __init__(
        self,
        home: Optional[Path] = None,
        post_json: Callable[..., tuple[int, Dict[str, Any]]] = _post_json,
        post_form: Callable[[str, Dict[str, str]], tuple[int, Dict[str, Any]]] = _post_form,
        environment: Optional[Dict[str, str]] = None,
    ) -> None:
        self.home = home or Path.home()
        self.post_json = post_json
        self.post_form = post_form
        self.environment = environment if environment is not None else os.environ
        self._cached_secret: Optional[str] = None

    def _credential_paths(self) -> Iterable[Path]:
        yield self.home / ".gemini" / "oauth_creds.json"
        yield self.home / ".config" / "gemini" / "oauth_creds.json"

    def _auth(self) -> Optional[Dict[str, Any]]:
        for path in self._credential_paths():
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            access = raw.get("access_token") if isinstance(raw, dict) else None
            if isinstance(access, str) and access.strip():
                return raw
        return None

    def has_local_credentials(self) -> bool:
        return self._auth() is not None

    def _client_secret(self) -> Optional[str]:
        """Find the installed Gemini CLI's OAuth client secret on disk.

        Only files belonging to the CLI's own bundle are searched, and only for
        the constant that pairs with ``client_id``; nothing is written back.
        """
        if self._cached_secret is not None:
            return self._cached_secret or None
        pattern = re.compile(self.client_secret_pattern)
        for root in _gemini_cli_roots(self.home, self.environment):
            for path in sorted(root.glob("**/*.js"))[:400]:
                try:
                    text = path.read_text(encoding="utf-8", errors="ignore")
                except OSError:
                    continue
                if self.client_id not in text:
                    continue
                match = pattern.search(text)
                if match:
                    self._cached_secret = match.group(0)
                    return self._cached_secret
        self._cached_secret = ""
        return None

    def _refreshed_token(self, refresh_token: Any) -> Optional[str]:
        secret = self._client_secret()
        if not isinstance(refresh_token, str) or not refresh_token.strip() or not secret:
            return None
        try:
            status, payload = self.post_form(self.token_url, {
                "client_id": self.client_id,
                "client_secret": secret,
                "refresh_token": refresh_token.strip(),
                "grant_type": "refresh_token",
            })
        except RuntimeError:
            return None
        token = payload.get("access_token") if 200 <= status < 300 else None
        return token.strip() if isinstance(token, str) and token.strip() else None

    def _access_token(self, credentials: Dict[str, Any], now: datetime) -> tuple[str, bool]:
        """Return a usable token and whether the stored one had already lapsed.

        A failed refresh previously fell back to the dead token silently, so an
        unrefreshable session was reported as a rejected login. The staleness
        flag keeps those two outcomes distinguishable.
        """
        token = str(credentials.get("access_token")).strip()
        expiry = _number(credentials.get("expiry_date"))
        if expiry is None or expiry / 1000 > now.timestamp():
            return token, False
        return self._refreshed_token(credentials.get("refresh_token")) or token, True

    def _project_and_tier(self, headers: Dict[str, str]) -> tuple[Optional[str], Optional[str]]:
        configured = self.environment.get("GOOGLE_CLOUD_PROJECT") or self.environment.get("GOOGLE_CLOUD_PROJECT_ID")
        project = configured.strip() if isinstance(configured, str) and configured.strip() else None
        try:
            status, payload = self.post_json(self.assist_url, headers, {
                "metadata": {"ideType": "IDE_UNSPECIFIED", "platform": "PLATFORM_UNSPECIFIED", "pluginType": "GEMINI"},
            })
        except RuntimeError:
            return project, None
        if not 200 <= status < 300:
            return project, None
        discovered = payload.get("cloudaicompanionProject")
        if isinstance(discovered, str) and discovered.strip():
            project = discovered.strip()
        tier = payload.get("currentTier")
        name = tier.get("name") or tier.get("id") if isinstance(tier, dict) else None
        return project, name if isinstance(name, str) and name.strip() else None

    def refresh(self, now: datetime) -> QuotaSnapshot:
        credentials = self._auth()
        if not credentials:
            raise RuntimeError(NOT_SIGNED_IN)
        token, was_stale = self._access_token(credentials, now)
        headers = {"Authorization": f"Bearer {token}"}
        project, tier = self._project_and_tier(headers)
        status, payload = self.post_json(self.usage_url, headers, {"project": project} if project else {})
        if status == 403 and _lacks_code_assist_licence(payload):
            raise RuntimeError(NOT_ENTITLED)
        if status in (401, 403):
            raise RuntimeError(SESSION_EXPIRED if was_stale else LOGIN_REJECTED)
        if not 200 <= status < 300:
            raise RuntimeError("usage request failed")
        buckets = payload.get("buckets")
        if not isinstance(buckets, list):
            raise RuntimeError("invalid response")
        # Buckets repeat per token type; the lowest remaining fraction is the
        # binding constraint for the model, so keep that one.
        fractions: Dict[str, float] = {}
        resets: Dict[str, datetime] = {}
        for bucket in buckets:
            if not isinstance(bucket, dict):
                continue
            model = bucket.get("modelId")
            fraction = _number(bucket.get("remainingFraction"))
            if not isinstance(model, str) or not model.strip() or fraction is None:
                continue
            model = model.strip()
            if model not in fractions or fraction < fractions[model]:
                fractions[model] = fraction
                reset = _date(bucket.get("resetTime"))
                if reset:
                    resets[model] = reset
        resources = {
            model: QuotaResource(
                kind="consumption", unit="percent",
                used=min(100.0, max(0.0, (1.0 - fraction) * 100)), limit=100,
                resets_at=resets.get(model),
            )
            for model, fraction in sorted(fractions.items())
        }
        return QuotaSnapshot(self.provider_id, self.display_name, now, resources, _title(tier))


class StaticQuotaProvider:
    """An explicitly visible harness with no safe native quota source yet."""

    def __init__(self, provider_id: str, display_name: str, detail: str) -> None:
        self.provider_id = provider_id
        self.display_name = display_name
        self.detail = detail

    def has_local_credentials(self) -> bool:
        return False

    def refresh(self, now: datetime) -> QuotaSnapshot:
        raise RuntimeError("unsupported")

    def capability(self) -> Dict[str, str]:
        return {"displayName": self.display_name, "state": "notSupported", "detail": self.detail}


def _classify(provider: Any, error: Exception) -> tuple[str, str]:
    """Turn a refresh failure into a state the dashboard can act on."""
    reason = str(error)
    if reason == NOT_SIGNED_IN:
        return "notSignedIn", "No local credentials found."
    if reason == SESSION_EXPIRED:
        hint = getattr(provider, "sign_in_hint", None)
        return "sessionExpired", hint or "The saved login has expired. Sign in with this agent again."
    if reason == NOT_ENTITLED:
        hint = getattr(provider, "entitlement_hint", None)
        return "notEntitled", hint or "This account has no plan quota to report."
    if reason == LOGIN_REJECTED:
        return "notSignedIn", "The saved login was rejected. Sign in with this agent again."
    return "refreshFailed", "Could not refresh quota data."


class QuotaService:
    def __init__(
        self,
        providers: Iterable[QuotaProvider],
        cache_path: Optional[Path] = None,
        now: Callable[[], datetime] = _utc_now,
    ) -> None:
        self.providers = list(providers)
        self.cache_path = cache_path or data_dir() / "quotas.json"
        self.now = now
        self._snapshots: Dict[str, QuotaSnapshot] = {}
        self._loaded = False
        self._lock = threading.Lock()

    def collect(self, force: bool = False) -> Dict[str, Any]:
        with self._lock:
            # The interprocess lock guards *refreshing and writing*, not
            # reading: writes are atomic replaces, so a read sees either the
            # prior complete cache or the next one. It exists so two processes
            # (dashboard + menubar) don't fetch the same quotas twice or
            # overwrite a newer snapshot with an older one.
            #
            # A caller that loses the race does neither of those things: it
            # reads the cache and returns. So a background poll should not
            # queue behind a refresh it is not going to perform. Waiting the
            # full timeout blocked the response for that long and then served
            # the very same file it could have read immediately, which blanked
            # the Plan-limits UI for no reason. Poll with no wait; an explicit
            # refresh still waits, because someone is watching that one.
            #
            # Each snapshot already carries fetchedAt / expiresAt / stale, so the
            # caller can see for itself how old the numbers are. The lost lock
            # is reported only when there is no fresh snapshot to serve, or
            # when an explicit refresh timed out: a response with nothing
            # current and no errors reads as "no agents configured".
            with _CacheFileLock(
                self.cache_path,
                timeout=CACHE_LOCK_TIMEOUT_SECONDS if force else 0,
            ) as acquired:
                if not acquired:
                    # Another process is still collecting. Its atomic replace
                    # means this read is either the prior complete cache or the
                    # next complete cache; never write a competing snapshot.
                    self._load(reload=True)
                    #
                    # Not refreshing is an error, not an empty result. With no
                    # snapshot the response is otherwise indistinguishable from
                    # "no agents configured"; with only stale ones the menu
                    # bar, which hides stale rows, would say "No quota data".
                    #
                    # A background poll that still has a fresh snapshot to
                    # serve stays quiet (the ordinary case: nothing is wrong
                    # and the numbers are current). An explicit refresh that
                    # timed out always says so, because someone asked for it.
                    lost_at = self.now()
                    has_fresh = any(
                        lost_at < snapshot.fetched_at + FRESHNESS
                        for snapshot in self._snapshots.values()
                    )
                    errors: List[Dict[str, str]] = []
                    if force or not has_fresh:
                        errors.append({
                            "providerId": "quotaCache",
                            "message": (
                                "Another process is refreshing the quota cache, so "
                                "the last stored snapshot was not refreshed."
                                if self._snapshots else
                                "Another process is refreshing the quota "
                                "cache and no snapshot has been stored yet."
                            ),
                        })
                    return self._wire(lost_at, errors)

                # Reload *inside* the process lock. A long-lived dashboard or
                # menubar instance may have loaded a stale cache before another
                # instance refreshed it, and must not overwrite that newer file.
                self._load(reload=True)
                generated_at = self.now()
                errors = []
                capabilities: Dict[str, Dict[str, str]] = {}
                for provider in self.providers:
                    current = self._snapshots.get(provider.provider_id)
                    explicit = getattr(provider, "capability", None)
                    if callable(explicit):
                        capabilities[provider.provider_id] = explicit()
                        continue
                    is_fresh = current and generated_at < current.fetched_at + FRESHNESS
                    if not force and is_fresh:
                        capabilities[provider.provider_id] = {"displayName": provider.display_name, "state": "available"}
                        continue
                    if not provider.has_local_credentials():
                        capabilities[provider.provider_id] = {
                            "displayName": provider.display_name,
                            "state": "notSignedIn",
                            "detail": "No local credentials found.",
                        }
                        continue
                    try:
                        self._snapshots[provider.provider_id] = provider.refresh(generated_at)
                        capabilities[provider.provider_id] = {"displayName": provider.display_name, "state": "available"}
                    except Exception as error:
                        state, detail = _classify(provider, error)
                        capabilities[provider.provider_id] = {
                            "displayName": provider.display_name, "state": state, "detail": detail,
                        }
                        # A signed-out, expired or unlicensed account is a fact about
                        # the account, not a fault. Only a genuine fetch failure gets
                        # an error row, so the dashboard's warning stays meaningful.
                        if state == "refreshFailed":
                            errors.append({"providerId": provider.provider_id, "message": detail})
                self._save(generated_at)
                return self._wire(generated_at, errors, capabilities)

    def _wire(
        self,
        generated_at: datetime,
        errors: List[Dict[str, str]],
        capabilities: Optional[Dict[str, Dict[str, str]]] = None,
    ) -> Dict[str, Any]:
        return {
            "schema": SCHEMA,
            "generatedAt": _iso(generated_at),
            "providers": {
                provider_id: snapshot.wire(generated_at)
                for provider_id, snapshot in sorted(self._snapshots.items())
            },
            "errors": errors,
            "capabilities": dict(sorted((capabilities or {}).items())),
        }

    def _load(self, reload: bool = False) -> None:
        if self._loaded and not reload:
            return
        self._loaded = True
        try:
            value = json.loads(self.cache_path.read_text(encoding="utf-8"))
            providers = value.get("providers") if isinstance(value, dict) else None
            if not isinstance(providers, dict):
                return
            loaded_at = self.now()
            snapshots = {
                provider_id: snapshot
                for provider_id, raw in providers.items()
                if isinstance(raw, dict) and (snapshot := QuotaSnapshot.from_wire(provider_id, raw, loaded_at))
            }
        except (OSError, ValueError):
            # ValueError covers both invalid JSON and a file cut off inside a
            # multi-byte character (UnicodeDecodeError).
            return
        self._snapshots = snapshots

    def _save(self, generated_at: datetime) -> None:
        temporary: Optional[Path] = None
        try:
            self.cache_path.parent.mkdir(parents=True, exist_ok=True)
            payload = self._wire(generated_at, [])
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self.cache_path.parent,
                prefix=f".{self.cache_path.name}.", suffix=".tmp", delete=False,
            ) as handle:
                temporary = Path(handle.name)
                json.dump(payload, handle, separators=(",", ":"))
            os.replace(temporary, self.cache_path)
        except OSError:
            return
        finally:
            if temporary is not None:
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass


def default_quota_providers() -> List[QuotaProvider]:
    """The ordered provider roster for the local API and any desktop/menubar client.

    Native sources first, in the order the dashboard lists them, then every
    other supported agent as a static entry so a harness is never silently
    missing from the quota page. Construction only: no credentials are read and
    nothing is written.
    """
    return [
        CodexQuotaProvider(),
        ClaudeQuotaProvider(),
        CursorQuotaProvider(),
        OpenCodeQuotaProvider(),
        CopilotQuotaProvider(),
        GrokQuotaProvider(),
        GeminiQuotaProvider(),
        StaticQuotaProvider("antigravity", "Antigravity", "Antigravity keeps its plan and usage state server-side; nothing local reports it."),
        StaticQuotaProvider("qwen", "Qwen CLI", "Qwen's OAuth free tier was discontinued and its Coding Plan key exposes no account-quota endpoint."),
        StaticQuotaProvider("vibe", "Vibe", "Vibe routes to configured model providers, so it has no account quota of its own."),
        StaticQuotaProvider("hermes", "Hermes Agent", "Hermes routes to configured model providers, so it has no account quota of its own."),
        StaticQuotaProvider("cline", "Cline", "Cline routes to configured model providers, so it has no account quota of its own."),
        StaticQuotaProvider("pi", "Pi", "Pi routes to configured model providers, so it has no account quota of its own."),
        StaticQuotaProvider("omp", "Oh My Pi", "Oh My Pi routes to configured model providers, so it has no account quota of its own."),
        StaticQuotaProvider("smallcode", "SmallCode", "SmallCode routes to configured model providers, so it has no account quota of its own."),
        StaticQuotaProvider("muse", "Muse Code", "Muse Code's local session exposes no plan-quota API."),
        StaticQuotaProvider("prime", "Prime Agent", "Prime routes to configured model providers, so it has no account quota of its own."),
        StaticQuotaProvider("dsh", "DeepSeek Harness", "The DeepSeek harness bills per API key; usage belongs to that key's own account page."),
        StaticQuotaProvider("qoder", "Qoder", "Qoder keeps its plan and usage state server-side; nothing local reports it."),
        StaticQuotaProvider("qoder-cn", "Qoder CN", "The mainland-China Qoder edition keeps its plan and usage state server-side; nothing local reports it."),
        StaticQuotaProvider("zcode", "ZCode", "ZCode keeps its coding-plan usage in the Z.ai account API; nothing local reports it."),
        StaticQuotaProvider("kimi", "Kimi Code", "Kimi Code keeps its membership usage allowance server-side; nothing local reports it."),
        StaticQuotaProvider("openai_compat", "OpenAI-compatible server", "This is a user-configured endpoint, so quota belongs to that provider's own account API."),
    ]
