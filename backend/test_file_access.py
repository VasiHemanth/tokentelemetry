"""Sign-in files, settings and anything outside the artifact folders never leave the API,
whoever asks. Every file here is made up and lives in a temporary folder."""
import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote, unquote

import pytest

import file_access
import main
import summaries

MARK = "made-up-marker"
TOKEN = "made-up-access-token"
HERE, AWAY = ("127.0.0.1", 5000), ("203.0.113.7", 5000)

#: who asks: client address, headers, query
CALLERS = {
    "dashboard on this PC": (HERE, {"host": "localhost:18000", "origin": "http://localhost:13000"}, ""),
    "another localhost page": (HERE, {"host": "localhost:18000", "origin": "http://localhost:9999"}, ""),
    "a program on this PC": (HERE, {"host": "127.0.0.1:18000"}, ""),
    "remote device with the token": (AWAY, {"host": "192.0.2.5:18000", "authorization": f"Bearer {TOKEN}"}, ""),
    "remote link with the token": (AWAY, {"host": "192.0.2.5:18000"}, f"&token={TOKEN}"),
}


def ask(path, query="", client=HERE, headers=None, method="GET", body=b""):
    """One request through the whole app: status, headers, body."""
    sent = []

    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "http_version": "1.1", "method": method, "scheme": "http", "root_path": "",
             "path": unquote(path), "raw_path": path.encode(), "query_string": query.encode(), "client": client,
             "server": ("127.0.0.1", 18000),
             "headers": [(k.encode(), v.encode()) for k, v in {"host": "localhost:18000", **(headers or {})}.items()]}
    asyncio.run(main.app(scope, receive, send))
    return (sent[0]["status"], {k.decode(): v.decode() for k, v in sent[0]["headers"]},
            b"".join(m.get("body", b"") for m in sent[1:]).decode("utf-8", "replace"))


def artifact(path, **kw):
    extra = kw.pop("extra", "")
    return ask("/artifacts", "path=" + quote(str(path), safe="") + extra, **kw)


def put(path: Path, text=MARK) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def link(where: Path, target: Path) -> None:
    """A folder link: a junction on Windows, where a symlink needs extra rights."""
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(where), str(target)], check=True, capture_output=True)
    else:
        where.symlink_to(target, target_is_directory=True)


@pytest.fixture
def home(tmp_path, monkeypatch):
    h = tmp_path / "home"
    gemini = h / ".gemini"
    for name, folder in {
        "HOME": h, "CLAUDE_DIR": h / ".claude", "CODEX_DIR": h / ".codex", "GEMINI_DIR": gemini, "QWEN_DIR": h / ".qwen",
        "CURSOR_DIR": h / ".cursor", "VIBE_DIR": h / ".vibe", "HERMES_DIR": h / ".hermes",
        "KIMI_SESSIONS_DIR": h / ".kimi/sessions", "CLINE_VSCODE_DIR": h / "cline", "COPILOT_CLI_DIR": h / ".copilot",
        "GROK_SESSIONS_DIR": h / ".grok/sessions", "ANTIGRAVITY_CLI_DIR": gemini / "antigravity-cli",
        "ANTIGRAVITY_BRAIN_DIR": gemini / "antigravity/brain",
    }.items():
        monkeypatch.setattr(main, name, folder)
    monkeypatch.setattr(main, "ANTIGRAVITY_BRAIN_DIRS", [gemini / "antigravity/brain"])
    monkeypatch.setenv("TT_AUTH_TOKEN", TOKEN)
    monkeypatch.delenv("TT_ALLOWED_ORIGINS", raising=False)
    (h / ".claude/projects/p").mkdir(parents=True)
    (h / ".claude/sessions").mkdir()
    return h


SENSITIVE = [
    ".claude/.credentials.json", ".claude/settings.json", ".claude/settings.local.json", ".claude/history.jsonl",
    ".claude/CLAUDE.md", ".claude.json", ".codex/auth.json", ".codex/config.toml", ".codex/history.jsonl",
    ".codex/sessions/2026/01/01/rollout-x.jsonl", ".gemini/oauth_creds.json", ".gemini/google_accounts.json",
    ".gemini/settings.json", ".qwen/oauth_creds.json", ".cursor/mcp.json", ".kimi/credentials/kimi.json",
    # inside a folder that is allowed, but not a file that is ever listed
    ".claude/projects/p/session.jsonl", ".claude/projects/p/tool-results/out.txt", ".claude/projects/p/.env",
    ".claude/projects/p/notes.md", ".claude/projects/p/memory/credentials.md",
    ".gemini/antigravity/brain/s/task.md.metadata.json",
    ".gemini/antigravity/brain/s/.system_generated/logs/notes.md", ".cursor/projects/p/mcp-auth.json",
    "cline/tasks/t/ui_messages.json", ".kimi/sessions/a/b/context.jsonl",
]


@pytest.mark.parametrize("caller", CALLERS)
def test_sensitive_files_are_refused_whoever_asks(home, caller):
    client, headers, extra = CALLERS[caller]
    for name in SENSITIVE:
        path = put(home / name)
        for method in ("GET", "HEAD"):
            status, _, body = artifact(path, extra=extra, client=client, headers=headers, method=method)
            assert (status, MARK in body) == (403, False), name


SHOWN = [
    ".claude/projects/memory/MEMORY.md", ".claude/projects/p/memory/note.md", ".claude/projects/p/page.html",
    ".gemini/antigravity/brain/s/task.md", ".gemini/antigravity/brain/s/shot.png",
    ".gemini/antigravity/brain/s/screenshots_1/a b.png", ".gemini/antigravity/brain/s/artifacts/clip.mp4",
    ".gemini/antigravity/browser_recordings/s/1.jpg", ".gemini/tmp/x/artifacts/clip.mov",
    ".cursor/projects/p/terminals/1.txt", "cline/tasks/t/api_conversation_history.json",
    ".kimi/sessions/a/b/wire.jsonl",
]


@pytest.mark.parametrize("caller", CALLERS)
def test_files_the_dashboard_lists_still_open(home, caller):
    client, headers, extra = CALLERS[caller]
    for name in SHOWN:
        path = put(home / name)
        status, sent, body = artifact(path, extra=extra, client=client, headers=headers)
        assert (status, body) == (200, MARK), name
        assert sent["content-security-policy"] == "sandbox" and sent["x-content-type-options"] == "nosniff"
        assert artifact(path, extra=extra, client=client, headers=headers, method="HEAD")[0] == 200


def test_remote_still_needs_the_token(home):
    path = put(home / SHOWN[0])
    assert artifact(path, client=AWAY)[0] == 401
    assert artifact(path, client=AWAY, headers={"authorization": "Bearer wrong"})[0] == 401


def test_paths_cannot_climb_out(home):
    put(home / ".claude/.credentials.json"), put(home / ".claude/outside.md"), put(home / "outside.md")
    inside = home / ".claude/projects/p"
    climbing = [f"{inside}/../../.credentials.json", f"{inside}/../../outside.md", f"{inside}\\..\\..\\outside.md",
                f"{inside}/../../../outside.md", f"{inside}/./../../outside.md", str(home / "outside.md"),
                "outside.md", "../outside.md", "", ".", str(inside), f"{inside}/a.md\x00", "file:///" + str(home / "outside.md")]
    for raw in climbing:
        assert artifact(raw)[0] == 403, raw
        # A second layer of encoding is not decoded again, so it names no file at all.
        assert artifact(quote(raw, safe=""))[0] == 403, raw


def test_network_paths_are_refused_without_being_touched(home, monkeypatch):
    def touched(*_):
        raise AssertionError("the path was looked up")
    monkeypatch.setattr(file_access.os.path, "realpath", touched)
    for raw in ("\\\\host\\share\\a.md", "//host/share/a.md", "\\/host/share/a.md", "\\\\?\\C:\\a.md", "\\\\.\\pipe\\a.md"):
        assert file_access.servable_file(raw, [file_access.rule(home, ".*")]) is None


@pytest.mark.skipif(os.name != "nt", reason="Windows file names")
def test_windows_spellings(home):
    put(home / ".claude/.credentials.json")
    good = put(home / ".claude/projects/p/memory/Note.md")
    assert artifact(str(good).upper())[0] == 200 and artifact(str(good).replace("\\", "/").lower())[0] == 200
    put(home / ".claude/projects/p/session.jsonl")
    with open(f"{home}/.claude/projects/p/session.jsonl:x.md", "w") as stream:
        stream.write(MARK)
    for raw in (f"{home}\\.CLAUDE\\.Credentials.JSON", f"{home}\\.claude\\.credentials.json.", f"{home}\\.claude\\.credentials.json ",
                f"{home}\\.claude\\.credentials.json::$DATA", f"{home}\\.claude\\projects\\p\\session.jsonl:x.md",
                f"{home}\\.claude\\projects\\p\\session.jsonl."):
        assert artifact(raw)[0] == 403, raw


def test_links_cannot_lead_out(home, tmp_path):
    put(home / ".claude/private/secret.md"), put(tmp_path / "elsewhere/a.md")
    link(home / ".claude/projects/p/up", home / ".claude/private")
    link(home / ".claude/projects/out", tmp_path / "elsewhere")
    assert artifact(home / ".claude/projects/p/up/secret.md")[0] == 403
    assert artifact(home / ".claude/projects/out/a.md")[0] == 403


def test_a_file_link_is_judged_by_its_target(home):
    target = put(home / ".claude/.credentials.json")
    try:
        (home / ".claude/projects/p/x.md").symlink_to(target)
        (home / "CLAUDE.md").symlink_to(target)
    except OSError:
        pytest.skip("this account may not create file links")
    assert artifact(home / ".claude/projects/p/x.md")[0] == 403
    assert main._memory_preview(home / "CLAUDE.md", "project", "claude") is None


def test_an_agent_folder_that_is_itself_a_link_still_works(home, tmp_path, monkeypatch):
    path = put(tmp_path / "dotfiles/claude/projects/p/memory/a.md")
    link(home / "linked", tmp_path / "dotfiles/claude")
    monkeypatch.setattr(main, "CLAUDE_DIR", home / "linked")
    assert artifact(home / "linked/projects/p/memory/a.md")[0] == 200 and artifact(path)[0] == 200


AGENTS = ("claude", "codex", "grok", "pi", "omp", "dsh", "kimi", "qoder", "gemini", "antigravity", "muse", "prime", "qwen", "vibe",
          "cursor", "copilot", "smallcode", "cline", "opencode", "hermes", "zcode")


@pytest.mark.parametrize("caller", CALLERS)
def test_an_id_cannot_name_a_path(home, caller):
    client, headers, extra = CALLERS[caller]
    secret = json.dumps({"type": "user", "v": MARK})
    put(home / ".claude/.credentials.json", secret), put(home / ".claude/projects/p/real.jsonl", secret)
    bad = ["..\\.credentials", "..\\..\\.claude\\.credentials", str(home / ".claude/.credentials").replace("/", "\\"),
           "C:.credentials", "*", "re?l", "[r]eal", "..", "a\x00b"]
    for sid in bad:
        url = "/sessions/" + quote(sid, safe="")
        for agent in AGENTS:
            assert ask(url, f"agent={agent}{extra}", client=client, headers=headers)[0] == 400, (sid, agent)
        # Real /sessions/{id}/* subroutes on main (see app.routes); each must 400 on a
        # path-shaped id, none may leak the marker.
        for rest in ("/delegation", "/summary", "/summary/custom", "/grok-forensics",
                     "/hermes-overlay", "/subagents/a/trace"):
            status, _, body = ask(url + rest, f"agent=claude&after=0{extra}", client=client, headers=headers)
            assert status == 400 and MARK not in body, (sid, rest)
        assert main._load_session_detail(sid, "claude") == {"error": "Not found"}
    # A forward slash is a different route, not part of an id.
    assert MARK not in ask("/sessions/..%2F.credentials", f"agent=claude{extra}", client=client, headers=headers)[2]
    status, _, body = ask("/sessions/real", f"agent=claude{extra}", client=client, headers=headers)
    assert status == 200 and MARK in body


def test_mcp_settings_come_without_secrets(home, tmp_path):
    put(home / ".codex/config.toml", f'''model = "m"
[mcp_servers.one]
command = "npx"
args = ["--token", "{MARK}"]
env = {{ API_TOKEN = "{MARK}" }}
[mcp_servers.one.env]
API_TOKEN = "{MARK}"
[mcp_servers."two.x"]
url = "https://user:{MARK}@mcp.example/{MARK}?key={MARK}"
[mcp_servers."two.x".http_headers]
Authorization = "Bearer {MARK}"
[other]
command = "{MARK}"
''')
    server = {"command": "node", "args": [MARK], "env": {"K": MARK}, "headers": {"Authorization": MARK}}
    put(home / ".cursor/mcp.json", json.dumps({"mcpServers": {"three": {**server, "url": f"https://h.example/{MARK}"}}}))
    put(home / ".claude.json", json.dumps({"mcpServers": {"four": server}}))
    status, _, body = ask("/config")
    rows = {m["name"]: m for m in json.loads(body)["mcps"]}
    assert status == 200 and MARK not in body
    assert set(rows) == {"one", "two.x", "three", "four"}
    assert rows["one"]["command"] == "npx" and rows["two.x"]["url"] == "https://mcp.example"


def test_the_summary_key_is_never_sent_back(home, tmp_path, monkeypatch):
    monkeypatch.setattr(summaries, "TT_HOME", tmp_path)
    monkeypatch.setattr(summaries, "_CONFIG_PATH", tmp_path / "summarizer.json")
    js = {"content-type": "application/json"}

    def save(**server):
        cfg = {"enabled": True, "backend": "openai_compat", "model": "m", "openai_compat": server}
        return ask("/config/summarizer", method="PUT", body=json.dumps(cfg).encode(), headers=js)

    def stored():
        return summaries.load_config()["openai_compat"]["api_key"]

    assert MARK not in save(endpoint="http://localhost:1234/v1", api_key=MARK)[2] and stored() == MARK
    shown = json.loads(ask("/config/summarizer")[2])["openai_compat"]
    assert shown["api_key"] == main._SAVED_KEY
    assert save(**{**shown, "max_tokens": 9})[0] == 200 and stored() == MARK  # saving the page keeps it
    moved = {**shown, "endpoint": "http://elsewhere.example/v1"}
    assert save(**moved)[0] == 400 and stored() == MARK  # and it never goes to another address
    tried = ask("/summarizer/openai-compat/test", method="POST", body=json.dumps({"openai_compat": moved}).encode(), headers=js)
    assert tried[0] == 400
    assert save(**{**shown, "api_key": ""})[0] == 200 and stored() == ""


def test_only_the_dashboards_port_may_read_the_api(monkeypatch):
    import re
    monkeypatch.delenv("TT_ALLOWED_ORIGINS", raising=False)
    monkeypatch.setenv("TT_DASHBOARD_PORT", "13000")
    allowed = [o for o in ("http://localhost:13000", "http://127.0.0.1:13000", "http://[::1]:13000", "http://localhost:9999",
                           "http://localhost", "http://localhost:130001", "https://example.com:13000")
               if re.fullmatch(main._cors_origin_regex(), o)]
    assert allowed == ["http://localhost:13000", "http://127.0.0.1:13000", "http://[::1]:13000"]
    monkeypatch.setenv("TT_DASHBOARD_PORT", "80")
    assert re.fullmatch(main._cors_origin_regex(), "http://localhost")


@pytest.mark.parametrize("host,status", [
    ("localhost:18000", 200), ("127.0.0.1:18000", 200), ("[::1]:18000", 200), ("192.168.1.5:18000", 200),
    ("box.example:18000", 200), ("evil.example:18000", 403), ("localhost.evil.example", 403), ("127.0.0.1.evil.example", 403),
])
def test_a_website_cannot_pose_as_this_pc(monkeypatch, host, status):
    monkeypatch.setenv("TT_ALLOWED_ORIGINS", "box.example")
    assert ask("/pricing", headers={"host": host})[0] == status


# --- Regressions for bypasses found in adversarial review (Antigravity Carbon) ---

def test_is_plain_id_rejects_windows_trailing_and_colon():
    import file_access as fa
    for ok in ("abc", "a-b_c.d", "1a2b3c", "UUID-1234"):
        assert fa.is_plain_id(ok), ok
    # trailing space/dot (Windows strips them -> "..") , colon anywhere (drive/ADS),
    # DEL/control, all-dots-or-spaces, leading space.
    for bad in (".. ", ". ", "..   ", " x", "x ", "x.", "foo:bar", "a\x7fb", "  ", "..", ".",
                "x::$DATA", "a\tb"):
        assert not fa.is_plain_id(bad), bad


def test_instruction_file_follows_link_target_dir(home, tmp_path):
    # A symlink CLAUDE.md -> ~/.ssh/notes.md must be refused by the resolved-path
    # is_never_index check (the target *directory* is sensitive, not the name).
    import file_access as fa
    secret = put(home / ".ssh/notes.md")
    link = home / "CLAUDE.md"
    try:
        link.symlink_to(secret)
    except OSError:
        pytest.skip("this account may not create file links")
    assert fa.is_instruction_file(link) is False
    assert main._memory_preview(link, "project", "claude") is None


def test_config_survives_a_templated_mcp_port(home):
    # A url with a non-numeric (templated) port must not 500 /config.
    put(home / ".cursor/mcp.json",
        json.dumps({"mcpServers": {"t": {"url": "http://localhost:${PORT}/mcp"}}}))
    status, _, body = ask("/config")
    assert status == 200
    rows = {m["name"]: m for m in json.loads(body)["mcps"]}
    assert "t" in rows and rows["t"]["url"] is None


def test_cors_on_default_ports_is_not_open(monkeypatch):
    import re
    monkeypatch.delenv("TT_ALLOWED_ORIGINS", raising=False)
    for p in ("80", "443"):
        monkeypatch.setenv("TT_DASHBOARD_PORT", p)
        rx = main._cors_origin_regex()
        assert re.fullmatch(rx, "http://localhost")           # browser omits the default port
        assert re.fullmatch(rx, f"http://localhost:{p}")
        assert not re.fullmatch(rx, "http://localhost:9999")  # but NOT any other loopback port


@pytest.mark.parametrize("host,foreign", [
    ("evil.example", True), ("[evil.example]", True), ("[evil.example]:18000", True),
    ("localhost", False), ("127.0.0.1", False), ("[::1]", False), ("[::1]:18000", False),
    ("", False),
])
def test_foreign_name_detects_bracketed_domains(monkeypatch, host, foreign):
    monkeypatch.delenv("TT_ALLOWED_ORIGINS", raising=False)
    assert main._is_foreign_name(host) is foreign


def test_on_disk_id_sinks_reject_path_ids(home, monkeypatch):
    # The on-disk-id sinks that build a path/glob must refuse a path-shaped id.
    for bad in ("..\\.credentials", "../../x", "/etc/hosts", "a/b"):
        assert main._resolve_transcript_path("claude", bad) is None
        assert main._resolve_transcript_path(bad, "x") is None
        assert main._antigravity_subagent_children(bad) == []
        assert main._antigravity_first_prompt(bad, "fallback") == "fallback"


def test_antigravity_first_prompt_traversal_is_load_bearing(home, monkeypatch, tmp_path):
    # Real traversal with a planted marker: the id guard must block a brain-relative
    # "../" from reading a transcript outside the brain dir. The mutation half proves
    # the guard is what blocks it (disable it and the marker leaks).
    brain = home / ".gemini/antigravity/brain"
    brain.mkdir(parents=True)
    monkeypatch.setattr(main, "ANTIGRAVITY_BRAIN_DIRS", [brain])
    evil = tmp_path / "EVIL" / ".system_generated" / "logs"
    evil.mkdir(parents=True)
    (evil / "transcript.jsonl").write_text(
        json.dumps({"type": "USER_INPUT", "content": "<USER_REQUEST>" + MARK + "</USER_REQUEST>"}) + "\n")
    rel = os.path.relpath(tmp_path / "EVIL", brain)  # e.g. ../../../EVIL
    assert MARK not in main._antigravity_first_prompt(rel, "fallback")        # guard active
    monkeypatch.setattr(main, "is_plain_id", lambda v: True)                  # disable the guard
    assert MARK in main._antigravity_first_prompt(rel, "fallback")            # now it leaks -> guard matters


def test_gemini_plan_text_refuses_outside_tmp(home, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "GEMINI_DIR", home / ".gemini")
    good = put(home / ".gemini/tmp/proj/uuid/plans/p.md", MARK)
    assert main._gemini_plan_text(str(good)) == MARK                          # legit plan reads
    for bad in (put(home / ".gemini/oauth_creds.json", MARK),                 # never-index + not under tmp
                put(home / ".gemini/tmp/x/credentials.md", MARK),             # never-index name under tmp
                put(home / ".gemini/tmp/x/notes.txt", MARK),                  # not .md
                put(tmp_path / "secret.md", MARK)):                           # outside gemini
        assert MARK not in main._gemini_plan_text(str(bad)), bad


def test_mcp_panel_rows_redact_secret_args():
    from harness_panels import clis
    servers = {"s": {"command": "npx", "args": ["--api-key", MARK, "-e", "DB_PASS=" + MARK, "pkg"]}}
    rows = clis._mcp_rows(servers)
    assert MARK not in json.dumps(rows)
    assert rows and rows[0][0] == "s"


def test_cline_transcript_ok_guard(home, tmp_path):
    # A real messages_path may live anywhere, so location isn't the test, but it
    # must be a .json transcript, never a credential/history file or another type.
    assert main._cline_transcript_ok(put(tmp_path / "anywhere" / "t.messages.json", "{}")) is True
    assert main._cline_transcript_ok(put(home / ".codex" / "auth.json", "{}")) is False      # is_never_index
    assert main._cline_transcript_ok(put(home / ".claude" / ".credentials.json", "{}")) is False
    assert main._cline_transcript_ok(put(home / "x" / "config.toml", "x")) is False          # not .json
    assert main._cline_transcript_ok(Path("/etc/hosts")) is False


def test_long_id_is_rejected(home):
    # A 255-code-point id used to pass and raise ENAMETOOLONG (HTTP 500); now 400.
    import file_access as fa
    assert fa.is_plain_id("a" * 255) is False
    assert fa.is_plain_id("\u4e2d" * 255) is False
    assert fa.is_plain_id("a" * 64) is True
    status, _, _ = ask("/sessions/" + ("a" * 255), "agent=claude", client=HERE)
    assert status == 400


def test_servable_file_rejects_never_index_root(tmp_path):
    # A rule whose folder resolves into a never-index dir (credentials/.ssh/backup)
    # must still be refused (is_never_index on the resolved path).
    import file_access as fa
    root = tmp_path / "credentials"
    f = root / "sub" / "note.md"
    f.parent.mkdir(parents=True)
    f.write_text("secret")
    assert fa.servable_file(str(f), [fa.rule(root, r".*")]) is None
