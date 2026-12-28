"""Spend Watch delivery: channel-safe findings, payloads and the HTTP sender.

This is TokenTelemetry's third outbound feature, so the rules are strict:

- Payloads are built only from ``external_finding`` views. Those never carry a
  file path, a session title, transcript or prompt text, or a secret. A
  project appears only as its basename and only when ``include_project_names``
  is on. An investigate explanation (which may echo prompt text) appears only
  when ``share_explanations`` is on.
- stdlib only (``urllib``), 10 s timeout, no redirects (a redirect could take
  the payload to a host the user never configured), up to 2 retries on 429 or
  5xx with backoff.
- Errors are reported as short fixed phrases. Nothing here logs or returns a
  URL or a secret.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import re
import socket
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
from urllib.parse import urlsplit

from .config import _is_loopback_host
from .detectors import path_safe_label, plural, project_basename, render, short_hash

_log = logging.getLogger("tokentelemetry.spend_watch")

TIMEOUT_S = 10
MAX_RETRIES = 2
MAX_BACKOFF_S = 10.0
USER_AGENT = "TokenTelemetry-SpendWatch"

EVENT_DIGEST = "spend_watch.digest"
EVENT_ALERT = "spend_watch.alert"
EVENT_TEST = "spend_watch.test"

_SEV_LABEL = {"critical": "CRITICAL", "warn": "WARN", "info": "INFO"}
_SEV_EMOJI = {"critical": ":red_circle:", "warn": ":large_orange_circle:", "info": ":large_blue_circle:"}
_SEV_COLOR = {"critical": "Attention", "warn": "Warning", "info": "Default"}

# Absolute paths that might reach a text field anyway (a model id that is a
# GGUF file path, a summarizer explanation quoting a file). Windows drive or
# UNC paths, home-relative paths and POSIX absolute paths of 2+ segments.
_PATH_RE = re.compile(
    r"(?:[A-Za-z]:[\\/]|\\\\)[^\s\"'<>|]*"
    r"|~[\\/][^\s\"'<>|]*"
    r"|(?<![\w.$:/])/(?:[^\s/\"'<>|]+/)+[^\s\"'<>|]*"
)


def scrub_paths(text: Optional[str]) -> Optional[str]:
    if text is None:
        return None
    return _PATH_RE.sub("[path]", str(text))


def _safe_model(model: str) -> str:
    return path_safe_label(model)


# --------------------------------------------------------------------------- #
# Channel-safe views
# --------------------------------------------------------------------------- #
def project_label(finding: Dict[str, Any], settings: Dict[str, Any]) -> str:
    path = finding.get("_project_path")
    if path and settings.get("include_project_names", True):
        return project_basename(path)
    return "a project"


def external_finding(f: Dict[str, Any], settings: Dict[str, Any]) -> Dict[str, Any]:
    """The only shape of a finding that ever leaves the machine."""
    label = project_label(f, settings)
    texts = dict(f.get("_text") or {"title": f["title"], "detail": f["detail"],
                                    "recommendation": f["recommendation"]})
    # A model id can be a local file path (a GGUF model, say), and the text
    # templates name the model verbatim. scrub_paths alone stops at the first
    # space, so "C:\Users\Jane Doe\models\x.gguf" would leave "Doe\models\
    # x.gguf" behind: swap the whole id for its last segment first.
    model = str((f.get("scope") or {}).get("model") or "")
    if model and _safe_model(model) != model:
        texts = {k: v.replace(model, _safe_model(model)) for k, v in texts.items()}
    scope: Dict[str, str] = {}
    for k in ("agent", "model"):
        if f.get("scope", {}).get(k):
            scope[k] = _safe_model(str(f["scope"][k])) if k == "model" else str(f["scope"][k])
    if f.get("scope", {}).get("project") and settings.get("include_project_names", True):
        scope["project"] = label
    out = {
        # Internal ids can embed a session id, which on a few agents is
        # path-like; a hash keeps the id stable for dedup on the receiving
        # side without carrying anything readable.
        "id": f"{f['kind']}:{short_hash(f['id'])}",
        "kind": f["kind"],
        "severity": f["severity"],
        "title": scrub_paths(render(texts["title"], label)),
        "detail": scrub_paths(render(texts["detail"], label)),
        "recommendation": scrub_paths(render(texts["recommendation"], label)),
        "scope": scope,
        "metrics": dict(f.get("metrics") or {}),
        "impact_usd": f.get("impact_usd"),
        "sessions": [{"agent": s["agent"], "cost_usd": s["cost_usd"]} for s in f.get("sessions") or []],
    }
    if settings.get("share_explanations") and f.get("explanation"):
        out["explanation"] = scrub_paths(f["explanation"])
    return out


def metrics_only(ext: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """What the narrative model sees: numbers and scope labels, no prose."""
    return [{k: f[k] for k in ("kind", "severity", "scope", "metrics", "impact_usd")} for f in ext]


# --------------------------------------------------------------------------- #
# Digest text (deterministic; the model never writes these lines)
# --------------------------------------------------------------------------- #
def digest_title(settings: Dict[str, Any], window: str, event: str = EVENT_DIGEST) -> str:
    who = settings.get("member_label") or "this machine"
    if event == EVENT_ALERT:
        return f"Spend Watch alert · {who}"
    if event == EVENT_TEST:
        return f"Spend Watch test · {who}"
    return f"Spend Watch · {who} · last {window}"


def totals_line(totals: Dict[str, Any]) -> str:
    return (f"Spend ${totals['spend_usd']:,.2f} across {plural(totals['sessions'], 'session')} "
            f"(usual ${totals['baseline_daily_usd']:,.2f}/day).")


def finding_line(f: Dict[str, Any]) -> str:
    impact = f" (est. impact ${f['impact_usd']:,.2f})" if f.get("impact_usd") else ""
    line = f"[{_SEV_LABEL.get(f['severity'], f['severity'])}] {f['title']}{impact}. {f['recommendation']}"
    if f.get("explanation"):
        line += f" Likely cause: {f['explanation']}"
    return line


def digest_text(title: str, narrative: Optional[str], totals: Dict[str, Any],
                ext: Sequence[Dict[str, Any]]) -> str:
    parts = [title, ""]
    if narrative:
        parts += [narrative, ""]
    parts.append(totals_line(totals))
    if ext:
        parts += [f"- {finding_line(f)}" for f in ext]
    else:
        parts.append("No problems found.")
    return "\n".join(parts)


# --------------------------------------------------------------------------- #
# Payload formats
# --------------------------------------------------------------------------- #
def _slack_escape(text: str) -> str:
    # Slack mrkdwn treats <...> as links and mentions (<!channel>); escaping
    # is the documented way to keep any text literal.
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _scope_label(f: Dict[str, Any]) -> str:
    sc = f.get("scope") or {}
    return " · ".join(str(sc[k]) for k in ("project", "agent", "model") if sc.get(k))


def _cut(text: str, n: int) -> str:
    return text if len(text) <= n else text[: n - 1] + "…"


def slack_payload(title: str, narrative: Optional[str], totals: Optional[Dict[str, Any]],
                  ext: Sequence[Dict[str, Any]], text: str) -> Dict[str, Any]:
    blocks: List[Dict[str, Any]] = [
        {"type": "header", "text": {"type": "plain_text", "text": _cut(title, 150)}},
    ]
    if narrative:
        blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": _cut(_slack_escape(narrative), 3000)}})
    if totals is not None:
        blocks.append({"type": "context", "elements": [{"type": "mrkdwn", "text": _slack_escape(totals_line(totals))}]})
    if ext:
        blocks.append({"type": "divider"})
    for f in ext:
        body = f"{_SEV_EMOJI.get(f['severity'], '')} *{_slack_escape(f['title'])}*"
        if _scope_label(f):
            body += f"  _{_slack_escape(_scope_label(f))}_"
        body += f"\n{_slack_escape(f['detail'])}"
        body += f"\n_Next:_ {_slack_escape(f['recommendation'])}"
        if f.get("explanation"):
            body += f"\n_Likely cause:_ {_slack_escape(f['explanation'])}"
        blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": _cut(body, 3000)}})
    return {"text": _cut(_slack_escape(text), 3000), "blocks": blocks[:50]}


def teams_payload(title: str, narrative: Optional[str], totals: Optional[Dict[str, Any]],
                  ext: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """Teams Workflows ("Post to a channel when a webhook request is received")
    expects a message with an Adaptive Card attachment."""
    body: List[Dict[str, Any]] = [
        {"type": "TextBlock", "text": title, "size": "Large", "weight": "Bolder", "wrap": True},
    ]
    if narrative:
        body.append({"type": "TextBlock", "text": narrative, "wrap": True})
    if totals is not None:
        body.append({"type": "FactSet", "facts": [
            {"title": "Spend", "value": f"${totals['spend_usd']:,.2f}"},
            {"title": "Sessions", "value": str(totals["sessions"])},
            {"title": "Usual per day", "value": f"${totals['baseline_daily_usd']:,.2f}"},
        ]})
    for f in ext:
        items = [
            {"type": "TextBlock", "text": f"{_SEV_LABEL.get(f['severity'])}: {f['title']}",
             "weight": "Bolder", "wrap": True, "color": _SEV_COLOR.get(f["severity"], "Default")},
            {"type": "TextBlock", "text": _scope_label(f), "wrap": True, "isSubtle": True, "spacing": "None"},
            {"type": "TextBlock", "text": f["detail"], "wrap": True, "spacing": "Small"},
            {"type": "TextBlock", "text": f"Next: {f['recommendation']}", "wrap": True,
             "isSubtle": True, "spacing": "Small"},
        ]
        if f.get("explanation"):
            items.append({"type": "TextBlock", "text": f"Likely cause: {f['explanation']}",
                          "wrap": True, "isSubtle": True, "spacing": "Small"})
        body.append({"type": "Container", "separator": True, "items": items})
    return {
        "type": "message",
        "attachments": [{
            "contentType": "application/vnd.microsoft.card.adaptive",
            "contentUrl": None,
            "content": {
                "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                "type": "AdaptiveCard",
                "version": "1.4",
                "body": body,
                "msteams": {"width": "Full"},
            },
        }],
    }


def webhook_payload(event: str, generated_at: str, settings: Dict[str, Any], window: str,
                    totals: Optional[Dict[str, Any]], ext: Sequence[Dict[str, Any]], text: str,
                    narrative_source: Optional[str]) -> Dict[str, Any]:
    return {
        "event": event,
        "generated_at": generated_at,
        "member_label": settings.get("member_label") or "",
        "window": window,
        "totals": totals,
        "findings": list(ext),
        "text": text,
        "narrative_source": narrative_source,
    }


def build_payload(kind: str, *, event: str, generated_at: str, settings: Dict[str, Any], window: str,
                  title: str, narrative: Optional[str], narrative_source: Optional[str],
                  totals: Optional[Dict[str, Any]], ext: Sequence[Dict[str, Any]], text: str) -> Dict[str, Any]:
    if kind == "slack":
        return slack_payload(title, narrative, totals, ext, text)
    if kind == "teams":
        return teams_payload(title, narrative, totals, ext)
    return webhook_payload(event, generated_at, settings, window, totals, ext, text, narrative_source)


# --------------------------------------------------------------------------- #
# Sending
# --------------------------------------------------------------------------- #
def sign(secret: str, timestamp: str, body: bytes) -> str:
    mac = hmac.new(secret.encode("utf-8"), timestamp.encode("ascii") + b"." + body, hashlib.sha256)
    return "sha256=" + mac.hexdigest()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401
        return None  # urllib then raises HTTPError with the 3xx status


_OPENER = urllib.request.build_opener(_NoRedirect())
# A loopback receiver (a local relay, a test server) must not be reached via
# an HTTP(S)_PROXY from the environment: the proxy would see the payload.
_LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def _opener_for(url: str) -> Any:
    try:
        host = (urlsplit(url).hostname or "").lower()
    except ValueError:
        host = ""
    return _LOCAL_OPENER if _is_loopback_host(host) else _OPENER

_SAFE_BODY_RE = re.compile(r"^[a-z_]{2,60}$")


def _retry_after(err: urllib.error.HTTPError, attempt: int) -> float:
    try:
        v = float(err.headers.get("Retry-After", ""))
    except (TypeError, ValueError, AttributeError):
        v = 2.0 ** attempt
    return max(0.0, min(v, MAX_BACKOFF_S))


def send(channel: Dict[str, Any], payload: Dict[str, Any], *,
         sleep: Callable[[float], None] = time.sleep,
         now: Callable[[], float] = time.time,
         opener: Any = None) -> Tuple[bool, Optional[int], Optional[str]]:
    """POST ``payload`` to the channel. Returns (ok, http_status, error)."""
    body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json", "User-Agent": USER_AGENT}
    if channel.get("kind") == "webhook" and channel.get("secret"):
        ts = str(int(now()))
        headers["X-TT-Timestamp"] = ts
        headers["X-TT-Signature"] = sign(channel["secret"], ts, body)
    op = opener or _opener_for(channel["url"])
    status: Optional[int] = None
    for attempt in range(MAX_RETRIES + 1):
        req = urllib.request.Request(channel["url"], data=body, headers=headers, method="POST")
        try:
            with op.open(req, timeout=TIMEOUT_S) as resp:
                status = resp.status
                resp.read(1024)
            return True, status, None
        except urllib.error.HTTPError as e:
            status = e.code
            if 300 <= e.code < 400:
                return False, status, f"redirect refused (HTTP {e.code})"
            if (e.code == 429 or e.code >= 500) and attempt < MAX_RETRIES:
                sleep(_retry_after(e, attempt))
                continue
            hint = ""
            try:
                raw = e.read(200).decode("utf-8", "replace").strip()
                # Slack answers errors with a bare code such as no_service;
                # anything else from the remote is not echoed.
                if _SAFE_BODY_RE.match(raw):
                    hint = f": {raw}"
            except Exception:
                pass
            return False, status, f"HTTP {e.code}{hint}"
        except (socket.timeout, TimeoutError):
            return False, None, f"timed out after {TIMEOUT_S} s"
        except urllib.error.URLError as e:
            if isinstance(getattr(e, "reason", None), (socket.timeout, TimeoutError)):
                return False, None, f"timed out after {TIMEOUT_S} s"
            return False, None, "could not connect"
        except Exception as e:  # noqa: BLE001 - never let a send crash a run
            return False, None, f"send failed ({type(e).__name__})"
    return False, status, f"HTTP {status}"
