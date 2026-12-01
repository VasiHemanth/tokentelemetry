# Changelog

All notable changes to TokenTelemetry will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added
- Grok Bot (desktop app) panel data: the Grok agent page now also reads the app's own stores — its weekly plan meter (shown next to the CLI's, since the two clients can reset on different days), the bot roster with last activity, local-executor health, and the app's disk footprint. Conversation transcripts are never read.
- ZCode (Z.ai) support: sessions, tokens, cost, tool calls, plans, subagent delegation and traces read locally from `~/.zcode/cli/db/db.sqlite` (override the location with `ZCODE_DATA_DIR`)
- Oh My Pi (OMP) support: sessions, tokens, reported cost, models, tool calls and traces read locally from `~/.omp/agent/sessions/` (override the location with `TT_OMP_SESSIONS_DIR`)
- Qoder CN (mainland-China edition): sessions, credits, subagent delegation and traces read locally from `~/.qoder-cn/projects/` (override the location with `QODER_CN_HOME`). It shares Qoder's Claude-shaped transcript and credit billing, but surfaces as its own `qoder-cn` agent tile instead of being merged into the international `qoder` entry. Ordinary turns report zero token counters and bill in credits; the only real token counts come from the auto-compaction snapshot row, which is now recorded (input/output/cache) and shown on the session when present.

### Fixed
- Copilot CLI sessions: the per-session timestamp was used in the cost lookup before it was bound, so the resulting `NameError` was swallowed by the scanner's per-session `except` and CLI sessions never appeared in recent activity or the Copilot panel (and later sessions could inherit the previous session's date). Sessions now bind `timestamp = last event time || startTime || file mtime` before pricing.
- Cursor on-demand spend: a genuine zero on an individual spend field no longer falls back to the team pool's figure, so a team member with on-demand spend disabled is no longer shown the pool's usage as their own; a fully-zeroed individual reading now shows a $0 row instead of disappearing
- `/analytics`: a session whose live rescan came back as a zero-value stub (e.g. its on-disk transcript was pruned) no longer overwrites that session's real, previously-persisted totals in the response; only a genuine live session can still update the merged view
- Menu bar quota gauge: a stale cached reading (a provider signed out of, or one the app hasn't refreshed in a while) no longer renders as the current percentage; the menu now shows "No quota data" for that provider instead of a number that may be days or weeks old
- Plan limits: when another TokenTelemetry process holds the quota cache lock, the response now carries a `quotaCache` error whenever it has no fresh snapshot to serve (or an explicit refresh timed out), so the menu bar shows "Quota unavailable" with the reason instead of "No quota data", and the sidebar Plan-limits control stays visible and shows the reason instead of disappearing when there is no snapshot yet; a cache file cut off mid-character no longer raises
- `/dsh/lifecycle`: `transitions`/`failed`/`reloads`/`unloads` are now computed over the full plugin lifecycle log, not just the newest page returned to the caller, so a plugin whose failures cluster early no longer has them silently dropped from the summary
- Session parse cache: a source mtime that moves backwards (clock correction, NAS/SMB skew) no longer pins a stale parse forever; the cache now requires the mtime to match exactly, so a backwards jump forces a real reparse instead of freezing token counts

## [1.0.0] - 2026-04-27

### Added
- Initial public release of TokenTelemetry
- Local observability dashboard for AI coding agents
- Support for 9 agents: Claude Code, Gemini CLI, Codex, Cursor, GitHub Copilot, Qwen, OpenCode, Vibe, Antigravity
- Real-time token usage tracking and cost estimates
- Session trace waterfall with reasoning + tool call breakdown
- Per-project insights: heatmaps, model leaderboards, agent distribution
- Analytics: cumulative token usage per agent/model over time
- Plans view for captured plan-mode outputs
- FastAPI backend + Next.js frontend
- One-command install via `install.sh` (macOS/Linux) and `start.bat` (Windows)
- 100% local — no signup, no cloud, no telemetry
- MIT open source license
- Website at https://tokentelemetry.com
