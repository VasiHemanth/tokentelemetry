# ADR-0009: Add Spend Watch, an opt-in agent that posts spend findings to team channels

- **Status:** Proposed
- **Date:** 2026-12-11
- **Deciders:** Maintainer
- **Related:** [feature docs](../../website/content/docs/features/spend-watch.mdx), [ADR-0007](0007-semantic-recall-and-ask-agent.md)

## Context

TokenTelemetry shows one developer their own spend. Teams asked for shared visibility: a lead wants to know when a project's spend jumps or a session runs away, without asking every developer to open their dashboard. Budgets already raise in-app alerts, but only on the machine that set them, and only when someone loads the app.

The constraints are the project's usual ones: local-first, no new runtime dependencies, solo-maintained, and no new outbound call unless the user asks for it. There is no team server, and building one would change what TokenTelemetry is. Session titles and transcripts can contain anything a developer typed, so they must not reach a shared channel. A model can explain a finding well, but it can also misstate a number.

## Decision

We will add Spend Watch, off by default.

1. **Detectors in code.** Six pure, deterministic detectors (spend spike, runaway session, reasoning waste, low cache hit, model fit, budget forecast) run over normalized session rows. Each finding has a stable id, numbers and a numeric recommendation. Findings are capped per kind and overall, and an agent or model spike that one project spike explains (that project is at least 80% of its window spend) is folded into the project finding.
2. **A data seam for later.** Detectors read rows from a `SessionSource` (a function from a time range to rows). Today it is this machine's sessions, built with the same live-plus-history merge `/analytics` uses. A team collector can supply another source later without touching the detectors.
3. **Agent steps on the existing summarizer.** An optional narrative sees metrics only. An optional investigate step reads up to three sessions' condensed, redacted briefs through the same fenced, tool-less path as custom summaries and the Ask agent, with a step limit, a time budget and a per-call timeout. The digest's list of findings is always rendered by code, and every summarizer failure falls back to a template.
4. **Delivery to channels the user adds.** Slack (Block Kit), Microsoft Teams (Workflows webhook with an Adaptive Card) and a generic signed JSON webhook, with stdlib `urllib`, HTTPS only (HTTP only to loopback), no redirects, and bounded retries. Payloads are built from a channel-safe view of each finding that has no paths, titles, transcript text, session ids or secrets. Project names (as basenames) and explanations are sent only behind their own settings.
5. **A scheduler in the backend process.** A background task ticks every 10 minutes and does nothing while Spend Watch is off; the only send allowed while off is a channel's "Send test", an explicit user action that carries no findings. It sends one digest per local day and each critical alert once per day, records what it sent before sending, and holds an interprocess file lock (the helper `quotas.py` already uses) so two TokenTelemetry processes do not both post.

## Alternatives considered

- **A team collector service.** Each machine would upload rows to a shared server. Rejected for now: it is a hosted component with accounts and storage, and it would send per-session data off the machine. The source seam keeps this open.
- **Let the model write the whole digest.** Simpler, and often reads better. Rejected: a misstated number in a team channel costs trust, and a model given session text could echo it. The model only adds a paragraph on top of a list made by code.
- **Reuse in-app notifications only.** No new outbound call. Rejected as the only path: it does not give a team shared visibility, which is the point. Spend Watch still posts warn and critical findings to the notification bell.
- **A third-party SDK per chat tool.** Rejected: incoming webhooks need one POST each, and new runtime dependencies are against project policy.
- **An OS scheduler (cron, Task Scheduler).** Rejected: it differs per platform and would run when the user did not start TokenTelemetry. The in-process task runs only while the app does, and catches up later the same day.

## Consequences

- ✅ A team gets a daily digest and immediate critical alerts in its own channel, with no server and no account.
- ✅ Every number in a digest comes from deterministic code that the tests check by hand. The same input gives the same ids, which makes de-duplication reliable.
- ✅ Nothing changes for users who do not turn it on: the task reads one settings file per tick and returns.
- ⚠️ This is TokenTelemetry's third outbound feature. Its privacy depends on the channel-safe view staying the only input to payloads; a test checks every payload format for paths, titles, prompt text and secrets.
- ⚠️ A webhook URL is a credential. It is stored in its own file (owner-only on POSIX), masked in the API and never logged, but anyone who can read the data directory can read it.
- ⚠️ Each machine reports only itself. A team sees one message per member, not a combined view.
- ⚠️ Detectors use rules of thumb (median baselines, a 50,000-token cache floor, a small cheaper-model table). They will miss some problems and flag some non-problems; the thresholds are settings, and the model-fit table needs updating when providers ship new tiers.
- ⚠️ Reasoning tokens are only in the live scan, not in the durable history, so reasoning waste is found only for sessions still on disk.
- ⚠️ Investigate sends a redacted brief of up to three sessions to the configured summarizer; a hosted backend receives that text.
- 🔁 Undoing it means removing `backend/spend_watch/`, its route and startup wiring in `main.py`, the MCP tool and the frontend page. The settings, channels, state and history files can be deleted; nothing else depends on them.
