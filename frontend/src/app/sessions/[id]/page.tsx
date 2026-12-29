"use client";

import React, { useEffect, useState, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useParams, useSearchParams, useRouter } from "next/navigation";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowLeft, Brain, Code, MessageSquare, Terminal, User, Users, FileText, Activity, Zap, Info, Sparkles, GitBranch, LayoutPanelLeft, ListMusic, ChevronRight, ChevronLeft, Play, Pause, Wrench, Cpu, AlertTriangle, Hash, Clock, FileCode, Settings2, ChevronDown, ChevronUp, Copy, Check, Maximize2, X, Repeat, Globe, ExternalLink, Target, DollarSign, Filter, ListChevronsDownUp, ListChevronsUpDown, PanelRight } from "lucide-react";
import Link from "next/link";
import { AgentBadge, Badge, Button, Skeleton } from "@/components/ui";
import AgentSigil from "@/components/icons/AgentSigil";
import SourceBadge from "@/components/SourceBadge";
import { pluginUsage, sessionUsage, type SessionUsage, type SessionUsageFields, type UsageRow } from "@/lib/sessionUsage";
import CopilotSourceBadge from "@/components/CopilotSourceBadge";
import AntigravitySourceBadge from "@/components/AntigravitySourceBadge";
import SummaryPanel from "@/components/summarizer/SummaryPanel";
import SessionLinksPanel from "@/components/SessionLinksPanel";
import { apiFetch, artifactUrl } from "@/lib/api";
import { formatTokens, formatCost } from "@/lib/format";
import { timeAgo } from "@/lib/notifications";
import { resolveSessionBackTarget } from "@/lib/navigation";
import { CostStatus, COST_STATUS_LABELS, COST_STATUS_HINTS, outcomeLabel } from "@/lib/hermesTelemetry";
import { normalizeTraceEvents, type Event } from "@/lib/traceEvents";
import { traceAdapter, type TraceSpan } from "@/lib/traceTree";
import TraceView from "@/components/trace/TraceView";

// Harnesses emit different event schemas. Keep that compatibility boundary
// explicit while the normalized Event shape remains intentionally permissive.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TraceValue = any;

interface Artifact {
  name: string;
  path: string;
  type: 'video' | 'image' | 'document' | 'terminal';
}

/* A deliverable artifact from this session. kind "page" is a hosted claude.ai
   page published by Claude Code's Artifact tool; kind "site" is a deployed
   Codex Site; kind "document" is a local doc like Antigravity's
   task/plan/walkthrough (has path) — those already render in the local-files
   list, so this panel only shows url-bearing entries. */
interface PublishedArtifact {
  kind?: "page" | "site" | "document";
  url?: string | null;
  path?: string | null;
  title?: string | null;
  description?: string | null;
  favicon?: string | null;
  file_name?: string | null;
  timestamp?: string | null;
}

interface Session extends SessionUsageFields {
  id: string;
  agent: string;
  project: string;
  timestamp: string;
  display?: string;
  text?: string;
  mcp_tools: string[];
  subagents: string[];
  has_plan: boolean;
  plans: TraceValue[];
  model?: string;
  models_used?: string[];
  tokens?: { input: number; output: number; cached: number; total: number; cost?: number; source?: "usage" | "context" };
  cost?: number;
  cost_source?: "reported" | "estimated";
  artifacts?: Artifact[];
  published_artifacts?: PublishedArtifact[];
  /** Copilot-only: which surface (cli vs vscode) */
  copilot_source?: string;
  /** Antigravity-only: which surface (cli / ide / app) */
  antigravity_source?: string;
  /** Hermes-only */
  source_subtype?: string;
  /** Hermes-only: owning profile (~/.hermes/profiles/<name>); absent = default home */
  hermes_profile?: string;
  /** DSH-only: capability set the harness resolved at RUN TIME for this
   *  session, read back from its own log. DSH loads skills/plugins dynamically,
   *  so this legitimately differs between sessions in the same workspace and
   *  must never be substituted with a scan of what is installed on disk. */
  /** Qoder records no token counts — every usage block it writes has zeroed
   *  counters — and bills in credits instead. The trace header shows these
   *  rather than a row of zeros that reads like a failed scan. */
  qoder?: {
    credits?: number;
    delegated_credits?: number;
    total_credits?: number;
    cli_version?: string;
    /** Skills and MCP servers THIS run was offered, read from the session's
     *  own log. Many are plugin-scoped (better-harness, qoder-qmind), so the
     *  generic /config list describes a different agent entirely. */
    skills_available?: string[];
    mcp_servers?: string[];
  };
  dsh?: {
    agent_preset?: string;
    /** Presets the session ran under, in order; >1 means it hot-swapped. */
    preset_chain?: string[];
    models_used?: string[];
    providers_used?: string[];
    skills_catalog?: { name: string; description?: string }[];
    tools_available?: string[];
    /** File-sandbox + approval posture. `*_source: "delegation"` means the
     *  value was inherited from a parent rather than set for this session. */
    sandbox?: {
      mode?: string;
      mode_source?: string;
      approval?: string;
      approval_source?: string;
      permission_preset?: string;
    };
    /** Latency breakdown derived from the log; matches DSH's own UI footer. */
    metrics?: {
      turns?: number;
      steps?: number;
      llm_ms?: number | null;
      tool_ms?: number | null;
      ttft_ms_avg?: number | null;
      output_tok_per_sec?: number | null;
      cache_hit_pct?: number | null;
    };
  };
  parent_session_id?: string | null;
  end_reason?: string | null;
  /** Hermes-only: how the cost figure was arrived at (absent on other agents). */
  cost_status?: CostStatus;
  /** Hermes-only: canonical outcome bucket for end_reason. */
  outcome?: string | null;
  /** Hermes-only: the raw end_reason behind `outcome`, null when there was none. */
  outcome_raw?: string | null;
  /** TRACE loop metadata; present only on loop sessions (see backend /sessions) */
  loop?: TraceValue;
  /** Goal Mode (`/goal`); a session can set several, so this is a list */
  goals?: TraceValue[];
  /** Claude Code records that lack local usage and therefore cannot be priced. */
  untracked_background?: { recaps: number; titles: number; compactions: number; total: number };
}


type StepKind = "user" | "assistant" | "reasoning" | "tool" | "tool_result" | "meta" | "other";

interface Step {
  idx: number;
  kind: StepKind;
  label: string;
  ts?: number;
  tokens?: StepTokens | null;
}

/** Per-step (per-API-call) token usage — discussion #128. */
interface StepTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/* Extract per-step token usage where the trace records it:
   - Claude / Cursor: each assistant JSONL line carries `message.usage`
     (one API call's usage, repeated on every line of that call);
   - Codex: `token_count` event_msgs report per-turn usage — attached to the
     preceding event as `_tt_tokens` in normalizeTraceEvents;
   - OpenCode: `step-finish` parts carry usage — attached backend-side as
     `tokens` on the step's last event. */
function eventTokens(evt: TraceValue): StepTokens | null {
  const u = evt.message?.usage || evt._tt_tokens;
  if (u && (u.input_tokens != null || u.output_tokens != null)) {
    return {
      input: u.input_tokens || 0,
      output: u.output_tokens || 0,
      cacheRead: u.cache_read_input_tokens ?? u.cached_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens || 0,
    };
  }
  const t = evt.tokens;
  if (t && typeof t === "object" && (t.input != null || t.output != null)) {
    return {
      input: t.input || 0,
      output: t.output || 0,
      cacheRead: t.cache?.read || 0,
      cacheWrite: t.cache?.write || 0,
    };
  }
  return null;
}

function isToolCallType(type: unknown): boolean {
  return type === "function_call" || type === "custom_tool_call" || type === "tool_use";
}

function isToolOutputType(type: unknown): boolean {
  return type === "function_call_output" || type === "custom_tool_call_output";
}

function eventKind(evt: Event): StepKind {
  const type = evt.type;
  const role = evt.role || evt.message?.role;
  const payloadType = (evt.payload as TraceValue)?.type;

  // Codex event_msg sub-types
  if (type === "event_msg" && payloadType === "user_message") return "user";
  if (type === "event_msg" && payloadType === "agent_message") return "assistant";
  if (type === "event_msg" && payloadType === "agent_reasoning") return "reasoning";
  if ((type === "event_msg" || type === "response_item") && isToolOutputType(payloadType)) return "tool_result";

  if (type === "session_meta" || type === "event_msg" || type === "turn_context") return "meta";
  if (type === "agent_reasoning" || evt.thoughts || payloadType === "reasoning" || type === "assistant_thinking") return "reasoning";

  if (Array.isArray(evt.payload) && (evt.payload as TraceValue[]).some((p: TraceValue) => p.kind === "thinking" || p.type === "thinking")) return "reasoning";
  if (role === "assistant" && Array.isArray(evt.message?.content) && evt.message.content.some((c: TraceValue) => c.type === "thinking" || c.type === "thought")) return "reasoning";
  if (evt.toolCalls || isToolCallType(payloadType)) return "tool";
  if (role === "assistant" && Array.isArray(evt.message?.content) && evt.message.content.some((c: TraceValue) => c.type === "tool_use")) return "tool";
  if ((type === "user" || role === "user") && Array.isArray(evt.message?.content) && evt.message.content.some((c: TraceValue) => c.type === "tool_result")) return "tool_result";
  if (type === "user" || role === "user" || (type === "response_item" && evt.payload?.role === "user") || type === "request_item") return "user";
  if (type === "assistant" || role === "assistant" || role === "model" || role === "gemini" || type === "model" || type === "gemini" || (type === "response_item" && evt.payload?.role === "assistant" && evt.payload?.type === "message")) return "assistant";
  return "other";
}

/* Extract the model reasoning-effort setting an agent ran at, as ordered-distinct
   enum strings (e.g. ["medium","xhigh"]). Each supported agent records it in its
   own place in the raw (pre-normalization) detail events; agents that don't
   record a discrete effort/level setting return []. The caller joins the result
   with " → " so a session that changed effort mid-run shows the progression.
   Only agents with a real signal are listed — see the reasoning-effort audit. */
function reasoningEffortTimeline(agent: string | null, rawEvents: TraceValue[]): { ts: number; effort: string }[] {
  const pts: { ts: number; effort: string }[] = [];
  const add = (e: TraceValue, v: TraceValue) => { if (typeof v === "string" && v) pts.push({ ts: normalizeTs(e) ?? 0, effort: v }); };
  for (const e of rawEvents) {
    switch (agent) {
      case "codex": // per-turn turn_context; newer builds mirror under collaboration_mode
        if (e.type === "turn_context") add(e, e.payload?.effort ?? e.payload?.collaboration_mode?.settings?.reasoning_effort);
        break;
      case "claude": // top-level `effort` on assistant records (CLI 2.1.212+; absent = unknown)
        if (e.type === "assistant") add(e, e.effort);
        break;
      case "grok": // top-level reasoning_effort on assistant turns
        if (e.type === "assistant") add(e, e.reasoning_effort);
        break;
      case "copilot": // model_change events surfaced as reasoning_effort by the backend
        if (e.type === "reasoning_effort") add(e, e.payload?.effort);
        break;
      case "hermes": // session-level reasoning_config.effort surfaced on session_meta
        if (e.type === "session_meta") add(e, e.payload?.effort);
        break;
      case "pi": // dedicated thinking_level_change events (off/medium/high)
        if (e.type === "thinking_level_change") add(e, e.thinkingLevel);
        break;
    }
  }
  return pts;
}

/* Ordered-distinct effort values across the session (e.g. ["medium","xhigh"]),
   for the single context-panel row; the caller joins them with " → ". */
function extractReasoningEfforts(agent: string | null, rawEvents: TraceValue[]): string[] {
  const out: string[] = [];
  for (const { effort } of reasoningEffortTimeline(agent, rawEvents)) if (!out.includes(effort)) out.push(effort);
  return out;
}

function normalizeTs(evt: Event): number | undefined {
  if (typeof evt.normalized_timestamp === "number") return evt.normalized_timestamp;
  if (evt.timestamp) {
    const t = new Date(evt.timestamp).getTime();
    if (!Number.isNaN(t)) return t;
  }
  return undefined;
}

const STEP_ICONS: Record<StepKind, React.ReactNode> = {
  user: <User size={11} className="text-[var(--tt-brand)]" />,
  assistant: <MessageSquare size={11} className="text-[var(--tt-success-fg)]" />,
  reasoning: <Brain size={11} className="text-[var(--tt-warn-fg)]" />,
  tool: <Wrench size={11} className="text-sky-400" />,
  tool_result: <Terminal size={11} className="text-[var(--tt-fg-dim)]" />,
  meta: <Info size={11} className="text-[var(--tt-fg-faint)]" />,
  other: <Zap size={11} className="text-[var(--tt-fg-faint)]" />,
};

const stepRingClass: Record<StepKind, string> = {
  user: "ring-2 ring-blue-500/70",
  assistant: "ring-2 ring-emerald-500/70",
  reasoning: "ring-2 ring-amber-500/70",
  tool: "ring-2 ring-sky-500/70",
  tool_result: "ring-2 ring-slate-500/70",
  meta: "ring-2 ring-slate-600/60",
  other: "ring-2 ring-slate-600/60",
};

function stepLabel(evt: Event, kind: StepKind): string {
  if (kind === "tool") {
    if (evt.toolCalls?.[0]) return displayText(evt.toolCalls[0].name) || "Tool call";
    const tu = Array.isArray(evt.message?.content) ? evt.message.content.find((c: TraceValue) => c.type === "tool_use") : null;
    if (tu) return displayText(tu.name) || "Tool call";
    if (isToolCallType(evt.payload?.type)) return displayText(evt.payload.name) || "Tool call";
  }
  if (kind === "user") {
    // Codex event_msg user_message
    if (evt.type === "event_msg" && (evt.payload as TraceValue)?.type === "user_message") {
      return (displayText((evt.payload as TraceValue).message) || "User Query").slice(0, 40);
    }
    const c = evt.message?.content || evt.payload?.content;
    const text = displayText(c);
    return (text || "User Query").slice(0, 40);
  }
  if (kind === "assistant") return "Response";
  if (kind === "reasoning") return "Reasoning";
  if (kind === "tool_result") return "Tool output";
  if (kind === "meta") return evt.type;
  return evt.type || "event";
}

export default function SessionDetailPage() {
  const params = useParams();
  const router = useRouter();
  const id = params?.id as string;
  const searchParams = useSearchParams();
  const agent = searchParams.get("agent");
  const fromParam = searchParams.get("from");
  const initialTab = (() => {
    const t = searchParams.get("tab");
    return t === "tools" || t === "artifacts" || t === "raw" || t === "agents" || t === "context" ? t : "context";
  })();

  const [events, setEvents] = useState<Event[]>([]);
  // Raw, un-normalized trace events. normalizeTraceEvents drops `turn_context`
  // (and token_count) for Codex so they don't clutter the step view, but the
  // Session Context panel still needs turn_context (sandbox / approval policy /
  // reasoning effort). Keep the raw array so the context reads survive.
  const [rawEvents, setRawEvents] = useState<TraceValue[]>([]);
  const [loading, setLoading] = useState(true);
  const [sessionInfo, setSessionInfo] = useState<Session | null>(null);
  const [hermesOverlay, setHermesOverlay] = useState<TraceValue | null>(null);
  const [allHermesSessions, setAllHermesSessions] = useState<Session[] | null>(null);
  const [grokForensics, setGrokForensics] = useState<TraceValue | null>(null);
  const [delegation, setDelegation] = useState<TraceValue | null>(null);
  // Subagent drill-in: holds the spawn entry whose trace is open in the
  // slide-over viewer. Parent trace state (scrubber, tabs) stays untouched.
  const [subagentView, setSubagentView] = useState<TraceValue | null>(null);

  // The workspace uses rich trace adapters where verified, and recording-order
  // adapters elsewhere. Every harness can still open its legacy step view.
  const [stepView, setStepView] = useState(false);
  // Child spans fetched on demand, keyed by the agent span they belong under.
  // Tagged with the session id so navigating to another session drops them.
  const [fetchedChildren, setFetchedChildren] = useState<{ sid?: string; byAgent: Record<string, TraceSpan[]> }>({ byAgent: {} });

  // Trace View States
  const [splitView, setSplitView] = useState(false);
  const [splitCompact, setSplitCompact] = useState(true);
  const [playbackIndex, setPlaybackIndex] = useState(1000);
  // High-water mark of how much of the trace has been revealed. Playback
  // truncates the transcript to `playbackIndex`, but seeking BACK must not
  // re-hide steps already on screen: if it did, the seek target would always
  // be the last rendered card and the conversation would pin to the bottom
  // with nothing below it. The visible slice is max(playbackIndex, this).
  const [revealedCount, setRevealedCount] = useState(1000);
  const [isPlaying, setIsPlaying] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<"context" | "tools" | "artifacts" | "agents" | "raw">(initialTab);
  const [activeStep, setActiveStep] = useState<number | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(true);
  // Session context is available immediately in both reading modes.
  const [stepSidebarOpen, setStepSidebarOpen] = useState(true);
  const [traceSidebarOpen, setTraceSidebarOpen] = useState(true);
  const [copiedId, setCopiedId] = useState(false);
  const [projectConfig, setProjectConfig] = useState<TraceValue>(null);
  const stepRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const stepIndexRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const waterfallRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const seekScrollRaf = useRef<number | null>(null);

  const [filterOpen, setFilterOpen] = useState(false);
  const [selectedFilters, setSelectedFilters] = useState<Set<string>>(new Set());
  const filterBtnRef = useRef<HTMLButtonElement | null>(null);
  const [filterAnchor, setFilterAnchor] = useState<{ top: number; right: number; listMaxH: number } | null>(null);
  const updateFilterOpen = (open: boolean) => {
    setFilterOpen(open);
    if (!open) setFilterAnchor(null);
  };

  // The filter panel is portalled to <body>: the session layout's backdrop-blur
  // ancestors break `position: fixed` inside the aside, and the aside's own
  // overflow-y-auto would clip the panel. Anchor it to the button and size the
  // category list to the room actually left below it, so short viewports don't
  // push rows past the fold on a page that never scrolls.
  useEffect(() => {
    if (!filterOpen) return;
    const place = () => {
      const el = filterBtnRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const top = r.bottom + 4;
      setFilterAnchor({
        top,
        right: Math.max(8, window.innerWidth - r.right),
        listMaxH: Math.max(120, Math.min(300, window.innerHeight - top - 76)),
      });
    };
    place();
    window.addEventListener("resize", place);
    // capture: the aside scrolls, not the window, so the panel follows the button
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [filterOpen]);

  useEffect(() => {
    if (id && agent) {
      // 1. Fetch Session Metadata (for tokens/insights)
      apiFetch(`/sessions`)
        .then(res => res.json())
        .then(data => {
           const info = data.find((s: TraceValue) => s.id === id);
           if (info) setSessionInfo(info);
           if (agent === "hermes") {
             setAllHermesSessions(data.filter((s: TraceValue) => s.agent === "hermes"));
           }
        })
        .catch(() => {});

      // 2. Fetch Detailed Trace
      apiFetch(`/sessions/${id}?agent=${agent}${agent === "codex" ? "&raw=true" : ""}`)
        .then((res) => res.json())
        .then((data) => {
          const evts = normalizeTraceEvents(agent, data);
          const rawList = Array.isArray(data) ? data : (data?.messages || []);
          setRawEvents(rawList);
          setEvents(evts);
          setPlaybackIndex(evts.length);
          setRevealedCount(evts.length);
          setLoading(false)
        })
        .catch((err) => {
          console.error("Failed to fetch session detail:", err);
          setLoading(false);
        });

      // 3. Hermes-only overlay: per-API-call latency, cache hit, memory I/O
      if (agent === "hermes") {
        apiFetch(`/sessions/${id}/hermes-overlay`)
          .then(res => res.json())
          .then(data => setHermesOverlay(data))
          .catch(() => setHermesOverlay(null));
      }

      // 4. Grok Build rich forensics (token progression, permissions, tools, phases, plan mode)
      if (agent === "grok") {
        apiFetch(`/sessions/${id}/grok-forensics`)
          .then(res => res.json())
          .then(data => setGrokForensics(data))
          .catch(() => setGrokForensics(null));
      }

      // 5. Delegation overlay: subagent spawns + delegated token/cost attribution.
      // Only agents whose logs record spawns at all (claude full, cursor count-only,
      // grok/codex/antigravity/opencode/zcode/hermes parent-child links, dsh full via
      // its children's own session logs, qoder full but in credits — it records
      // no token counts at all).
      if (["claude", "cursor", "opencode", "hermes", "grok", "codex", "antigravity", "dsh", "qoder", "qoder-cn", "zcode"].includes(agent)) {
        apiFetch(`/sessions/${id}/delegation?agent=${agent}`)
          .then(res => res.json())
          .then(data => setDelegation(data && data.supported ? data : null))
          .catch(() => setDelegation(null));
      }
    }
  }, [id, agent]);

  // Timeline Auto-play logic
  useEffect(() => {
    if (!isPlaying) return;
    const interval = setInterval(() => {
      setPlaybackIndex((prev) => {
        if (prev >= events.length) {
          setIsPlaying(false);
          return prev;
        }
        const next = prev + 1;
        const target = next - 1;
        setActiveStep(target);
        requestAnimationFrame(() => {
          stepRefs.current[target]?.scrollIntoView({ behavior: "smooth", block: "center" });
          stepIndexRefs.current[target]?.scrollIntoView({ behavior: "smooth", block: "nearest" });
          waterfallRefs.current[target]?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
        return next;
      });
    }, 600);
    return () => clearInterval(interval);
  }, [isPlaying, events.length]);

  const togglePlay = () => {
    if (!isPlaying && playbackIndex >= events.length) {
      setPlaybackIndex(0);
      setRevealedCount(0);
      setActiveStep(null);
    }
    setIsPlaying((v) => !v);
  };

  const visibleEvents = useMemo(() => {
     return events.slice(0, Math.max(playbackIndex, revealedCount));
  }, [events, playbackIndex, revealedCount]);

  // SAFE Helper to check content for a type (Fixes TypeError)
  const hasContentType = (event: Event, type: string) => {
    const content = event.message?.content;
    if (Array.isArray(content)) {
      return content.some((c: TraceValue) => c.type === type);
    }
    return false;
  };

  // Per-step token usage, deduped: Claude splits one API call across several
  // JSONL lines that all repeat the same `message.usage`, so only the first
  // line of each message id gets the usage attributed (#128).
  const stepTokens = useMemo(() => {
    const out: (StepTokens | null)[] = new Array(events.length).fill(null);
    let lastMsgId: string | null = null;
    events.forEach((e: TraceValue, i) => {
      const t = eventTokens(e);
      if (!t) return;
      const msgId = e.message?.id;
      if (msgId && msgId === lastMsgId) return;
      if (msgId) lastMsgId = msgId;
      out[i] = t;
    });
    return out;
  }, [events]);

  // The reasoning effort in effect at each step, so a reasoning card can show it
  // and a mid-session change is visible where it happened. Built from the raw
  // (pre-normalization) events because some agents record effort on events that
  // normalizeTraceEvents strips from the step view (e.g. codex turn_context).
  const stepReasoningEffort = useMemo(() => {
    const timeline = reasoningEffortTimeline(agent, rawEvents);
    if (!timeline.length) return new Array(events.length).fill(undefined);
    const sorted = [...timeline].sort((a, b) => a.ts - b.ts);
    const effortAt = (ts: number) => {
      let cur: string | undefined = sorted[0].effort; // before the first change → first known effort
      for (const p of sorted) { if (p.ts <= ts) cur = p.effort; else break; }
      return cur;
    };
    return events.map((e) => effortAt(normalizeTs(e) ?? 0));
  }, [agent, rawEvents, events]);

  // Steps for left index
  const steps: Step[] = useMemo(
    () =>
      events.map((evt, idx) => {
        const kind = eventKind(evt);
        return { idx, kind, label: stepLabel(evt, kind), ts: normalizeTs(evt), tokens: stepTokens[idx] };
      }),
    [events, stepTokens]
  );

  const stepCategoryCounts = useMemo(() => {
    const map: Record<string, { count: number, kind: StepKind }> = {};
    steps.forEach((s) => {
      const key = s.kind === "user" ? "User Prompt" : (s.label || s.kind);
      if (!map[key]) {
        map[key] = { count: 0, kind: s.kind };
      }
      map[key].count += 1;
    });
    const priority: Record<string, number> = {
      "User Prompt": 1,
      "Response": 2,
    };
    return Object.entries(map).sort((a, b) => {
      const pA = priority[a[0]] || 99;
      const pB = priority[b[0]] || 99;
      if (pA !== pB) return pA - pB;
      return b[1].count - a[1].count;
    });
  }, [steps]);

  // Stats
  const stats = useMemo(() => {
    let toolCalls = 0;
    let reasoning = 0;
    let errors = 0;
    let userTurns = 0;
    const timestamps: number[] = [];
    events.forEach((e) => {
      const k = eventKind(e);
      if (k === "tool") toolCalls++;
      if (k === "reasoning") reasoning++;
      if (k === "user") userTurns++;
      const ts = normalizeTs(e);
      if (ts) timestamps.push(ts);
      const raw = JSON.stringify(e).toLowerCase();
      if (raw.includes('"is_error":true') || raw.includes("exception")) errors++;
    });
    let duration = "—";
    if (timestamps.length >= 2) {
      const ms = Math.max(...timestamps) - Math.min(...timestamps);
      duration = ms > 60000 ? `${(ms / 60000).toFixed(1)}m` : `${(ms / 1000).toFixed(1)}s`;
    }
    return { total: events.length, toolCalls, reasoning, userTurns, errors, duration };
  }, [events]);

  // Models used across the session (distinct, in order of first appearance)
  const modelsUsed = useMemo(() => {
    const seen = new Set<string>();
    const order: string[] = [];
    const push = (m?: string) => {
      if (m && !seen.has(m)) {
        seen.add(m);
        order.push(m);
      }
    };
    events.forEach((e: TraceValue) => {
      push(e.message?.model); // Claude per-message
      push(e.model); // some providers
      if (e.type === "session_meta") {
        push(e.payload?.model);
      }
      if (e.type === "turn_context") {
        push(e.payload?.model);
      }
      if (e.payload?.model) push(e.payload.model);
    });
    // Agents whose trace events don't carry per-message models (e.g. OpenCode)
    // surface the list at the session level instead (#39, mixed-model sessions).
    (sessionInfo?.models_used ?? []).forEach(push);
    return order;
  }, [events, sessionInfo]);

  // Context Inspector
  const context = useMemo(() => {
    // turn_context is stripped from `events` (see normalizeTraceEvents), so read
    // it from the raw trace for the context panel.
    const meta = events.find((e) => e.type === "session_meta")?.payload;
    const turnCtx = rawEvents.find((e) => e.type === "turn_context")?.payload;
    const firstSystem = events.find((e) => e.type === "user" && typeof e.message?.content === "string")?.message?.content;
    // Reasoning effort the agent ran at, per agent (see extractReasoningEfforts).
    // Dispatch on the `agent` the trace was fetched with, so it agrees with rawEvents.
    const reasoningEfforts = extractReasoningEfforts(agent, rawEvents);
    return {
      sessionId: id,
      agent: sessionInfo?.agent,
      // Prefer the scanner's latest observed model; Codex can switch models
      // mid-session and exposes its provider separately below.
      model: sessionInfo?.model || modelsUsed.at(-1) || meta?.model,
      modelsUsed,
      provider: meta?.model_provider,
      cwd: meta?.cwd || sessionInfo?.project,
      sandbox: (() => {
        const sb = meta?.sandbox_policy || turnCtx?.sandbox_policy;
        // Codex sandbox_policy is an object ({type/mode, network_access, …});
        // show the mode compactly instead of dumping the whole JSON blob.
        return sb && typeof sb === "object" ? (sb.mode || sb.type || JSON.stringify(sb)) : sb;
      })(),
      approvalPolicy: meta?.approval_policy || turnCtx?.approval_policy,
      reasoningEffort: reasoningEfforts.length ? reasoningEfforts.join(" → ") : undefined,
      // pi calls it "thinking level" (off/medium/high); label its row to match.
      reasoningEffortLabel: agent === "pi" ? "Thinking Level" : "Reasoning Effort",
      instructions: meta?.instructions || turnCtx?.instructions,
      env: meta?.env,
      systemPrompt: typeof firstSystem === "string" ? firstSystem : undefined,
      projectConfig,
      // What THIS run used, from the scanner. projectConfig above is only what
      // is installed on disk for the project.
      usage: sessionUsage(sessionInfo),
      // DSH's runtime-resolved capability set for THIS session (see backend).
      dsh: agent === "dsh" ? sessionInfo?.dsh : undefined,
      // Same for Qoder: its session log records the skills and MCP servers the
      // run was actually offered.
      qoder: (agent === "qoder" || agent === "qoder-cn") ? sessionInfo?.qoder : undefined,
    };
  }, [agent, events, rawEvents, sessionInfo, modelsUsed, projectConfig, id]);

  // Fetch per-project config (skills + MCPs) once we know the cwd.
  // NOTE: /config reports what is installed for CLAUDE CODE on disk, so it must
  // not be shown for agents that resolve their own capabilities. DSH loads
  // skills/plugins at runtime and records the live catalog in its session log
  // (surfaced as sessionInfo.dsh), so rendering Claude's list there would
  // assert capabilities the run never had.
  useEffect(() => {
    // Qoder is the same case as DSH: it resolves skills and MCP servers at run
    // time (many of them plugin-scoped, e.g. better-harness, qoder-qmind) and
    // records the live set in its own session log. /config would have shown
    // this project 48 skills that are all user-scoped Claude/Gemini/Qwen ones
    // and none of Qoder's — capabilities the run never had.
    if (agent === "dsh" || agent === "qoder" || agent === "qoder-cn") return;
    const cwd = events.find((e) => e.type === "session_meta")?.payload?.cwd || sessionInfo?.project;
    if (!cwd) return;
    apiFetch(`/config?project=${encodeURIComponent(cwd)}`)
      .then((r) => r.json())
      .then(setProjectConfig)
      .catch(() => {});
  }, [events, sessionInfo, agent]);

  // Index tool results by tool_use_id or Codex call_id. Built once
  // per events change so the tool summary and waterfall can pair a call to its
  // result in O(1) instead of rescanning the whole event array per tool_use
  // (that rescan was O(n²) and dominated load time on long traces).
  const toolResultByUseId = useMemo(() => {
    const map = new Map<string, Event>();
    for (const e of events) {
      if (e.type === "response_item" && isToolOutputType(e.payload?.type) && e.payload.call_id) {
        map.set(e.payload.call_id, e);
      }
      if (e.type === "user" && Array.isArray(e.message?.content)) {
        for (const c of e.message.content as TraceValue[]) {
          const rid = c?.tool_use_id;
          if (rid && !map.has(rid)) map.set(rid, e);
        }
      }
    }
    return map;
  }, [events]);

  // Spawned children this session has, whatever the harness calls them: agents
  // with per-child transcripts report `subagents`, the SQLite harnesses
  // (opencode/hermes) only link child session ids. Either way, a non-zero count
  // is what earns the Agents tab.
  const subagentCount = (delegation?.subagents?.length ?? 0)
    || (delegation?.child_session_ids?.length ?? 0);

  const toolUseIds = useMemo(() => {
    const ids = new Set<string>();
    for (const e of events) {
      if (Array.isArray(e.message?.content)) {
        for (const c of e.message.content as TraceValue[]) {
          if (c?.type === "tool_use" && c.id) ids.add(c.id);
        }
      }
    }
    return ids;
  }, [events]);

  // Tool summary
  const toolSummary = useMemo(() => {
    const rows: { name: string; start: number; duration: number }[] = [];
    events.forEach((evt) => {
      const ts = normalizeTs(evt);
      if (evt.message?.role === "assistant" && Array.isArray(evt.message?.content)) {
        const tu = evt.message.content.find((c: TraceValue) => c.type === "tool_use");
        if (tu && ts) {
          const result = toolResultByUseId.get(tu.id);
          const end = (result && normalizeTs(result)) || ts + 200;
          rows.push({ name: tu.name, start: ts, duration: end - ts });
        }
      }
      if (evt.toolCalls && ts) {
        evt.toolCalls.forEach((tc: TraceValue) => rows.push({ name: tc.name, start: ts, duration: 300 }));
      }
      if (isToolCallType(evt.payload?.type) && ts) {
        const result = toolResultByUseId.get(evt.payload.call_id);
        const end = result && normalizeTs(result);
        rows.push({ name: evt.payload.name, start: ts, duration: end == null ? 400 : Math.max(0, end - ts) });
      }
    });
    const m: Record<string, { count: number; total: number }> = {};
    rows.forEach((r) => {
      m[r.name] = m[r.name] || { count: 0, total: 0 };
      m[r.name].count++;
      m[r.name].total += r.duration;
    });
    return Object.entries(m)
      .map(([name, v]) => ({ name, count: v.count, avg: v.total / v.count }))
      .sort((a, b) => b.count - a.count);
  }, [events, toolResultByUseId]);

  const jumpTo = (idx: number) => {
    setActiveStep(idx);
    setPlaybackIndex((p) => Math.max(p, idx + 1));
    requestAnimationFrame(() => {
      stepRefs.current[idx]?.scrollIntoView({ behavior: "smooth", block: "center" });
      waterfallRefs.current[idx]?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  const handlePlayback = (idx: number) => {
    setPlaybackIndex(idx);
    // Keep what's already revealed on screen (including anything an in-flight
    // replay had reached) so seeking moves the playhead through the transcript
    // rather than truncating it to the target.
    setRevealedCount((r) => Math.max(r, playbackIndex, idx));
    if (events.length === 0) return;
    // Step 0 reveals nothing, so no step is active — same reset togglePlay uses.
    // Using 0 here would light up row 000 while it is also dimmed as "beyond".
    const targetIdx = idx > 0 ? idx - 1 : null;
    setActiveStep(targetIdx);
    if (targetIdx === null) return;
    // A drag fires `input` on every pixel. A smooth scroll restarted on each
    // one never arrives, so the pane appears frozen; seek instantly and keep at
    // most one pending frame. Auto-play keeps `smooth` — one step per 600ms has
    // room to animate.
    if (seekScrollRaf.current !== null) cancelAnimationFrame(seekScrollRaf.current);
    seekScrollRaf.current = requestAnimationFrame(() => {
      seekScrollRaf.current = null;
      stepRefs.current[targetIdx]?.scrollIntoView({ behavior: "auto", block: "center" });
      stepIndexRefs.current[targetIdx]?.scrollIntoView({ behavior: "auto", block: "nearest" });
      waterfallRefs.current[targetIdx]?.scrollIntoView({ behavior: "auto", block: "nearest" });
    });
  };

  useEffect(() => () => {
    if (seekScrollRaf.current !== null) cancelAnimationFrame(seekScrollRaf.current);
  }, []);

  // Sync active step and inspector on dialogue card click
  const handleStepCardClick = (e: React.MouseEvent, idx: number) => {
    if ((e.target as HTMLElement).closest("button, a, summary, input, textarea, select, [role='button']")) {
      return;
    }
    const selection = typeof window !== "undefined" ? window.getSelection() : null;
    if (selection && selection.toString().trim().length > 0) {
      return;
    }
    setActiveStep(idx);
    requestAnimationFrame(() => {
      stepIndexRefs.current[idx]?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      waterfallRefs.current[idx]?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  // Categorize event parts for split view layouts (Dialogue vs Brain)
  const getEventProfile = (event: Event) => {
    const hasThoughts = Array.isArray(event.thoughts) ? event.thoughts.length > 0 : Boolean(event.thoughts);
    const hasToolCalls = Array.isArray(event.toolCalls) ? event.toolCalls.length > 0 : Boolean(event.toolCalls);
    const isReasoning = event.type === "agent_reasoning" || hasThoughts || (event.message?.role === "assistant" && (hasContentType(event, "thinking") || hasContentType(event, "thought"))) || event.payload?.type === "reasoning" || event.type === "assistant_thinking";
    const isTool = hasToolCalls
      || (event.message?.role === "assistant" && hasContentType(event, "tool_use"))
      || (event.type === "user" && hasContentType(event, "tool_result"))
      || isToolCallType(event.payload?.type)
      || (event.type === "response_item" && isToolOutputType(event.payload?.type))
      || event.type === "tool_call" || event.type === "tool_result";
    const hasThinkingPart = Array.isArray(event.payload) && event.payload.some((p: TraceValue) => p.kind === "thinking" || p.type === "thinking");
    const hasText = (Array.isArray(event.message?.content) && event.message.content.some((c: TraceValue) => (c.type === "text" || c.type === "input_text") && (c.text || c.input_text))) ||
                    (event.type === "response_item" && event.payload?.type === "message" && Array.isArray(event.payload.content) && event.payload.content.some((c: TraceValue) => c.text || c.input_text)) ||
                    (event.type === "assistant" && Array.isArray(event.payload) && event.payload.some((p: TraceValue) => p.value && p.kind !== "thinking")) ||
                    (event.type === "user" && (event.payload?.text || typeof event.payload === 'string')) ||
                    (typeof event.content === 'string' && event.content.trim().length > 0);

    const hasBrain = isReasoning || isTool || hasThinkingPart;
    const hasDialogue = hasText || !hasBrain;
    return { hasDialogue, hasBrain };
  };

  // Check whether the event matches current active step filters
  const isFilterVisible = (event: Event) => {
    if (selectedFilters.size === 0) return true;
    const kind = eventKind(event);
    const baseLabel = stepLabel(event, kind);
    const filterKey = kind === "user" ? "User Prompt" : baseLabel;
    return selectedFilters.has(filterKey);
  };

  // Render an event card wrapper with active highlight ring and optional ref binding
  const renderCard = (event: Event, idx: number, mode: "dialogue" | "brain" | "all", setRef = true) => {
    const kind = eventKind(event);
    return (
      <div
        key={`${idx}-${mode}`}
        ref={setRef ? (el) => { stepRefs.current[idx] = el; } : undefined}
        onClick={(e) => handleStepCardClick(e, idx)}
        className={activeStep === idx ? `${stepRingClass[kind]} rounded-[var(--tt-radius-lg)]` : ""}
      >
        <EventCard
          event={event}
          mode={mode}
          agent={agent}
          tokens={mode !== "brain" ? stepTokens[idx] : undefined}
          reasoningEffort={mode !== "brain" ? stepReasoningEffort[idx] : undefined}
        />
      </div>
    );
  };

  // Waterfall Logic
  const waterfallData = useMemo(() => {
     const tools: TraceValue[] = [];
     events.forEach((evt, idx) => {
        let toolName = "";
        const startTime = evt.normalized_timestamp || (evt.timestamp ? new Date(evt.timestamp).getTime() : 0);
        
        // Claude Tool Call Detection
        if (evt.type === "assistant" && Array.isArray(evt.message?.content)) {
           const tu = evt.message.content.find((c: TraceValue) => c.type === "tool_use");
           if (tu) {
              toolName = tu.name;
              // Look ahead for tool_result from user
              const result = toolResultByUseId.get(tu.id);
              const endTime = result?.normalized_timestamp || (result?.timestamp ? new Date(result.timestamp).getTime() : startTime + 2000);
              tools.push({ name: toolName, start: startTime, end: endTime, id: tu.id, idx });
           }
        }
        // Gemini / Antigravity Tool Call Detection
        if (evt.toolCalls) {
           evt.toolCalls.forEach(tc => {
              tools.push({ name: tc.name, start: startTime, end: startTime + 800, id: tc.name + idx, idx });
           });
        }
        // Codex Tool Call Detection
        if (isToolCallType(evt.payload?.type)) {
           const result = toolResultByUseId.get(evt.payload.call_id);
           const end = result && normalizeTs(result);
           tools.push({ name: evt.payload.name, start: startTime, end: end == null ? startTime + 500 : Math.max(startTime, end), id: (evt.payload.name || "tool") + idx, idx });
        }
     });
     return tools;
  }, [events, toolResultByUseId]);

  const adapter = traceAdapter(agent);
  const baseSpans = useMemo(
    () => (adapter ? adapter.build(events, delegation) : []),
    [adapter, events, delegation],
  );
  // Splice fetched children under their agent span. An agent span the harness
  // has no child trace for is marked loaded so it shows no expand control.
  const traceRoots = useMemo(() => {
    if (!adapter || !id) return baseSpans;
    const childSpans = fetchedChildren.sid === id ? fetchedChildren.byAgent : {};
    const splice = (s: TraceSpan): TraceSpan => {
      if (s.kind === "agent" && s.agent && !s.agent.loaded) {
        const kids = childSpans[s.id];
        if (kids) return { ...s, children: kids.map(splice), agent: { ...s.agent, loaded: true } };
        if (!adapter.childFetch?.(id, s)) return { ...s, agent: { ...s.agent, loaded: true } };
      }
      return s.children.length ? { ...s, children: s.children.map(splice) } : s;
    };
    return baseSpans.map(splice);
  }, [adapter, baseSpans, fetchedChildren, id]);
  const showTrace = !!adapter && !stepView;
  const sidebarOpen = showTrace ? traceSidebarOpen : stepSidebarOpen;
  const setSidebarOpen = showTrace ? setTraceSidebarOpen : setStepSidebarOpen;

  const loadChildSpans = async (span: TraceSpan) => {
    const target = adapter && id ? adapter.childFetch?.(id, span) : null;
    if (!adapter || !target) throw new Error("No child trace for this subagent");
    const res = await apiFetch(target.path);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const evts = normalizeTraceEvents(target.agent, await res.json());
    const built = adapter.buildChild ? adapter.buildChild(evts) : adapter.build(evts, null);
    // Child ids are only unique within the child, and its event indices point
    // into the child's events, not this page's step cards.
    const scope = (s: TraceSpan): TraceSpan => ({
      ...s,
      id: `${span.id}/${s.id}`,
      eventIndex: undefined,
      children: s.children.map(scope),
    });
    // A forked child (Codex) opens with a replay of its parent's history. Those
    // turns predate the spawn or, when re-stamped at fork time, carry no model
    // calls of their own; either way they are the parent's, not the child's.
    const spawnedAt = (span.agent?.callStart ?? span.start) - 2000;
    const own = target.agent === "codex" ? built.filter((s) => s.start >= spawnedAt) : built;
    const usedTokens = (s: TraceSpan): boolean =>
      (s.kind === "llm" && !!s.tokens && s.tokens.input + s.tokens.output > 0) || s.children.some(usedTokens);
    const calledTools = (s: TraceSpan): boolean => s.kind === "tool" || s.kind === "agent" || s.children.some(calledTools);
    const recordsTokens = own.some(usedTokens);
    const isReplay = (s: TraceSpan) =>
      s.kind === "turn" && !calledTools(s) && (recordsTokens ? !usedTokens(s) : s.children.length === 0);
    if (target.agent === "codex") while (own.length > 1 && isReplay(own[0])) own.shift();
    // A child's opening prompt is the task its parent handed it, not a user turn.
    const scoped = (own.length ? own : built).map(scope).map((s, i) =>
      i === 0 && s.kind === "turn" && s.turnKind === "prompt" ? { ...s, title: "Task" } : s,
    );
    setFetchedChildren((prev) => ({
      sid: id,
      byAgent: { ...(prev.sid === id ? prev.byAgent : {}), [span.id]: scoped },
    }));
  };

  const openStep = (idx: number) => {
    setStepView(true);
    // The step list mounts on the next render; wait for its refs.
    setTimeout(() => jumpTo(idx), 60);
  };

  const untrackedBackground = agent === "claude" ? sessionInfo?.untracked_background : undefined;

  return (
    <div className="flex-1 basis-0 min-h-0 bg-[var(--tt-canvas)] text-[var(--tt-fg)] font-sans flex flex-col overflow-hidden">
      <header className="bg-[var(--tt-canvas)]/85 border-b border-[var(--tt-border)] px-6 py-2.5 shrink-0 z-50 backdrop-blur supports-[backdrop-filter]:bg-[var(--tt-canvas)]/65">
        <div className={`${showTrace ? "" : "max-w-[1600px]"} mx-auto flex flex-col gap-2`}>
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3 min-w-0">
              <button
                onClick={() => router.push(resolveSessionBackTarget(searchParams.get("from"), agent))}
                title="Back"
                aria-label="Back"
                className="h-8 w-8 grid place-items-center rounded-[var(--tt-radius)] border border-[var(--tt-border)] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1 transition-colors shrink-0"
              >
                <ArrowLeft size={16} />
              </button>
              <div className="min-w-0">
                <h1 className="mb-1.5 max-w-[min(55vw,900px)] truncate text-lg font-semibold tracking-tight text-[var(--tt-fg)]" title={sessionInfo?.display || sessionInfo?.text || "Session workspace"}>{sessionInfo?.display || sessionInfo?.text || "Session workspace"}</h1>
                <div className="flex items-center gap-2 flex-wrap">
                  {agent && <AgentBadge agent={agent} />}
                  {agent === "copilot" && <CopilotSourceBadge source={sessionInfo?.copilot_source} size="sm" />}
                  {agent === "antigravity" && <AntigravitySourceBadge source={sessionInfo?.antigravity_source} size="sm" />}
                  {agent === "hermes" && <SourceBadge source={sessionInfo?.source_subtype} size="sm" />}
                  {agent === "hermes" && sessionInfo?.hermes_profile && (
                    <Badge variant="outline" size="xs" className="font-mono normal-case" title={`Hermes profile: ~/.hermes/profiles/${sessionInfo.hermes_profile}`}>
                      <Users size={10} /> {sessionInfo.hermes_profile}
                    </Badge>
                  )}
                  <button
                    onClick={() => {navigator.clipboard?.writeText(id)
                        .then(() => { setCopiedId(true); setTimeout(() => setCopiedId(false), 1000); })
                        .catch(() => {});
                    }}
                    title="Copy session id"
                    className={`inline-flex items-center gap-1.5 font-mono text-[11px] px-2 h-6 rounded-md transition-colors ${
                      copiedId
                        ? "text-[var(--tt-success-fg)] border border-[color:var(--tt-success)]/50 bg-[var(--tt-sunken)]"
                        : "text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] bg-[var(--tt-sunken)] border border-[var(--tt-border)]"
                    }`}
                  >
                    {copiedId ? <>Copied <Check size={10} strokeWidth={3} className="text-[var(--tt-success-fg)]" /></> : <>{id.slice(0, 12)}… <Copy size={10} className="opacity-60" /></>}
                  </button>
                  {modelsUsed.slice(0, 3).map((m) => (
                    <Badge key={m} variant="success" size="xs" className="font-mono normal-case max-w-[260px] truncate" title={m}>
                      <Cpu size={10} /> {m}
                    </Badge>
                  ))}
                  {modelsUsed.length > 3 && (
                    <span className="text-[10px] font-mono text-[var(--tt-fg-dim)]">+{modelsUsed.length - 3}</span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap justify-end">
              {sessionInfo?.tokens && (
                <div className="hidden lg:flex items-center gap-3 bg-[var(--tt-sunken)] px-3 h-9 rounded-[var(--tt-radius)] border border-[var(--tt-border)]">
                  {(agent === "qoder" || agent === "qoder-cn") ? (
                    sessionInfo.tokens && sessionInfo.tokens.total > 0 ? (
                      // A compaction snapshot recorded real token counts; show
                      // them next to the credit spend. Ordinary turns still
                      // carry zeros and fall through to the credits-only view.
                      <div className="flex items-center gap-3"
                        title="Qoder bills in credits; the input/output/cached figures come from its auto-compaction snapshot, the only place it persists token counts.">
                        <TokenStat
                          label="Credits"
                          value={(sessionInfo.qoder?.credits ?? 0).toFixed(2)}
                          accent="text-[var(--tt-brand)]"
                        />
                        {!!sessionInfo.qoder?.delegated_credits && (
                          <>
                            <span className="w-px h-5 bg-[var(--tt-border)]" />
                            <TokenStat
                              label="Delegated"
                              value={`+${sessionInfo.qoder.delegated_credits.toFixed(2)}`}
                              accent="text-[var(--tt-violet-fg)]"
                            />
                          </>
                        )}
                        <span className="w-px h-5 bg-[var(--tt-border)]" />
                        <TokenStat label="Input" value={sessionInfo.tokens.input.toLocaleString()} />
                        <span className="w-px h-5 bg-[var(--tt-border)]" />
                        <TokenStat label="Output" value={sessionInfo.tokens.output.toLocaleString()} />
                        <span className="w-px h-5 bg-[var(--tt-border)]" />
                        <TokenStat label="Cached" value={sessionInfo.tokens.cached.toLocaleString()} accent="text-[var(--tt-cyan-fg)]" />
                      </div>
                    ) : (
                      // Ordinary turns report zero token counters and bill in
                      // credits; showing 0 Input/Output/Cached would read as a
                      // failed scan, so show what Qoder recorded and say why.
                      <div
                        className="flex items-center gap-3"
                        title="Qoder records no token counts on ordinary turns — its usage block reports zeros and it bills in credits instead. The $0.00 is a real subscription figure, not a missing value."
                      >
                        <TokenStat
                          label="Credits"
                          value={(sessionInfo.qoder?.credits ?? 0).toFixed(2)}
                          accent="text-[var(--tt-brand)]"
                        />
                        {!!sessionInfo.qoder?.delegated_credits && (
                          <>
                            <span className="w-px h-5 bg-[var(--tt-border)]" />
                            <TokenStat
                              label="Delegated"
                              value={`+${sessionInfo.qoder.delegated_credits.toFixed(2)}`}
                              accent="text-[var(--tt-violet-fg)]"
                            />
                          </>
                        )}
                        <span className="w-px h-5 bg-[var(--tt-border)]" />
                        <TokenStat label="Tokens" value="not recorded" />
                      </div>
                    )
                  ) : agent === "grok" && sessionInfo.tokens.source !== "usage" ? (
                    // Session files only record a context-window footprint.
                    // When unified.jsonl has billed usage, source === "usage"
                    // and we fall through to the Input/Output/Cached row.
                    <>
                      <TokenStat label="Context" value={sessionInfo.tokens.input.toLocaleString()} />
                      <span className="w-px h-5 bg-[var(--tt-border)]" />
                      <TokenStat label="Output" value="—" />
                      <span className="w-px h-5 bg-[var(--tt-border)]" />
                      <TokenStat label="Cached" value="—" accent="text-[var(--tt-cyan-fg)]" />
                    </>
                  ) : (
                    <>
                      <TokenStat label="Input"  value={sessionInfo.tokens.input.toLocaleString()} />
                      <span className="w-px h-5 bg-[var(--tt-border)]" />
                      <TokenStat label="Output" value={sessionInfo.tokens.output.toLocaleString()} />
                      <span className="w-px h-5 bg-[var(--tt-border)]" />
                      <TokenStat label="Cached" value={sessionInfo.tokens.cached.toLocaleString()} accent="text-[var(--tt-cyan-fg)]" />
                      {delegation?.totals?.total > 0 && (
                        <>
                          <span className="w-px h-5 bg-[var(--tt-border)]" />
                          <TokenStat label="Delegated" value={`+${formatTokens(delegation.totals.total)}`} accent="text-[var(--tt-brand)]" />
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
              {adapter && (
                <Button
                  variant="secondary"
                  size="md"
                  onClick={() => setStepView((v) => !v)}
                  title={stepView ? "Turns, model calls, tools and subagents on one timeline" : "Every event as a card, in order"}
                >
                  <GitBranch size={14} />
                  {stepView ? "Session workspace" : "Legacy step view"}
                </Button>
              )}
              {showTrace && (
                <Button
                  variant={sidebarOpen ? "primary" : "secondary"}
                  size="md"
                  onClick={() => setSidebarOpen(!sidebarOpen)}
                  title="Context, tools, artifacts and raw events for this session"
                  aria-expanded={sidebarOpen}
                  aria-controls="session-inspector"
                >
                  <PanelRight size={14} />
                  Inspector
                </Button>
              )}
              {!showTrace && (
                <Button
                  variant={splitView ? "primary" : "secondary"}
                  size="md"
                  onClick={() => setSplitView(!splitView)}
                >
                  <LayoutPanelLeft size={14} />
                  {splitView ? "Unified view" : "Split brain"}
                </Button>
              )}
            </div>
          </div>

          {/* Session counters on their own row, so the controls above never wrap under them */}
          <div className="flex items-center gap-2 flex-wrap">
              <div className="flex items-center gap-1 flex-wrap">
                <StatPill icon={<Hash size={11} />}     label="Steps"  value={stats.total} />
                <StatPill icon={<Wrench size={11} />}   label="Tools"  value={stats.toolCalls} tone="blue" />
                {((sessionInfo?.artifacts?.length ?? 0) + (sessionInfo?.published_artifacts?.filter((p) => p.url).length ?? 0)) > 0 && <StatPill icon={<LayoutPanelLeft size={11} />} label="Arts" value={(sessionInfo?.artifacts?.length ?? 0) + (sessionInfo?.published_artifacts?.filter((p) => p.url).length ?? 0)} tone="emerald" />}
                <StatPill icon={<Brain size={11} />}    label="Reason" value={stats.reasoning} tone="amber" />
                <StatPill icon={<User size={11} />}     label="Turns"  value={stats.userTurns} />
                <StatPill icon={<Clock size={11} />}    label="Dur"    value={stats.duration} />
                <StatPill icon={<AlertTriangle size={11} />} label="Err" value={stats.errors} tone={stats.errors > 0 ? "red" : undefined} />
                {sessionInfo?.loop?.is_loop && (() => {
                  const lp = sessionInfo.loop;
                  const state: string = lp.state ?? "unknown";
                  const variant =
                    state === "active"    ? "success" :
                    state === "expired"   ? "neutral" :
                    state === "cancelled" ? "warn" :
                    "outline";
                  const tip = `${lp.mode} · ${lp.cadence} · ≥${lp.iterations} fires${lp.expired_reason ? " · " + lp.expired_reason : ""}`;
                  return (
                    <Badge variant={variant} size="sm" className="normal-case" title={tip}>
                      <Repeat size={11} /> Loop · {state}
                    </Badge>
                  );
                })()}
                {/* Hermes: how the session ended, and how its cost was arrived at.
                    Lives in this always-visible row rather than the chain banner,
                    which only mounts for chained (compression) sessions. */}
                {agent === "hermes" && sessionInfo && (
                  <HermesOutcomeBadge outcome={sessionInfo.outcome} raw={sessionInfo.outcome_raw} />
                )}
                {agent === "hermes" && sessionInfo && (
                  <HermesCostPill
                    cost={sessionInfo.tokens?.cost ?? sessionInfo.cost}
                    status={sessionInfo.cost_status}
                  />
                )}
                {agent !== "hermes" && sessionInfo?.cost != null && (
                   <StatPill
                     icon={<DollarSign size={11} />}
                     label={sessionInfo.cost_source === "reported" ? "Cost" : "API equiv."}
                     value={formatCost(sessionInfo.cost)}
                     tone="amber"
                   />
                 )}
              </div>
          </div>

          {untrackedBackground && untrackedBackground.total > 0 && (
            <div
              role="note"
              className="flex items-start gap-2 rounded-[var(--tt-radius)] border border-amber-400/30 bg-amber-400/[0.06] px-3 py-2 text-[11px] text-[var(--tt-fg-muted)]"
            >
              <Info size={14} className="mt-0.5 shrink-0 text-amber-300" aria-hidden="true" />
              <span>
                {untrackedBackground.total} Claude Code background record{untrackedBackground.total === 1 ? "" : "s"} without local usage data
                {" "}(recaps {untrackedBackground.recaps}, titles {untrackedBackground.titles}, compactions {untrackedBackground.compactions}); not included in the recorded cost.
              </span>
            </div>
          )}

          {/* Timeline scrubber (drives the step cards, so the trace view has no use for it) */}
          {!loading && !showTrace && events.length > 0 && (
            <div className="bg-[var(--tt-sunken)] px-4 py-3 rounded-[var(--tt-radius)] border border-[var(--tt-border)] flex items-center gap-4">
              <div className="flex items-center gap-1">
                <button
                  onClick={() => handlePlayback(Math.max(0, playbackIndex - 1))}
                  aria-label="Previous step"
                  className="h-8 w-8 grid place-items-center rounded-md text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1 transition-colors"
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  onClick={togglePlay}
                  title={isPlaying ? "Pause replay" : (playbackIndex >= events.length ? "Replay from start" : "Resume replay")}
                  className="h-8 w-8 grid place-items-center rounded-md bg-[var(--tt-brand-strong)] hover:bg-[var(--tt-brand)] text-white transition-colors active:scale-95"
                >
                  {isPlaying ? <Pause size={14} /> : <Play size={14} />}
                </button>
                <button
                  onClick={() => handlePlayback(Math.min(events.length, playbackIndex + 1))}
                  aria-label="Next step"
                  className="h-8 w-8 grid place-items-center rounded-md text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1 transition-colors"
                >
                  <ChevronRight size={16} />
                </button>
              </div>
              <div className="flex-1 flex flex-col gap-1.5">
                <input
                  type="range"
                  min="0"
                  max={events.length}
                  value={playbackIndex}
                  onChange={(e) => handlePlayback(parseInt(e.target.value))}
                  className="w-full h-1 rounded-full appearance-none cursor-pointer accent-[var(--tt-brand)]"
                  style={{ background: `linear-gradient(to right, var(--tt-brand) 0%, var(--tt-brand) ${(playbackIndex / Math.max(1, events.length)) * 100}%, rgba(255,255,255,0.06) ${(playbackIndex / Math.max(1, events.length)) * 100}%, rgba(255,255,255,0.06) 100%)` }}
                />
                <div className="flex justify-between text-[10px] tabular text-[var(--tt-fg-dim)]">
                  <span className="uppercase tracking-[0.16em]">Start</span>
                  <span className="font-mono text-[var(--tt-brand)]">Step {playbackIndex} / {events.length}</span>
                  <span className="uppercase tracking-[0.16em]">End</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </header>

      {loading ? (
        <div className="flex-1 flex items-center justify-center text-[var(--tt-fg-dim)] flex-col gap-4 p-12">
          <div className="w-full max-w-3xl space-y-3">
            <Skeleton className="h-10 w-1/2" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
          <span className="text-[11px] uppercase tracking-[0.18em] text-[var(--tt-fg-dim)]">Loading session trace…</span>
        </div>
      ) : events.length === 0 && !showTrace ? (
        <div className="flex-1 flex items-center justify-center p-12">
          <div className="max-w-md text-center space-y-4">
            <div className="inline-flex items-center justify-center w-12 h-12 rounded-[var(--tt-radius-lg)] bg-[var(--tt-panel)] border border-[var(--tt-border)] text-[var(--tt-fg-dim)]">
              <Info size={20} />
            </div>
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--tt-fg)] mb-1">No trace available</h2>
              <p className="text-[12px] text-[var(--tt-fg-muted)] leading-relaxed">
                {agent === "antigravity"
                  ? "No per-step trace was found for this session. Antigravity CLI (agy) sessions render their full trajectory here; IDE/app or older log-only sessions keep just the metadata, which still appears in Insights and Analytics."
                  : "This session was registered but no per-step events were found in the local log. The session metadata still appears in Insights and Analytics."}
              </p>
            </div>
          </div>
        </div>
      ) : (
        <main className={`flex-1 w-full ${showTrace ? "" : "max-w-[1800px]"} mx-auto grid min-h-0 ${showTrace ? (sidebarOpen ? "grid-cols-[minmax(0,1fr)] grid-rows-[minmax(680px,1fr)_480px] overflow-y-auto min-[1440px]:grid-cols-[minmax(0,1fr)_320px] min-[1440px]:grid-rows-[minmax(0,1fr)]" : "grid-cols-[minmax(0,1fr)]") : (sidebarOpen ? "grid-cols-[240px_1fr_380px]" : "grid-cols-[240px_1fr_40px]")}`}>
          {/* LEFT: Step Index (step view only) */}
          {!showTrace && (
          <aside className="border-r border-[var(--tt-border)] bg-[var(--tt-sunken)]/60 overflow-y-auto h-full scroll-pt-10">
             <div className="sticky top-0 z-30 px-3 py-2 border-b border-[var(--tt-border)] flex items-center justify-between bg-[var(--tt-sunken)] backdrop-blur supports-[backdrop-filter]:bg-[var(--tt-sunken)]/85">
                <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-dim)]">
                   <ListMusic size={12} /> Step Index
                </div>
                <div className="relative">
                   <button
                     ref={filterBtnRef}
                     onClick={() => updateFilterOpen(!filterOpen)}
                     className={`p-1 rounded cursor-pointer transition-colors ${selectedFilters.size > 0 ? "bg-[var(--tt-brand-bg)] text-[var(--tt-brand)]" : "text-[var(--tt-fg-muted)] hover:bg-[var(--tt-panel-hover)]"}`}
                     title="Filter steps"
                   >
                     <Filter size={14} />
                   </button>
                   {filterOpen && filterAnchor && typeof document !== "undefined" && createPortal(
                     <div
                       className="fixed w-52 bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded shadow-xl z-[60] p-2 flex flex-col gap-2"
                       style={{ top: filterAnchor.top, right: filterAnchor.right }}
                     >
                       <div className="flex items-center justify-between pb-1 border-b border-[var(--tt-border)]">
                         <button 
                           className="text-[11px] font-medium text-[var(--tt-fg-muted)] hover:text-[var(--tt-brand)] cursor-pointer"
                           onClick={() => setSelectedFilters(new Set())}
                         >
                           Reset
                         </button>
                         <button 
                           className="text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] p-0.5 rounded cursor-pointer"
                           onClick={() => updateFilterOpen(false)}
                           title="Close"
                         >
                           <X size={14} />
                         </button>
                       </div>
                       <div className="overflow-y-auto space-y-1" style={{ maxHeight: filterAnchor.listMaxH }}>
                         {stepCategoryCounts.map(([label, { count, kind }]) => {
                           const icon = STEP_ICONS[kind] || STEP_ICONS.other;
                           
                           return (
                             <label key={label} className="flex items-center gap-2 px-1 py-1 hover:bg-[var(--tt-panel-hover)] rounded cursor-pointer">
                               <input 
                                 type="checkbox" 
                                 className="accent-[var(--tt-brand)] cursor-pointer"
                                 checked={selectedFilters.has(label)}
                                 onChange={(e) => {
                                   const next = new Set(selectedFilters);
                                   if (e.target.checked) next.add(label);
                                   else next.delete(label);
                                   setSelectedFilters(next);
                                 }}
                               />
                               <div>{icon}</div>
                               <span className="text-[12px] text-[var(--tt-fg)] flex-1 truncate" title={label}>{label}</span>
                               <span className="text-[10px] text-[var(--tt-fg-dim)]">({count})</span>
                             </label>
                           );
                         })}
                       </div>
                     </div>,
                     document.body
                   )}
                </div>
             </div>
             <div className="py-1">
                {steps.map((s) => {
                   const filterKey = s.kind === "user" ? "User Prompt" : (s.label || s.kind);
                   if (selectedFilters.size > 0 && !selectedFilters.has(filterKey)) return null;
                   return (
                     <div key={s.idx} ref={(el) => { stepIndexRefs.current[s.idx] = el; }} className="scroll-mt-2">
                        <StepRow step={s} active={activeStep === s.idx} beyond={s.idx >= playbackIndex} onClick={() => jumpTo(s.idx)} />
                     </div>
                   );
                })}
             </div>
          </aside>
          )}

          {/* CENTER: Conversation */}
          <section className="overflow-y-auto h-full p-4">
             <div data-session-overview>
               <div className="mb-3 flex items-center justify-between gap-3"><h2 className="text-base font-medium text-[var(--tt-fg)]">Session overview</h2>{showTrace && <a href="#session-workspace" className="text-sm text-[var(--tt-brand)] hover:underline">Read session ↓</a>}</div>
             {/* Trace summary — narrative + deterministic brief, near the top of the trace */}
             {agent && (
                <div className="mb-4">
                  <SummaryPanel key={id} sessionId={id} agent={agent} />
                </div>
              )}
             {/* Delegated work — subagent spawns and what they actually cost */}
             {(delegation || context.usage) && agent && (
               <DelegationCard
                 delegation={delegation ?? {}}
                 usage={context.usage}
                 agent={agent}
                 sessionId={id}
                 onOpenSubagent={setSubagentView}
                 onShowDetails={() => { setSidebarOpen(true); setSidebarTab("context"); }}
               />
             )}
             </div>
             {/* Reading follows the summary and delegated work. */}
             {showTrace && (
               <div id="session-workspace" className="h-full min-h-[600px] scroll-mt-4"><TraceView
                 key={`${agent}:${id}`}
                 roots={traceRoots}
                 sourceEvents={rawEvents}
                 timing={adapter?.timing ?? "real"}
                 notice={adapter?.notice}
                 onLoadChild={loadChildSpans}
                 onJumpToEvent={openStep}
                 className="mb-8 h-full min-h-[600px]"
               /></div>
             )}
             {/* Messages exchanged with other local sessions. Self-hides when this
                 session has no peer traffic, which is the usual case. Gated on
                 claude because only Claude transcripts record peer envelopes, so
                 for any other agent the request could only ever return nothing. */}
             {agent === "claude" && (
               <div className="mb-8">
                 <SessionLinksPanel sessionId={id} />
               </div>
             )}
             {/* Hermes session chain (compression / branched continuations) */}
             {agent === "hermes" && sessionInfo && allHermesSessions && (
               <HermesChainBanner current={sessionInfo} all={allHermesSessions} from={fromParam} />
             )}
             {/* Hermes performance overlay */}
             {agent === "hermes" && hermesOverlay && <HermesOverlayCard overlay={hermesOverlay} />}
             {/* Grok Build forensics — token growth, permissions, tool lifecycle, plan mode */}
             {agent === "grok" && grokForensics && <GrokForensicsCard forensics={grokForensics} cost={sessionInfo?.tokens?.cost ?? sessionInfo?.cost} />}
             {/* Recurring loop (/loop, cron, self-perpetuating agent) — full detail */}
             {sessionInfo?.loop?.is_loop && <LoopCard loop={sessionInfo.loop} />}
             {/* Goal mode (/goal) — one card per goal; a session can set several */}
             {Array.isArray(sessionInfo?.goals) && sessionInfo.goals.map((g: TraceValue, i: number) => (
               <GoalCard key={g.goal_id || i} goal={g} sessionTokens={sessionInfo?.tokens?.total} />
             ))}
             {!showTrace && (
             <>
             {/* Split View Header & Boundary Gap Mode Controller */}
             {splitView && (
               <div className="relative grid grid-cols-2 gap-8 items-center mb-6 pb-2 border-b border-[var(--tt-border)]">
                  <div className="text-[10px] font-black text-[var(--tt-fg-dim)] uppercase tracking-[0.2em] ml-2 flex items-center gap-2"><User size={14} /> User & Agent Dialogue</div>
                  {/* Centered Timeline / Compact Mode Switch */}
                  <button
                     type="button"
                     onClick={() => setSplitCompact(!splitCompact)}
                     title={splitCompact ? "Timeline flow" : "Compact flow"}
                     className={`absolute left-1/2 top-0 bottom-2 my-auto -translate-x-1/2 flex items-center justify-center p-1 rounded cursor-pointer transition-colors z-10 ${
                        !splitCompact
                           ? "bg-[var(--tt-brand-bg)] text-[var(--tt-brand)]"
                           : "text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:bg-[var(--tt-panel-hover)]"
                     }`}
                  >
                     {splitCompact ? <ListChevronsDownUp size={14} /> : <ListChevronsUpDown size={14} />}
                  </button>
                  <div className="text-[10px] font-black text-[var(--tt-success-fg)] uppercase tracking-[0.2em] pl-4 flex items-center gap-2"><Brain size={14} /> Internal Reasoning & Tools</div>
               </div>
             )}
             {splitView ? (
                 <div className="relative">
                    {/* Always visible continuous center vertical divider */}
                    <div className="absolute top-0 bottom-0 left-1/2 -translate-x-1/2 w-px bg-[var(--tt-border)] pointer-events-none" />

                    {splitCompact ? (
                       /* COMPACT MODE: All cards packed tightly in 2 independent columns (Default) */
                       <div className="grid grid-cols-2 gap-8 relative z-0">
                          <div className="space-y-8">
                             {visibleEvents.map((event, idx) => {
                                if (!isFilterVisible(event)) return null;
                                return getEventProfile(event).hasDialogue ? renderCard(event, idx, "dialogue") : null;
                             })}
                          </div>
                          <div className="space-y-8">
                             {visibleEvents.map((event, idx) => {
                                if (!isFilterVisible(event)) return null;
                                return getEventProfile(event).hasBrain ? renderCard(event, idx, "brain") : null;
                             })}
                          </div>
                       </div>
                    ) : (
                       /* TIMELINE MODE: Synchronized vertical flow (staggered across 2 columns) */
                       <div className="space-y-8 relative z-0">
                          {visibleEvents.map((event, idx) => {
                             if (!isFilterVisible(event)) return null;
                             const { hasDialogue, hasBrain } = getEventProfile(event);
                             // Split mixed turns (Reasoning/Tools + Response) into sequential staggered rows
                             if (hasBrain && hasDialogue) {
                                return (
                                   <React.Fragment key={idx}>
                                      {/* 1. Reasoning & Tools first on the right */}
                                      <div ref={(el) => { stepRefs.current[idx] = el; }} className="grid grid-cols-2 gap-8">
                                         <div />
                                         {renderCard(event, idx, "brain", false)}
                                      </div>
                                      {/* 2. Final response follows on the left */}
                                      <div className="grid grid-cols-2 gap-8">
                                         {renderCard(event, idx, "dialogue", false)}
                                         <div />
                                      </div>
                                   </React.Fragment>
                                );
                             }
                             return (
                                <div key={idx} ref={(el) => { stepRefs.current[idx] = el; }} className="grid grid-cols-2 gap-8">
                                   {hasDialogue ? renderCard(event, idx, "dialogue", false) : <div />}
                                   {hasBrain ? renderCard(event, idx, "brain", false) : <div />}
                                </div>
                             );
                          })}
                       </div>
                    )}
                 </div>
              ) : (
                 /* UNIFIED MODE: Single full-width column */
                 <div className="space-y-8">
                    {visibleEvents.map((event, idx) => {
                       if (!isFilterVisible(event)) return null;
                       return renderCard(event, idx, "all");
                    })}
                 </div>
              )}
             </>
             )}
           </section>

          {/* RIGHT: Sidebar. In trace view the closed rail is dropped (the header
              has an Inspector button instead) so the trace gets the width. */}
          {!(showTrace && !sidebarOpen) && (
          <aside id="session-inspector" aria-label="Session inspector" className={`min-w-0 border-l border-[var(--tt-border)] bg-[var(--tt-panel)] overflow-y-auto scrollbar-thin ${showTrace ? "h-[480px] min-[1440px]:h-full" : "h-full"}`}>
             {!sidebarOpen ? (
                <button
                   onClick={() => setSidebarOpen(true)}
                   title="Open inspector"
                   className="w-full h-full flex flex-col items-center justify-start gap-3 pt-4 text-[var(--tt-fg-dim)] hover:text-[var(--tt-brand)] hover:bg-[var(--tt-panel)]/70 transition-colors"
                >
                   <ChevronLeft size={16} />
                   <span className="text-[9px] font-semibold uppercase tracking-[0.18em] [writing-mode:vertical-rl] rotate-180">Inspector</span>
                </button>
             ) : (
             <>
             <div className="sticky top-0 z-10 flex items-stretch gap-1 overflow-x-auto bg-[var(--tt-panel)] px-1.5 border-b border-[var(--tt-border)] text-xs font-medium [&>button]:shrink-0">
                <TabBtn active={sidebarTab === "context"} onClick={() => setSidebarTab("context")} icon={<Settings2 size={12} />}>Context</TabBtn>
                {subagentCount > 0 && <TabBtn active={sidebarTab === "agents"} onClick={() => setSidebarTab("agents")} icon={<GitBranch size={12} />}>Agents</TabBtn>}
                <TabBtn active={sidebarTab === "tools"} onClick={() => setSidebarTab("tools")} icon={<Wrench size={12} />}>Tools</TabBtn>
                {((sessionInfo?.artifacts?.length ?? 0) + (sessionInfo?.published_artifacts?.filter((p) => p.url).length ?? 0)) > 0 && <TabBtn active={sidebarTab === "artifacts"} onClick={() => setSidebarTab("artifacts")} icon={<LayoutPanelLeft size={12} />}>Artifacts</TabBtn>}
                <TabBtn active={sidebarTab === "raw"} onClick={() => setSidebarTab("raw")} icon={<FileCode size={12} />}>Raw</TabBtn>
                <button
                   onClick={() => setSidebarOpen(false)}
                   title="Close inspector"
                   aria-label="Close inspector"
                   className="px-3 border-l border-[var(--tt-border)] text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)] hover:bg-[var(--tt-panel)] transition-colors"
                >
                   <ChevronRight size={14} />
                </button>
             </div>
             <div className="p-5 text-sm leading-6">
                {sidebarTab === "context" && <ContextPanel ctx={context} />}
                {sidebarTab === "agents" && (
                  <SubagentsSidebar
                    delegation={delegation}
                    onOpen={setSubagentView}
                    isRunning={(id) => !!id && toolUseIds.has(id) && !toolResultByUseId.has(id)}
                  />
                )}
                {sidebarTab === "tools" && <ToolsPanel summary={toolSummary} onJump={(name) => {
                   const idx = events.findIndex((e) => {
                      if (isToolCallType(e.payload?.type) && e.payload.name === name) return true;
                      const mc = Array.isArray(e.message?.content) ? e.message.content : [];
                      const tu = mc.find?.((c: TraceValue) => c.type === "tool_use" && c.name === name);
                      return !!tu || !!e.toolCalls?.some?.((t: TraceValue) => t.name === name);
                   });
                   if (idx >= 0) jumpTo(idx);
                }} />}
                {sidebarTab === "artifacts" && <ArtifactsPanel artifacts={sessionInfo?.artifacts || []} published={sessionInfo?.published_artifacts || []} />}
                {sidebarTab === "raw" && (
                   <pre className="text-xs leading-6 font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap break-all max-h-[calc(100vh-260px)] overflow-y-auto">
                      {JSON.stringify(activeStep !== null ? events[activeStep] : events[0], null, 2)}
                   </pre>
                )}
             </div>
             </>
             )}
          </aside>
          )}
        </main>
      )}

      {/* RESTORED: Waterfall Footer */}
      {!loading && !showTrace && waterfallData.length > 0 && (
         <footer className="bg-[var(--tt-panel)] border-t border-[var(--tt-border)] shrink-0 z-40 backdrop-blur-xl bg-opacity-80">
            <div className={`max-w-[1600px] mx-auto ${timelineOpen ? "p-6" : "px-6 py-2"}`}>
               <div className={`flex items-center justify-between ${timelineOpen ? "mb-6" : ""}`}>
                  <button
                     onClick={() => setTimelineOpen((v) => !v)}
                     className="flex items-center gap-2 group"
                     title={timelineOpen ? "Collapse timeline" : "Expand timeline"}
                  >
                     <div className="p-1.5 bg-blue-500/10 rounded-lg border border-blue-500/20 group-hover:bg-blue-500/20 transition-colors">
                        <ListMusic size={16} className="text-[var(--tt-brand)]" />
                     </div>
                     <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg)]">Execution Timeline</span>
                     <span className="text-[var(--tt-fg-dim)] group-hover:text-[var(--tt-fg)] transition-colors">
                        {timelineOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                     </span>
                  </button>
                  <div className="flex items-center gap-3">
                     <span className="text-[9px] font-mono text-[var(--tt-fg-dim)]">{waterfallData.length} Tools Invoked</span>
                     <button
                        onClick={() => setTimelineOpen((v) => !v)}
                        className="text-[9px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] px-2 py-1 rounded-md border border-[var(--tt-border)] hover:border-[var(--tt-border-strong)] bg-[var(--tt-sunken)]/80 transition-colors"
                     >
                        {timelineOpen ? "Close" : "Open"}
                     </button>
                  </div>
               </div>
               {timelineOpen && (
               <div className="flex flex-col gap-2.5 max-h-48 overflow-y-auto pr-6 scrollbar-thin">
                  {waterfallData.map((tool, i) => {
                     const totalRange = waterfallData[waterfallData.length-1].end - waterfallData[0].start;
                     const left = ((tool.start - waterfallData[0].start) / Math.max(1, totalRange)) * 95;
                     const width = ((tool.end - tool.start) / Math.max(1, totalRange)) * 95;
                     const isActive = activeStep === tool.idx;
                     
                     return (
                        <div 
                           key={i} 
                           ref={(el) => { waterfallRefs.current[tool.idx] = el; }} 
                           className={`flex items-center gap-4 group transition-colors rounded px-1.5 py-0.5 ${isActive ? "bg-blue-500/10" : ""}`}
                        >
                           <div className="w-28 flex flex-col">
                              <span className={`text-[9px] font-bold truncate transition-colors ${isActive ? "text-[var(--tt-brand)]" : "text-[var(--tt-fg-muted)] group-hover:text-[var(--tt-fg)]"}`}>{tool.name}</span>
                              <span className="text-[7px] font-mono text-[var(--tt-fg-faint)] uppercase">{(tool.end - tool.start).toFixed(0)}ms</span>
                           </div>
                           <div className="flex-1 bg-[var(--tt-sunken)] h-3 rounded-full relative border border-[var(--tt-border)]">
                              <div 
                                 className={`absolute h-full rounded-full transition-all ${isActive ? "bg-gradient-to-r from-blue-500 to-blue-400 ring-2 ring-blue-400/50" : "bg-gradient-to-r from-blue-600/30 to-blue-500/60 border-r border-blue-400 group-hover:from-blue-500 group-hover:to-blue-400"}`}
                                 style={{ left: `${left}%`, width: `${Math.max(1, width)}%` }}
                              ></div>
                           </div>
                        </div>
                     );
                  })}
               </div>
               )}
            </div>
         </footer>
      )}

      {/* Subagent drill-in: slide-over trace viewer. Closing returns to the
          main session exactly where the user left it. */}
      {subagentView && agent && (
        <SubagentTraceModal
          key={subagentView.agent_id || subagentView.child_session_id || subagentView.id}
          entry={subagentView}
          agent={agent}
          sessionId={id}
          onClose={() => setSubagentView(null)}
        />
      )}
    </div>
  );
}

/* This session's spawned children, as a scannable roster.
   Each child gets a generated sigil (see AgentSigil) because subagents have no
   branding of their own and a dozen identical generic glyphs is a list nobody
   reads. Newest first; still-running children are grouped above the finished
   ones, and that group is omitted entirely when nothing is running, since a
   permanent "Running - 0" row on a historical trace is chrome, not
   information. */
function SubagentsSidebar({ delegation, onOpen, isRunning }: {
  delegation: TraceValue | null;
  onOpen: (entry: TraceValue) => void;
  isRunning: (toolUseId?: string) => boolean;
}) {
  const entries: TraceValue[] = delegation?.subagents?.length
    ? delegation.subagents
    // opencode/hermes link parent to child by session id and record nothing
    // else about the spawn, so the row is an id and a way in.
    : (delegation?.child_session_ids || []).map((cid: string) => ({ child_session_id: cid }));

  if (entries.length === 0) {
    return (
      <div className="px-1 py-8 text-center text-sm text-[var(--tt-fg-dim)]">
        This session spawned no subagents.
      </div>
    );
  }

  // Newest first, but only among entries that HAVE a time. cursor/opencode
  // children carry none, and letting undefined sort to the top would put the
  // least-informative rows first; they keep their original file order below.
  const withTime = entries.filter((e) => e.ended_at || e.started_at);
  const withoutTime = entries.filter((e) => !(e.ended_at || e.started_at));
  const stamp = (e: TraceValue) => new Date(e.ended_at || e.started_at).getTime() || 0;
  const ordered = [...withTime.sort((a, b) => stamp(b) - stamp(a)), ...withoutTime];

  const live = (e: TraceValue) => isRunning(e.tool_use_id) || e.status === "running" || e.status === "in_progress";
  const running = ordered.filter(live);
  const done = ordered.filter((e) => !live(e));

  const totalTokens = entries.reduce((n, e) => n + (e.tokens?.total ?? 0), 0);
  const totalCost = entries.reduce((n, e) => n + (e.cost ?? 0), 0);
  const totalCredits = entries.reduce((n, e) => n + (e.credits ?? 0), 0);
  // A recurring spawn can fail dozens of times without any single row standing
  // out in a list this long, so the count goes in the footer too.
  const failed = entries.filter((e) => e.status === "failed" || e.status === "error").length;

  const group = (label: string, rows: TraceValue[]) => (
    <div>
      <div className="flex items-center gap-2 px-1 pb-2 text-xs font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-dim)]">
        <span>{label}</span>
        <span className="tabular text-[var(--tt-fg-faint)]">{rows.length}</span>
      </div>
      <div className="space-y-0.5">
        {rows.map((sa: TraceValue, i: number) => (
          <SubagentRow
            key={sa.agent_id ?? sa.child_session_id ?? i}
            sa={sa}
            running={live(sa)}
            onOpen={() => onOpen(sa)}
          />
        ))}
      </div>
    </div>
  );

  return (
    <div className="space-y-5">
      {running.length > 0 && group("Running", running)}
      {done.length > 0 && group(running.length > 0 ? "Done" : "Subagents", done)}

      {/* Delegated spend is a separate bucket from the parent's own tokens
          (count-once), so it is worth stating rather than leaving the reader
          to add up the rows. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-[var(--tt-border)] pt-3 px-1 text-xs tabular text-[var(--tt-fg-dim)]">
        <span>{entries.length} spawned</span>
        {failed > 0 && <span className="text-[var(--tt-warn-fg)]">· {failed} failed</span>}
        {delegation?.workflow_count > 0 && <span>· {delegation.workflow_count} in workflows</span>}
        {totalTokens > 0 && <span>· {formatTokens(totalTokens)} tok delegated</span>}
        {totalCost > 0 && <span>· {formatCost(totalCost)}</span>}
        {totalCredits > 0 && <span>· {totalCredits.toFixed(2)} credits</span>}
        {delegation?.tokens_recorded === false && totalCredits === 0 && (
          <span title="This agent's logs record that a subagent ran, but not what it spent.">
            · spend not recorded
          </span>
        )}
      </div>
    </div>
  );
}

function SubagentRow({ sa, running, onOpen }: { sa: TraceValue; running: boolean; onOpen: () => void }) {
  const kind = sa.agent_type && sa.agent_type !== "unknown" ? sa.agent_type : null;
  const title = sa.description || sa.phase || sa.nickname || kind || sa.child_session_id || sa.agent_id;
  const when = sa.ended_at || sa.started_at;
  // Qoder bills subagents in credits and reports an all-zero token block, so a
  // `tokens != null` check would print a confident "0 tok". Read credits there.
  const hasTokens = (sa.tokens?.total ?? 0) > 0;

  const meta: string[] = [];
  if (sa.kind === "workflow") meta.push("workflow");
  else if (kind && title !== kind) meta.push(kind);
  if (sa.model) meta.push(String(sa.model).replace(/-\d{8}$/, ""));
  if (hasTokens) meta.push(`${formatTokens(sa.tokens.total)} tok`);
  if (sa.credits > 0) meta.push(`${sa.credits.toFixed(2)} cr`);
  if (sa.cost) meta.push(formatCost(sa.cost));
  if (typeof sa.duration_ms === "number") meta.push(formatDuration(sa.duration_ms));

  return (
    <button
      onClick={onOpen}
      className="w-full text-left flex items-start gap-2.5 rounded-[var(--tt-radius)] px-2 py-2 border border-transparent hover:border-[var(--tt-border)] hover:bg-[var(--tt-sunken)] transition-colors group"
    >
      <AgentSigil
        seed={sa.description || sa.phase || sa.agent_id || sa.child_session_id || kind || ""}
        running={running}
        className="mt-0.5"
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-2">
          <span className="flex items-baseline gap-1.5 min-w-0">
            <span className="text-[12px] text-[var(--tt-fg)] truncate" title={title}>{title}</span>
            {sa.status && !["completed", "success", "done", "running", "in_progress"].includes(sa.status) && (
              <span className="text-xs uppercase tracking-[0.12em] shrink-0 text-[var(--tt-warn-fg)]">
                {sa.status}
              </span>
            )}
          </span>
          <span className="text-xs tabular shrink-0 text-[var(--tt-fg-faint)] group-hover:text-[var(--tt-fg-dim)]">
            {running ? "running" : when ? relativeStamp(when) : ""}
          </span>
        </span>
        {meta.length > 0 && (
          <span className="block text-xs tabular text-[var(--tt-fg-dim)] truncate mt-0.5">
            {meta.join(" · ")}
          </span>
        )}
        {/* A delegated child inherits its sandbox/approval posture and can end
            up more permissive than the session that spawned it (DSH runs
            children on approval "never" under an "ask" parent). The child has
            no page of its own, so surface it here. */}
        {sa.sandbox?.approval && (
          <span
            className="block text-xs tabular text-[var(--tt-fg-dim)] mt-0.5"
            title="File-sandbox mode and approval policy this subagent ran under"
          >
            sandbox {sa.sandbox.mode || "?"} · approval{" "}
            <span className={sa.sandbox.approval === "never" ? "text-[var(--tt-warn-fg)]" : ""}>
              {sa.sandbox.approval}
            </span>
            {sa.sandbox.approval_source === "delegation" && " (inherited)"}
          </span>
        )}
      </span>
    </button>
  );
}

/** "4m ago", "3d ago", but "Aug 1" once timeAgo stops being relative. */
function relativeStamp(iso: string): string {
  const t = timeAgo(iso);
  return t === "just now" || /^\d+[mhd]$/.test(t) ? `${t} ago` : t;
}

/** "8m 54s" / "42s" — subagent runs are minutes, not hours. */
function formatDuration(ms: number): string {
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ${secs % 60}s`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

/* Slide-over trace viewer for one subagent — the LangSmith-style drill-in:
   inspect the child's full trace without losing your place in the parent.
   claude/cursor subagent transcripts come from the dedicated trace endpoint
   (they aren't sessions); everyone else's children are real sessions. */
function SubagentTraceModal({ entry, agent, sessionId, onClose }: { entry: TraceValue; agent: string; sessionId: string; onClose: () => void }) {
  const [traceEvents, setTraceEvents] = useState<Event[] | null>(null);

  const isTranscript = entry.agent_id && (agent === "claude" || agent === "cursor" || agent === "muse");
  const childId: string | null = entry.child_session_id || null;
  const traceUrl = isTranscript
    ? `/sessions/${sessionId}/subagents/${entry.agent_id}/trace?agent=${agent}`
    : childId
    ? `/sessions/${childId}?agent=${agent}`
    : null;

  useEffect(() => {
    if (!traceUrl) return;
    apiFetch(traceUrl)
      .then((r) => r.json())
      .then((d) => setTraceEvents(normalizeTraceEvents(agent, d)))
      .catch(() => setTraceEvents([]));
  }, [agent, traceUrl]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  const backTo = encodeURIComponent(`/sessions/${sessionId}?agent=${agent}`);

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-[2px]" onClick={onClose} />
      <div className="relative h-full w-full max-w-3xl bg-[var(--tt-canvas)] border-l border-[var(--tt-border)] shadow-2xl flex flex-col">
        <div className="px-5 py-4 border-b border-[var(--tt-border)] flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <GitBranch size={13} className="text-[var(--tt-brand)] shrink-0" />
              <span className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-brand)]">Subagent trace</span>
              <Badge>{entry.agent_type || entry.agent_role || "subagent"}</Badge>
            </div>
            <div className="text-[13px] font-semibold text-[var(--tt-fg)] truncate mt-1">
              {entry.description || entry.nickname || childId || entry.agent_id}
            </div>
            <div className="text-[10px] tabular text-[var(--tt-fg-dim)] mt-0.5">
              {entry.model && <span>{String(entry.model).replace(/-\d{8}$/, "")} · </span>}
              {entry.tokens != null && <span>in/out {formatTokens(entry.tokens.input)}/{formatTokens(entry.tokens.output)} · {formatTokens(entry.tokens.cached)} cached · </span>}
              {entry.cost != null && <span>{formatCost(entry.cost)} · </span>}
              {typeof entry.duration_ms === "number" && <span>{(entry.duration_ms / 1000).toFixed(1)}s · </span>}
              {entry.status && <span>{entry.status}</span>}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {childId && (
              <Link
                href={`/sessions/${childId}?agent=${agent}&from=${backTo}`}
                className="text-[11px] text-[var(--tt-brand)] hover:underline whitespace-nowrap"
                onClick={onClose}
              >
                Open full session →
              </Link>
            )}
            <button
              onClick={onClose}
              aria-label="Close subagent trace"
              className="h-8 w-8 grid place-items-center rounded-md text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1 transition-colors"
            >
              ✕
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {traceUrl && traceEvents === null ? (
            <div className="space-y-3">
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : (traceEvents ?? []).length === 0 ? (
            <div className="text-[12px] text-[var(--tt-fg-dim)] italic py-8 text-center">
              No per-step trace recorded for this subagent.
            </div>
          ) : (
            (traceEvents ?? []).map((event, idx) => <EventCard key={idx} event={event} agent={agent} />)
          )}
        </div>
      </div>
    </div>
  );
}

function StatPill({ icon, label, value, tone }: { icon: React.ReactNode; label: string; value: number | string; tone?: "blue" | "amber" | "red" | "emerald" | "cyan" }) {
  const toneCls =
    tone === "blue"    ? "text-[var(--tt-brand)]" :
    tone === "amber"   ? "text-[var(--tt-warn-fg)]" :
    tone === "red"     ? "text-[var(--tt-danger-fg)]" :
    tone === "emerald" ? "text-[var(--tt-success-fg)]" :
    tone === "cyan"    ? "text-[var(--tt-cyan-fg)]" :
    "text-[var(--tt-fg)]";
  return (
    <div className="inline-flex items-center gap-1.5 bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-md px-2 h-7">
      <span className="text-[var(--tt-fg-faint)]">{icon}</span>
      <span className="text-[10px] font-medium text-[var(--tt-fg-dim)] uppercase tracking-[0.14em]">{label}</span>
      <span className={`text-[12px] font-semibold tabular ${toneCls}`}>{value}</span>
    </div>
  );
}

/** How this Hermes session ended. An outcome the backend couldn't map renders
 *  as `unknown: <raw>` so a value nobody has classified yet stays visible
 *  instead of being folded into a bucket it doesn't belong to. */
function HermesOutcomeBadge({ outcome, raw }: { outcome?: string | null; raw?: string | null }) {
  const label = outcomeLabel(outcome, raw);
  if (!label) return null;
  const unknown = label.startsWith("unknown");
  return (
    <Badge
      variant={unknown ? "outline" : "neutral"}
      size="sm"
      className="normal-case font-mono"
      title={raw ? `Hermes end_reason: ${raw}` : "Hermes recorded no end_reason for this session"}
    >
      {label}
    </Badge>
  );
}

/** Session cost plus where the number came from. Three shapes, because $0.00
 *  under an "API equiv." label makes two different false claims:
 *   - `unpriced`: nothing to price, so show "not captured" instead of a figure.
 *   - `zero-marginal`: priced, and the answer really is $0 because the model is
 *     local or subscription-covered. The API equivalent of those tokens is NOT
 *     zero, so the label switches to "Marginal cost" rather than printing a
 *     zero under a claim about API rates.
 *   - anything else: the API-equivalent figure plus its provenance. */
function HermesCostPill({ cost, status }: { cost?: number; status?: CostStatus }) {
  const zeroMarginal = status === "zero-marginal";
  const unpriced = !zeroMarginal && (status === "unpriced" || cost == null);
  return (
    <div className="inline-flex items-center gap-1.5 bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-md px-2 h-7">
      <span className="text-[var(--tt-fg-faint)]"><DollarSign size={11} /></span>
      <span
        className="text-[10px] font-medium text-[var(--tt-fg-dim)] uppercase tracking-[0.14em]"
        title={zeroMarginal ? COST_STATUS_HINTS["zero-marginal"] : undefined}
      >
        {zeroMarginal ? "Marginal cost" : "API equiv."}
      </span>
      <span className={`text-[12px] font-semibold tabular ${unpriced ? "text-[var(--tt-fg-dim)]" : "text-[var(--tt-fg)]"}`}>
        {zeroMarginal ? formatCost(0) : unpriced ? "not captured" : formatCost(cost)}
      </span>
      {/* No provenance tail for zero-marginal: the "Marginal cost" label above
          already carries the claim, and repeating "no marginal cost" beside a
          $0.00 is noise. */}
      {status && !unpriced && !zeroMarginal && (
        <span
          className="text-[9px] text-[var(--tt-fg-dim)] border-l border-[var(--tt-border)] pl-1.5"
          title={COST_STATUS_HINTS[status]}
        >
          {COST_STATUS_LABELS[status]}
        </span>
      )}
    </div>
  );
}

function TokenStat({ label, value, accent }: { label: string; value: string; accent?: string }) {
  return (
    <div className="flex flex-col items-center leading-tight">
      <span className={`text-[10px] uppercase tracking-[0.14em] ${accent ?? "text-[var(--tt-fg-dim)]"}`}>{label}</span>
      <span className={`text-[12px] font-semibold tabular ${accent ?? "text-[var(--tt-fg)]"}`}>{value}</span>
    </div>
  );
}

function TabBtn({ active, onClick, icon, children }: { active: boolean; onClick: () => void; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      title={typeof children === "string" ? children : undefined}
      aria-label={typeof children === "string" ? children : undefined}
      className={`min-w-0 flex items-center justify-center gap-1.5 py-2.5 border-b-2 transition-colors ${active ? "flex-1 border-blue-500 text-[var(--tt-brand)] bg-blue-500/5" : "px-2.5 border-transparent text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)]"}`}
    >
      <span className="shrink-0 flex items-center">{icon}</span>
      {active && <span className="truncate">{children}</span>}
    </button>
  );
}

function StepRow({ step, active, beyond, onClick }: { step: Step; active: boolean; beyond: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`w-full text-left flex items-center gap-2 px-3 py-1.5 text-[10px] font-mono border-l-2 transition-colors ${active ? "bg-blue-500/10 border-blue-500" : "border-transparent hover:bg-[var(--tt-panel)]/70"} ${beyond ? "opacity-30" : ""}`}
    >
      <span className="text-[var(--tt-fg-faint)] w-7 tabular-nums">{step.idx.toString().padStart(3, "0")}</span>
      <span>{STEP_ICONS[step.kind] || STEP_ICONS.other}</span>
      <span className="text-[var(--tt-fg)] truncate flex-1">{step.label}</span>
      {step.tokens && (
        <span
          className="tabular-nums text-[9px] text-[var(--tt-fg-dim)] shrink-0"
          title={`Tokens this step — in: ${step.tokens.input.toLocaleString()}, out: ${step.tokens.output.toLocaleString()}, cache read: ${step.tokens.cacheRead.toLocaleString()}, cache write: ${step.tokens.cacheWrite.toLocaleString()}`}
        >
          {formatTokens(step.tokens.output)}
        </span>
      )}
    </button>
  );
}

function ContextRow({ k, v, mono = false }: { k: string; v?: TraceValue; mono?: boolean }) {
  if (!v) return null;
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)]">{k}</div>
      <div className={`text-sm leading-6 text-[var(--tt-fg)] break-words ${mono ? "font-mono text-xs" : ""}`}>{typeof v === "string" ? v : JSON.stringify(v)}</div>
    </div>
  );
}

// Project-scoped entries live in the repo's own .claude/ (or equivalent) and are
// the ones a reader is usually looking for, so they sort above the user-scoped
// ones inherited from ~/. Ties break alphabetically.
const byScopeThenName = (a: TraceValue, b: TraceValue) =>
  (a?.scope === "project" ? 0 : 1) - (b?.scope === "project" ? 0 : 1) ||
  String(a?.name ?? "").localeCompare(String(b?.name ?? ""));

// Skills tint project scope cyan, MCP badges tint it blue. The swatch has to
// match whichever section it sits under or the legend lies about the colour.
function ScopeLegend({ tone }: { tone: "cyan" | "blue" }) {
  const project = tone === "cyan" ? "bg-cyan-500/10 border-cyan-500/20" : "bg-blue-500/10 border-blue-500/20";
  return (
    <div className="flex items-center gap-3 mt-1.5 text-xs font-mono text-[var(--tt-fg-faint)]">
      <span className="flex items-center gap-1">
        <span className={`inline-block w-2 h-2 rounded-sm border ${project}`} /> project
      </span>
      <span className="flex items-center gap-1">
        <span className="inline-block w-2 h-2 rounded-sm border tt-tint-2 border-[var(--tt-border-strong)]" /> user
      </span>
    </div>
  );
}

function DetailRow({ k, v, accent }: { k: string; v: React.ReactNode; accent?: string }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-[var(--tt-fg-dim)]">{k}</span>
      <span className={accent || "text-[var(--tt-fg)]"}>{v}</span>
    </div>
  );
}

function UsageErrorPill({ n, label = "failed" }: { n: number; label?: string }) {
  if (!n) return null;
  return (
    <span className="text-xs font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap shrink-0 bg-[var(--tt-danger-bg)] text-[var(--tt-danger-fg)] border-[var(--tt-danger-bd)]">
      {n} {label}
    </span>
  );
}

function UsageName({ row }: { row: UsageRow }) {
  return (
    <span className="flex items-center gap-1.5 min-w-0">
      {row.plugin && (
        <span
          title={`From the ${row.plugin} plugin`}
          className="text-[8px] font-black uppercase px-1 py-0.5 rounded bg-violet-500/10 text-violet-400 border border-violet-500/20 shrink-0"
        >
          {row.plugin}
        </span>
      )}
      <span className="truncate text-[var(--tt-fg)]" title={row.name}>{row.name}</span>
    </span>
  );
}

function SessionUsageSection({ usage }: { usage: SessionUsage }) {
  const heading = (label: string, count: number) => (
    <div className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)]">
      {label} ({count})
    </div>
  );
  const rowCls = (errors: number) =>
    `flex items-center justify-between gap-2 text-xs font-mono rounded px-2 py-1 border ${
      errors ? "border-[var(--tt-danger-bd)] bg-[var(--tt-danger-bg)]/40" : "border-[var(--tt-border)] bg-[var(--tt-panel)]/70"
    }`;
  return (
    <div className="space-y-3 pt-2 border-t border-[var(--tt-border)]">
      <div className="flex items-center gap-2 text-xs font-medium tracking-normal text-[var(--tt-fg-muted)]">
        <Activity size={12} /> Used This Session
        {usage.totalErrors > 0 && (
          <span className="ml-auto flex items-center gap-1 normal-case tracking-normal text-[var(--tt-danger-fg)]">
            <AlertTriangle size={11} /> {usage.totalErrors} failed call{usage.totalErrors === 1 ? "" : "s"}
          </span>
        )}
      </div>

      {usage.skills.length > 0 && (
        <div className="space-y-1">
          {heading("Skills", usage.skills.length)}
          {usage.skills.map((r) => (
            <div key={r.name} className={rowCls(r.errors)}>
              <UsageName row={r} />
              <span className="flex items-center gap-1.5 shrink-0 tabular text-[var(--tt-fg-muted)]">
                <UsageErrorPill n={r.errors} />×{r.calls}
              </span>
            </div>
          ))}
        </div>
      )}

      {usage.mcp.length > 0 && (
        <div className="space-y-1">
          {heading("MCP Servers", usage.mcp.length)}
          {usage.mcp.map((r) => (
            <div key={r.name} className={`${rowCls(r.errors)} flex-col items-stretch`}>
              <div className="flex items-center justify-between gap-2">
                <UsageName row={r} />
                <span className="flex items-center gap-1.5 shrink-0 tabular text-[var(--tt-fg-muted)]">
                  <UsageErrorPill n={r.errors} />×{r.calls}
                </span>
              </div>
              <div className="flex flex-wrap gap-x-2 gap-y-0.5 pl-1 text-xs text-[var(--tt-fg-dim)]">
                {r.tools.map((t) => (
                  <span key={t.name} className={t.errors ? "text-[var(--tt-danger-fg)]" : undefined}>
                    {t.name} ×{t.calls}{t.errors ? ` (${t.errors === t.calls ? "all" : t.errors} failed)` : ""}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {usage.subagents.length > 0 && (
        <div className="space-y-1">
          {heading("Subagents", usage.subagents.length)}
          {usage.subagents.map((r) => (
            <div
              key={r.name}
              className={rowCls(r.failed)}
              title={r.errors ? `${r.errors} tool call${r.errors === 1 ? "" : "s"} failed inside these runs` : undefined}
            >
              <UsageName row={r} />
              <span className="flex items-center gap-1.5 shrink-0 tabular text-[var(--tt-fg-muted)]">
                <UsageErrorPill n={r.failed} />
                {!r.failed && r.errors > 0 && <UsageErrorPill n={r.errors} label="tool errors" />}
                ×{r.calls}
              </span>
            </div>
          ))}
        </div>
      )}

      {usage.otherToolErrors.length > 0 && (
        <div className="space-y-1">
          {heading("Other failed tool calls", usage.otherToolErrors.length)}
          <div className="flex flex-wrap gap-1.5">
            {usage.otherToolErrors.map((t) => (
              <span key={t.name} className="text-xs font-mono px-2 py-0.5 rounded border bg-[var(--tt-danger-bg)] text-[var(--tt-danger-fg)] border-[var(--tt-danger-bd)]">
                {t.name} ×{t.errors}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function ContextPanel({ ctx }: { ctx: TraceValue }) {
  const [copiedId, setCopiedId] = useState(false);
  const hasAny = ctx.model || ctx.cwd || ctx.systemPrompt || ctx.instructions || ctx.sandbox;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 text-xs font-medium tracking-normal text-[var(--tt-fg-muted)]">
        <Cpu size={15} /> Session context
      </div>
      {ctx.sessionId && (
        <div className="space-y-1">
          <div className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)]">Session ID</div>
          <div className={`flex items-center gap-1.5 bg-[var(--tt-sunken)] border rounded px-2 py-1.5 transition-colors ${
            copiedId
              ? "text-[var(--tt-success-fg)] border-[color:var(--tt-success)]/50"
              : "border-[var(--tt-border)]"
          }`}>
            <span className={`text-xs font-mono break-all flex-1 ${copiedId ? "text-[var(--tt-success-fg)]" : "text-[var(--tt-fg)]"}`} title={ctx.sessionId}>
              {copiedId ? "Copied" : ctx.sessionId}
            </span>
            <button
              onClick={() => {navigator.clipboard?.writeText(ctx.sessionId)
                  .then(() => { setCopiedId(true); setTimeout(() => setCopiedId(false), 1000); })
                  .catch(() => {});
              }}
              title="Copy session id"
              className={`p-1 rounded transition-colors ${
                copiedId
                  ? "text-[var(--tt-success-fg)]"
                  : "text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)]"
              }`}
            >
              {copiedId ? (<Check size={11} strokeWidth={3} className="text-[var(--tt-success-fg)]" />) : (<Copy size={11} className="opacity-60" />)}
            </button>
          </div>
          {ctx.agent && <div className="text-xs font-mono text-[var(--tt-fg-faint)] uppercase">agent: {ctx.agent}</div>}
        </div>
      )}
      <ContextRow k="Model" v={ctx.model} />
      <ContextRow k="Provider" v={ctx.provider} />
      {ctx.modelsUsed && ctx.modelsUsed.length > 0 && (
        <div className="space-y-1">
          <div className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)]">Models Used ({ctx.modelsUsed.length})</div>
          <div className="flex flex-wrap gap-1.5">
            {ctx.modelsUsed.map((m: string) => (
              <span key={m} className="flex items-center gap-1 text-xs font-mono text-[var(--tt-success-fg)] bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20">
                <Cpu size={10} /> {m}
              </span>
            ))}
          </div>
        </div>
      )}
      <ContextRow k="Sandbox" v={ctx.sandbox} />
      <ContextRow k="Approval Policy" v={ctx.approvalPolicy} />
      <ContextRow k={ctx.reasoningEffortLabel ?? "Reasoning Effort"} v={ctx.reasoningEffort} />
      <ContextRow k="Working directory" v={ctx.cwd} mono />

      {ctx.usage && <SessionUsageSection usage={ctx.usage} />}

      {ctx.projectConfig && (ctx.projectConfig.counts?.skills > 0 || ctx.projectConfig.counts?.mcps > 0) && (
        <div className="space-y-3 pt-2 border-t border-[var(--tt-border)]">
          <div className="flex items-center gap-2 text-xs font-medium tracking-normal text-[var(--tt-fg-muted)]">
            <Settings2 size={12} /> Installed in Project
          </div>
          <div className="text-xs text-[var(--tt-fg-faint)] -mt-2">
            Everything on disk for this project, not what this session used.
          </div>
          {ctx.projectConfig.counts.skills > 0 && (
            <details open>
              <summary className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">
                Skills ({ctx.projectConfig.counts.skills}) ▸
              </summary>
              <ScopeLegend tone="cyan" />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {[...(ctx.projectConfig.skills ?? [])].sort(byScopeThenName).map((s: TraceValue) => (
                  <span
                    key={`${s?.scope}-${s?.agent}-${s?.name}`}
                    title={`${s?.scope} · ${s?.agent}${s?.description ? "\n" + s?.description : ""}`}
                    className={`text-xs font-mono px-2 py-0.5 rounded border ${s?.scope === "project" ? "bg-cyan-500/10 text-[var(--tt-cyan-fg)] border-cyan-500/20" : "tt-tint-2 text-[var(--tt-fg-muted)] border-[var(--tt-border-strong)]"}`}
                  >
                    {s?.name}
                  </span>
                ))}
              </div>
            </details>
          )}
          {ctx.projectConfig.counts.mcps > 0 && (
            <details open>
              <summary className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">
                MCP Servers ({ctx.projectConfig.counts.mcps}) ▸
              </summary>
              <ScopeLegend tone="blue" />
              <div className="mt-2 space-y-1">
                {[...(ctx.projectConfig.mcps ?? [])].sort(byScopeThenName).map((m: TraceValue) => (
                  <div key={`${m?.scope}-${m?.agent}-${m?.name}`} className="flex items-center justify-between gap-2 text-xs font-mono bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] rounded px-2 py-1">
                    <span className="text-[var(--tt-fg)] truncate" title={m?.command || m?.url || ""}>{m?.name}</span>
                    <span className={`px-1.5 py-0.5 rounded text-[8px] font-black uppercase ${m?.scope === "project" ? "bg-blue-500/10 text-[var(--tt-brand)] border border-blue-500/20" : "tt-tint-2 text-[var(--tt-fg-muted)] border border-[var(--tt-border-strong)]"}`}>{m?.agent}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      )}

      {ctx.qoder && ((ctx.qoder.skills_available?.length ?? 0) > 0 || (ctx.qoder.mcp_servers?.length ?? 0) > 0) && (
        <div className="space-y-3 pt-2 border-t border-[var(--tt-border)]">
          <div className="flex items-center gap-2 text-xs font-medium tracking-normal text-[var(--tt-fg-muted)]">
            <Settings2 size={12} /> Runtime Capabilities
          </div>
          <div className="text-xs text-[var(--tt-fg-dim)] leading-relaxed">
            What Qoder offered this run, from its own session log — not a scan of
            what is installed now. Plugin-scoped entries carry their plugin prefix.
          </div>
          {(ctx.qoder.skills_available?.length ?? 0) > 0 && (
            <details open>
              <summary className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">
                Skills ({ctx.qoder.skills_available.length}) ▸
              </summary>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {ctx.qoder.skills_available.map((s: string) => {
                  const plugin = s.includes(":") ? s.split(":")[0] : null;
                  return (
                    <span
                      key={s}
                      title={plugin ? `provided by the ${plugin} plugin` : "user-level skill"}
                      className={`text-xs font-mono px-2 py-0.5 rounded border ${plugin
                        ? "bg-cyan-500/10 text-[var(--tt-cyan-fg)] border-cyan-500/20"
                        : "tt-tint-2 text-[var(--tt-fg-muted)] border-[var(--tt-border-strong)]"}`}
                    >
                      {s}
                    </span>
                  );
                })}
              </div>
            </details>
          )}
          {(ctx.qoder.mcp_servers?.length ?? 0) > 0 && (
            <details open>
              <summary className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">
                MCP Servers ({ctx.qoder.mcp_servers.length}) ▸
              </summary>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {ctx.qoder.mcp_servers.map((m: string) => (
                  <span key={m} className="text-xs font-mono px-2 py-0.5 rounded border tt-tint-2 text-[var(--tt-fg-muted)] border-[var(--tt-border-strong)]">
                    {m}
                  </span>
                ))}
              </div>
            </details>
          )}
        </div>
      )}

      {ctx.dsh && ((ctx.dsh.skills_catalog?.length ?? 0) > 0 || (ctx.dsh.tools_available?.length ?? 0) > 0) && (
        <div className="space-y-3 pt-2 border-t border-[var(--tt-border)]">
          <div className="flex items-center gap-2 text-xs font-medium tracking-normal text-[var(--tt-fg-muted)]">
            <Settings2 size={12} /> Runtime Capabilities
          </div>
          <div className="text-xs text-[var(--tt-fg-dim)] leading-relaxed">
            Resolved by DSH at run time and read back from this session&apos;s log — not a scan of what is installed now.
          </div>
          {(ctx.dsh.skills_catalog?.length ?? 0) > 0 && (
            <details open>
              <summary className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">
                Skills Loaded ({ctx.dsh.skills_catalog.length}) ▸
              </summary>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {ctx.dsh.skills_catalog.map((s: TraceValue, i: number) => (
                  <span
                    key={i}
                    title={s.description || ""}
                    className="text-xs font-mono px-2 py-0.5 rounded border bg-cyan-500/10 text-[var(--tt-cyan-fg)] border-cyan-500/20"
                  >
                    {s.name}
                  </span>
                ))}
              </div>
            </details>
          )}
          {(ctx.dsh.tools_available?.length ?? 0) > 0 && (
            <details>
              <summary className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">
                Tools Available ({ctx.dsh.tools_available.length}) ▸
              </summary>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {ctx.dsh.tools_available.map((t: string, i: number) => (
                  <span key={i} className="text-xs font-mono px-2 py-0.5 rounded border tt-tint-2 text-[var(--tt-fg-muted)] border-[var(--tt-border-strong)]">
                    {t}
                  </span>
                ))}
              </div>
            </details>
          )}
          {ctx.dsh.metrics && (ctx.dsh.metrics.llm_ms || ctx.dsh.metrics.tool_ms) && (
            <div className="space-y-1.5 pt-1">
              <div className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)]">
                Latency Breakdown
              </div>
              {/* Wall-clock split. Tool time routinely dwarfs model time, which
                  is invisible if you only look at total duration. */}
              {ctx.dsh.metrics.llm_ms != null && (
                <ContextRow k="LLM Time" v={`${(ctx.dsh.metrics.llm_ms / 1000).toFixed(1)}s`} />
              )}
              {ctx.dsh.metrics.tool_ms != null && (
                <ContextRow k="Tool Time" v={`${(ctx.dsh.metrics.tool_ms / 1000).toFixed(1)}s`} />
              )}
              {ctx.dsh.metrics.ttft_ms_avg != null && (
                <ContextRow k="TTFT (avg)" v={`${(ctx.dsh.metrics.ttft_ms_avg / 1000).toFixed(1)}s`} />
              )}
              {ctx.dsh.metrics.output_tok_per_sec != null && (
                <ContextRow k="Throughput" v={`${ctx.dsh.metrics.output_tok_per_sec} tok/s`} />
              )}
              {ctx.dsh.metrics.cache_hit_pct != null && (
                <ContextRow k="Cache Hit" v={`${ctx.dsh.metrics.cache_hit_pct}%`} />
              )}
            </div>
          )}
          {ctx.dsh.sandbox?.mode && (
            <ContextRow
              k="File Sandbox"
              v={ctx.dsh.sandbox.mode + (ctx.dsh.sandbox.mode_source === "delegation" ? " (inherited)" : "")}
            />
          )}
          {ctx.dsh.sandbox?.approval && (
            <ContextRow
              k="Approval Policy"
              v={ctx.dsh.sandbox.approval + (ctx.dsh.sandbox.approval_source === "delegation" ? " (inherited)" : "")}
            />
          )}
          {ctx.dsh.agent_preset && (
            <ContextRow
              k="Agent Preset"
              v={(ctx.dsh.preset_chain?.length ?? 0) > 1
                ? `${ctx.dsh.preset_chain.join(" → ")} (switched mid-session)`
                : ctx.dsh.agent_preset}
            />
          )}
          {(ctx.dsh.providers_used?.length ?? 0) > 0 && (
            <ContextRow k="Providers" v={ctx.dsh.providers_used.join(", ")} />
          )}
        </div>
      )}

      {ctx.instructions && (
        <details>
          <summary className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">Instructions ▸</summary>
          <pre className="mt-2 text-xs font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-64 overflow-y-auto">{ctx.instructions}</pre>
        </details>
      )}
      {ctx.systemPrompt && (
        <details>
          <summary className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">System Prompt ▸</summary>
          <pre className="mt-2 text-xs font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-64 overflow-y-auto">
            {ctx.systemPrompt.slice(0, 4000)}
            {ctx.systemPrompt.length > 4000 ? "\n…(truncated)" : ""}
          </pre>
        </details>
      )}
      {ctx.env && (
        <details>
          <summary className="text-xs font-medium tracking-normal text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">Environment ▸</summary>
          <pre className="mt-2 text-xs font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-48 overflow-y-auto">{JSON.stringify(ctx.env, null, 2)}</pre>
        </details>
      )}
      {!hasAny && <div className="text-[var(--tt-fg-faint)] text-xs italic">No context metadata found for this session.</div>}
    </div>
  );
}

function ToolsPanel({ summary, onJump }: { summary: { name: string; count: number; avg: number }[]; onJump: (name: string) => void }) {
  if (!summary.length) return <div className="text-[var(--tt-fg-faint)] text-xs italic">No tool calls in this session.</div>;
  const maxCount = summary[0]?.count || 1;
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 text-xs font-medium tracking-normal text-[var(--tt-fg-muted)]">
        <Wrench size={12} /> Tool Summary
      </div>
      {summary.map((t) => (
        <button key={t.name} onClick={() => onJump(t.name)} className="w-full text-left bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] hover:border-[var(--tt-border-strong)] rounded-lg px-3 py-2 transition-colors">
          <div className="flex items-center justify-between mb-1">
            <span className="text-sm font-mono text-[var(--tt-fg)] truncate">{t.name}</span>
            <span className="text-xs font-black text-[var(--tt-brand)] tabular-nums">×{t.count}</span>
          </div>
          <div className="h-1 tt-tint-2 rounded overflow-hidden">
            <div className="h-full bg-blue-500/60" style={{ width: `${(t.count / maxCount) * 100}%` }} />
          </div>
          <div className="text-xs font-mono text-[var(--tt-fg-faint)] mt-1">avg {t.avg >= 1000 ? `${(t.avg / 1000).toFixed(2)}s` : `${t.avg.toFixed(0)}ms`}</div>
        </button>
      ))}
    </div>
  );
}

function ArtifactsPanel({ artifacts, published: publishedAll = [] }: { artifacts: Artifact[]; published?: PublishedArtifact[] }) {
  // The artifact currently expanded into the full-screen modal (null = closed).
  const [expanded, setExpanded] = useState<Artifact | null>(null);
  // Only url-bearing (hosted-page) entries render here; "document" entries
  // are local files already shown in the Session Artifacts list below.
  const published = publishedAll.filter((p) => p.url);

  if (!artifacts.length && !published.length) return <div className="text-[var(--tt-fg-faint)] text-xs italic">No artifacts for this session.</div>;

  return (
    <div className="space-y-6">
      {published.length > 0 && (
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-xs font-medium tracking-normal text-[var(--tt-fg-muted)]">
            <Globe size={12} /> Published Deliverables
          </div>
          {published.map((p) => (
            <a
              key={p.url}
              href={p.url ?? undefined}
              target="_blank"
              rel="noopener noreferrer"
              className="block bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] rounded-xl px-3 py-2.5 hover:border-[var(--tt-brand)] transition-colors group"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-sm font-medium text-[var(--tt-fg)] truncate" title={p.title || p.url || undefined}>
                  {p.title || p.file_name || "Untitled artifact"}
                </span>
                {p.kind === "site" && (
                  <span className="shrink-0 rounded bg-[var(--tt-brand-bg)] px-1.5 py-0.5 text-[8px] font-semibold uppercase tracking-[0.08em] text-[var(--tt-brand)]">
                    Codex Site
                  </span>
                )}
                <ExternalLink size={10} className="shrink-0 text-[var(--tt-fg-dim)] group-hover:text-[var(--tt-brand)] transition-colors" />
              </div>
              {p.description && (
                <div className="mt-1 text-xs text-[var(--tt-fg-muted)] line-clamp-2">{p.description}</div>
              )}
            </a>
          ))}
        </div>
      )}
      {artifacts.length === 0 ? null : (
      <div className="flex items-center gap-2 text-xs font-medium tracking-normal text-[var(--tt-fg-muted)]">
        <LayoutPanelLeft size={12} /> Session Artifacts
      </div>
      )}
      <div className="space-y-4">
        {artifacts.map((a, i) => (
          <div key={i} className="bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] rounded-xl overflow-hidden group text-sm">
            <div className="px-3 py-2 border-b border-[var(--tt-border)] bg-[var(--tt-sunken)]/60 flex items-center justify-between">
               <div className="flex items-center gap-2 min-w-0">
                  {a.type === 'video' ? <Play size={10} className="text-[var(--tt-brand)]" /> :
                   a.type === 'image' ? <LayoutPanelLeft size={10} className="text-[var(--tt-success-fg)]" /> :
                   a.type === 'terminal' ? <Terminal size={10} className="text-[var(--tt-violet-fg)]" /> :
                   <FileText size={10} className="text-[var(--tt-fg-muted)]" />}
                  <span className="text-xs font-mono text-[var(--tt-fg)] truncate" title={a.name}>{a.name}</span>
               </div>
               <div className="flex items-center gap-2 shrink-0">
                 <button
                   type="button"
                   onClick={() => setExpanded(a)}
                   title="Expand"
                   aria-label={`Expand ${a.name}`}
                   className="text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)] transition-colors"
                 >
                   <Maximize2 size={11} />
                 </button>
                 <a
                   href={artifactUrl(`/artifacts?path=${encodeURIComponent(a.path)}`)}
                   download={a.name}
                   className="text-[8px] font-black uppercase text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)] transition-colors"
                 >
                   DL
                 </a>
               </div>
            </div>

            <div className="p-3">
               {a.type === 'video' && (
                 <video controls className="w-full rounded-lg bg-black aspect-video">
                   <source src={artifactUrl(`/artifacts?path=${encodeURIComponent(a.path)}`)} type="video/mp4" />
                   Your browser does not support the video tag.
                 </video>
               )}
               {a.type === 'image' && (
                 // eslint-disable-next-line @next/next/no-img-element -- Dynamic local artifact preview.
                 <img
                    src={artifactUrl(`/artifacts?path=${encodeURIComponent(a.path)}`)}
                    alt={a.name}
                    onClick={() => setExpanded(a)}
                    className="w-full rounded-lg bg-[var(--tt-sunken)] cursor-zoom-in"
                 />
               )}
               {(a.type === 'terminal' || a.type === 'document') && (
                 <div className="max-h-48 overflow-y-auto scrollbar-thin">
                    <ArtifactViewer path={a.path} />
                 </div>
               )}
            </div>
          </div>
        ))}
      </div>
      {expanded && <ArtifactModal artifact={expanded} onClose={() => setExpanded(null)} />}
    </div>
  );
}

/** Full-screen lightbox for a single artifact (image / video / markdown doc).
 *  Closes on backdrop click, the × button, or Escape. */
function ArtifactModal({ artifact, onClose }: { artifact: Artifact; onClose: () => void }) {
  const a = artifact;
  const url = artifactUrl(`/artifacts?path=${encodeURIComponent(a.path)}`);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (typeof document === "undefined") return null;
  // Portal to <body> so the overlay isn't clipped by a transformed ancestor
  // (the session layout uses backdrop-blur/transform, which would otherwise
  // make `position: fixed` resolve to that container instead of the viewport).
  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex flex-col bg-black/80 backdrop-blur-sm p-4 sm:p-8"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={a.name}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 mb-3 shrink-0" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 min-w-0">
          {a.type === 'image' ? <LayoutPanelLeft size={13} className="text-[var(--tt-success-fg)]" /> :
           a.type === 'video' ? <Play size={13} className="text-[var(--tt-brand)]" /> :
           <FileText size={13} className="text-[var(--tt-fg-muted)]" />}
          <span className="text-[12px] font-mono text-[var(--tt-fg)] truncate" title={a.name}>{a.name}</span>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <a href={url} download={a.name} className="text-[10px] font-black uppercase text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)] transition-colors">DL</a>
          <button type="button" onClick={onClose} aria-label="Close" className="text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] transition-colors">
            <X size={18} />
          </button>
        </div>
      </div>
      {/* Body */}
      <div className="flex-1 min-h-0 flex items-center justify-center" onClick={(e) => e.stopPropagation()}>
        {a.type === 'image' && (
          // eslint-disable-next-line @next/next/no-img-element -- Dynamic local artifact preview.
          <img src={url} alt={a.name} className="max-w-full max-h-full object-contain rounded-lg" />
        )}
        {a.type === 'video' && (
          <video controls autoPlay className="max-w-full max-h-full rounded-lg bg-black">
            <source src={url} type="video/mp4" />
          </video>
        )}
        {(a.type === 'terminal' || a.type === 'document') && (
          <div className="w-full max-w-3xl h-full overflow-y-auto scrollbar-thin rounded-xl border border-[var(--tt-border)] bg-[var(--tt-panel)] p-5">
            <ArtifactViewer path={a.path} />
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

function ArtifactViewer({ path }: { path: string }) {
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiFetch(`/artifacts?path=${encodeURIComponent(path)}`)
      .then(res => res.text())
      .then(t => {
        setContent(t);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [path]);

  if (loading) return <div className="animate-pulse h-4 tt-tint-2 rounded w-1/2"></div>;
  // Markdown reports (Antigravity audit/QA logs, etc.) render as formatted
  // markdown; everything else stays raw monospace text.
  if (content && /\.md$/i.test(path)) {
    return (
      <div className="prose prose-sm max-w-none text-[var(--tt-fg)] text-[11px] leading-relaxed [&_pre]:text-[9px] [&_pre]:overflow-x-auto">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          // The reports embed screenshots as `file://` links. react-markdown
          // strips the disallowed `file:` protocol to "" (the empty-src
          // warning), so rewrite those to the token-gated /artifacts URL — the
          // same local files are already servable — so they render inline.
          urlTransform={(url) =>
            url.startsWith("file://")
              ? artifactUrl(`/artifacts?path=${encodeURIComponent(decodeURIComponent(url.slice(7)))}`)
              : defaultUrlTransform(url)
          }
          components={{
            // Never emit <img src="">; render nothing for an empty/invalid src.
            img: ({ src, alt }) =>
              typeof src === "string" && src ? (
                // eslint-disable-next-line @next/next/no-img-element -- Markdown image URLs are user-authored and dynamic.
                <img
                  src={src}
                  alt={alt ?? ""}
                  className="rounded-[6px] max-w-full my-2 border border-[var(--tt-border)]"
                />
              ) : null,
          }}
        >
          {content}
        </ReactMarkdown>
      </div>
    );
  }
  return (
    <pre className="text-[9px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap break-all leading-relaxed">
      {content || "Failed to load content."}
    </pre>
  );
}

function EventCard({ event, mode = "all", agent, tokens, reasoningEffort }: { event: TraceValue, mode?: "dialogue" | "brain" | "all", agent?: string | null, tokens?: StepTokens | null, reasoningEffort?: string }) {
  const { type, timestamp, message, payload, content, thoughts, toolCalls } = event;

  // Small badge showing the model reasoning effort in effect for this reasoning
  // step, so a mid-session effort change is visible on the card where it happened
  // (constant effort just repeats the same value on every reasoning card).
  const effortLabel = agent === "pi" ? "thinking level" : "effort";
  const effortBadge = reasoningEffort ? (
    <span
      title={`Model reasoning ${effortLabel} in effect for this step`}
      className="ml-2 px-1.5 py-0.5 rounded text-[9px] font-mono normal-case tracking-normal text-[var(--tt-warn-fg)] bg-amber-500/10 border border-amber-500/30"
    >
      {effortLabel}: {reasoningEffort}
    </span>
  ) : null;

  // Render a tiny timestamp badge if available
  const renderTimestamp = () => {
    const ts = timestamp || event.normalized_timestamp;
    if (!ts) return null;
    const date = new Date(ts);
    if (Number.isNaN(date.getTime())) return null;
    const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    return (
      <div className="flex items-center gap-1 text-[9px] font-mono text-[var(--tt-fg-dim)] mb-2 opacity-60 group-hover:opacity-100 transition-opacity">
        <Clock size={10} />
        {timeStr}
      </div>
    );
  };

  // Helper to extract text from content array (Used by Claude and Cursor)
  const extractText = (contentArr: TraceValue[]) => {
    if (!Array.isArray(contentArr)) return "";
    return contentArr.filter((c: TraceValue) => c.type === "text").map(displayText).filter(Boolean).join("\n");
  };

  const parts: React.ReactNode[] = [];

  // 1. OLLAMA
  if (agent === "ollama") {
     parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
                <User size={16} strokeWidth={3} /> Ollama History
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{displayText(content)}</div>
        </div>
     );
  }

  // 2. COPILOT (Separate blocks for user/assistant parts)
  if (agent === "copilot") {
    if (type === "user" && payload?.text) {
       parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
                <User size={16} strokeWidth={3} /> User Prompt
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{displayText(payload.text)}</div>
        </div>
       );
    }
    if (type === "assistant_thinking" && payload?.text && mode !== "dialogue") {
       parts.push(
        <div className="bg-indigo-500/5 border border-indigo-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-indigo-500/50 group">
          <div className="flex justify-between items-start mb-3">
            <div className="flex items-center gap-2 text-[var(--tt-violet-fg)] font-bold text-xs uppercase tracking-widest">
              <Brain size={16} /> Copilot Reasoning{effortBadge}
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-xs leading-relaxed font-mono opacity-80">{displayText(payload.text)}</div>
        </div>
       );
    }
    if (type === "assistant" && Array.isArray(payload)) {
       const thinkingParts = payload.filter((p: TraceValue) => p.kind === "thinking" || p.type === "thinking");
       const textParts = payload.filter((p: TraceValue) => p.kind !== "thinking" && p.type !== "thinking" && (p.value || typeof p === 'string'));
       const combinedText = textParts.map((p: TraceValue) => typeof p === 'string' ? p : (p.value || "")).join("");

       if (thinkingParts.length > 0 && mode !== "dialogue") {
         thinkingParts.forEach((p: TraceValue, i: number) => {
           parts.push(
             <div key={`copilot-think-${i}`} className="bg-indigo-500/5 border border-indigo-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-indigo-500/50 group">
               <div className="flex justify-between items-start mb-3">
                 <div className="flex items-center gap-2 text-[var(--tt-violet-fg)] font-bold text-xs uppercase tracking-widest">
                   <Brain size={16} /> Reasoning{effortBadge}
                 </div>
                 {renderTimestamp()}
               </div>
               <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-xs leading-relaxed font-mono opacity-80">{p.value}</div>
             </div>
           );
         });
       }
       if (combinedText && mode !== "brain") {
         parts.push(
           <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all">
             <div className="absolute top-0 left-0 w-1 h-full bg-indigo-600"></div>
             <div className="flex justify-between items-start mb-4">
               <div className="flex items-center gap-2 text-[var(--tt-violet-fg)] font-black text-[10px] uppercase tracking-[0.2em]">
                   <GitBranch size={16} strokeWidth={3} /> Response
               </div>
               {renderTimestamp()}
             </div>
             <ResponseBody text={combinedText} />
           </div>
         );
       }
    }
  }

  // 3. VIBE / OPENCODE Common User Prompt
  if (type === "user" && payload?.content && !message) {
     parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
                <User size={16} strokeWidth={3} /> User Prompt
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{displayText(payload.content)}</div>
        </div>
     );
  }

  // 4. VIBE / OPENCODE / HERMES Assistant Response
  if (type === "assistant" && payload?.content && !message) {
    const isOpencode = agent === "opencode";
    const isHermes = agent === "hermes";
    const accent = isHermes ? "bg-yellow-500" : isOpencode ? "bg-amber-600" : "bg-pink-600";
    const textColor = isHermes ? "text-[#eab308]" : isOpencode ? "text-[var(--tt-warn-fg)]" : "text-[var(--tt-danger-fg)]";
    parts.push(
      <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
        <div className={`absolute top-0 left-0 w-1 h-full ${accent}`}></div>
        <div className="flex justify-between items-start mb-4">
          <div className={`flex items-center gap-2 ${textColor} font-black text-[10px] uppercase tracking-[0.2em]`}>
              <Zap size={16} strokeWidth={3} /> Response
          </div>
          {renderTimestamp()}
        </div>
        <ResponseBody text={payload.content} />
      </div>
    );
  }

  // 5. OPENCODE tool_call (ZCode emits the identical payload shape)
  if ((agent === "opencode" || agent === "zcode") && type === "tool_call" && payload && mode !== "dialogue") {
    const state = payload.state || {};
    const status = state.status;
    const input = state.input;
    const output = state.output;
    parts.push(
      <div className="bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-4 group">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2 text-[var(--tt-warn-fg)] font-black text-[10px] uppercase tracking-[0.2em]">
            <Wrench size={14} strokeWidth={3} /> Tool · {payload.tool || "unknown"}
          </div>
          <div className="flex items-center gap-3">
             {renderTimestamp()}
             {status && <span className="text-[9px] font-bold uppercase tracking-widest text-[var(--tt-fg-dim)]">{status}</span>}
          </div>
        </div>
        {input && (
          <details className="mt-1">
            <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">input ▸</summary>
            <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-64 overflow-y-auto">{typeof input === "string" ? input : JSON.stringify(input, null, 2)}</pre>
          </details>
        )}
        {output && (
          <details className="mt-1">
            <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">output ▸</summary>
            <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-64 overflow-y-auto">{typeof output === "string" ? output.slice(0, 4000) : JSON.stringify(output, null, 2).slice(0, 4000)}</pre>
          </details>
        )}
      </div>
    );
  }

  // 5a. HERMES tool_call (with delegate_task special-casing)
  if (agent === "hermes" && type === "tool_call" && payload && mode !== "dialogue") {
    const toolName = payload.tool || "unknown";
    const isDelegate = toolName === "delegate_task";
    const isMemory = toolName === "memory";
    const args = payload.args;
    let goalPreview: string | null = null;
    if (isDelegate && args && typeof args === "object") {
      goalPreview = args.goal || args.prompt || args.task || null;
    }
    const accent = isDelegate
      ? "text-violet-300"
      : isMemory
      ? "text-cyan-300"
      : "text-[var(--tt-warn-fg)]";
    parts.push(
      <div className={`bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-4 group ${isDelegate ? "border-violet-500/30" : isMemory ? "border-cyan-500/30" : ""}`}>
        <div className="flex items-center justify-between mb-2">
          <div className={`flex items-center gap-2 ${accent} font-black text-[10px] uppercase tracking-[0.2em]`}>
            {isDelegate ? <GitBranch size={14} strokeWidth={3} /> : <Wrench size={14} strokeWidth={3} />}
            {isDelegate ? "Subagent · delegate_task" : `Tool · ${toolName}`}
          </div>
          {renderTimestamp()}
        </div>
        {goalPreview && (
          <div className="text-[12px] text-[var(--tt-fg)] mb-2 italic">
            “{goalPreview.length > 240 ? goalPreview.slice(0, 240) + "…" : goalPreview}”
          </div>
        )}
        {args && (
          <details className="mt-1">
            <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">arguments ▸</summary>
            <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-64 overflow-y-auto">{typeof args === "string" ? args : JSON.stringify(args, null, 2)}</pre>
          </details>
        )}
      </div>
    );
  }

  // 5b. HERMES tool_result — pair to its tool_call via callID; for delegate_task,
  // surface the child summary as a richer card with metadata.
  if (agent === "hermes" && type === "tool_result" && payload && mode !== "dialogue") {
    const toolName = payload.tool || "";
    const content = payload.content || "";
    const isDelegate = toolName === "delegate_task";
    let parsed: TraceValue = null;
    if (isDelegate && content) {
      try { parsed = JSON.parse(content); } catch { parsed = null; }
    }
    // delegate_task returns {results: [{summary, tokens, duration_seconds, status, ...}], ...}
    const results = Array.isArray(parsed?.results) ? parsed.results : null;
    parts.push(
      <div className={`bg-[var(--tt-panel)]/40 border ${isDelegate ? "border-violet-500/20" : "border-[var(--tt-border)]"} rounded-[var(--tt-radius)] p-4 ml-4 group`}>
        <div className="flex items-center justify-between mb-2">
          <div className={`flex items-center gap-2 ${isDelegate ? "text-violet-300" : "text-[var(--tt-fg-muted)]"} font-black text-[10px] uppercase tracking-[0.2em]`}>
            {isDelegate ? <GitBranch size={14} strokeWidth={3} /> : <Wrench size={14} strokeWidth={3} />}
            {isDelegate ? `Subagent result${results && results.length > 1 ? ` · ${results.length} children` : ""}` : `Result · ${toolName}`}
          </div>
          {renderTimestamp()}
        </div>
        {results ? (
          <div className="space-y-3">
            {results.map((r: TraceValue, i: number) => (
              <div key={i} className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded p-3">
                <div className="flex items-center justify-between text-[10px] font-mono text-[var(--tt-fg-dim)] mb-1.5">
                  <span>child #{r.task_index ?? i + 1} · {r.model || "—"}</span>
                  <span className="flex items-center gap-2">
                    {typeof r.duration_seconds === "number" && <span>{r.duration_seconds.toFixed(1)}s</span>}
                    {r.tokens && <span>{(r.tokens.input || 0).toLocaleString()}/{(r.tokens.output || 0).toLocaleString()} tok</span>}
                    {r.status && (
                      <span className={r.status === "completed" ? "text-[var(--tt-success-fg)]" : "text-[var(--tt-danger-fg)]"}>
                        {r.status}
                      </span>
                    )}
                  </span>
                </div>
                {r.summary && (
                  <div className="text-[11px] text-[var(--tt-fg)] whitespace-pre-wrap leading-relaxed">
                    {r.summary.length > 600 ? r.summary.slice(0, 600) + "…" : r.summary}
                  </div>
                )}
                {Array.isArray(r.tool_trace) && r.tool_trace.length > 0 && (
                  <details className="mt-2">
                    <summary className="text-[9px] font-mono text-[var(--tt-fg-dim)] cursor-pointer">tool trace · {r.tool_trace.length} call{r.tool_trace.length === 1 ? "" : "s"} ▸</summary>
                    <div className="mt-1 space-y-0.5">
                      {r.tool_trace.map((t: TraceValue, j: number) => (
                        <div key={j} className="text-[10px] font-mono text-[var(--tt-fg-muted)]">
                          {t.tool || "?"} <span className="text-[var(--tt-fg-dim)]">({t.status || "—"})</span>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            ))}
          </div>
        ) : content ? (
          <details>
            <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">output · {content.length.toLocaleString()} chars ▸</summary>
            <pre className="mt-2 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-lg p-3 max-h-80 overflow-y-auto">{content.slice(0, 6000)}</pre>
          </details>
        ) : (
          <div className="text-[10px] font-mono text-[var(--tt-fg-dim)] italic">empty result</div>
        )}
      </div>
    );
  }

  // 6. GEMINI / ANTIGRAVITY (Multi-part support: thoughts + content + toolCalls)
  if (thoughts && Array.isArray(thoughts) && mode !== "dialogue") {
    parts.push(
      <div className="space-y-4">
        {thoughts.map((thought: TraceValue, i: number) => (
          <div key={i} className="bg-cyan-500/5 border border-cyan-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-cyan-500/50 group">
            <div className="flex justify-between items-start mb-3">
              <div className="flex items-center gap-2 text-[var(--tt-cyan-fg)] font-bold text-xs uppercase tracking-widest">
                <Brain size={16} /> {thought.subject || "Reasoning"}
              </div>
              {renderTimestamp()}
            </div>
            <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-[11px] leading-relaxed font-mono opacity-80">{thought.description}</div>
          </div>
        ))}
      </div>
    );
  }

  if (toolCalls && Array.isArray(toolCalls) && mode !== "dialogue") {
    parts.push(
      <div className="space-y-4">
        {toolCalls.map((call: TraceValue, i: number) => (
          <div key={i} className="space-y-4">
            <div className="bg-blue-500/5 border border-blue-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-blue-500/50 group">
              <div className="flex justify-between items-start mb-4">
                <div className="flex items-center gap-2 text-[var(--tt-brand)] font-bold text-xs uppercase tracking-widest">
                  <Code size={16} /> Tool Call: {call.name}
                </div>
                {renderTimestamp()}
              </div>
              <pre className="bg-[var(--tt-sunken)] text-[var(--tt-brand)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)]">
                {JSON.stringify(call.args, null, 2)}
              </pre>
            </div>
            {call.result && (
              <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-5 ml-8 group hover:border-emerald-500/30 transition-all">
                <div className="flex justify-between items-start mb-4">
                  <div className="flex items-center gap-2 text-[var(--tt-fg-dim)] font-bold text-xs uppercase tracking-widest group-hover:text-[var(--tt-success-fg)]">
                    <Terminal size={16} /> Tool Output
                  </div>
                  {renderTimestamp()}
                </div>
                <pre className="bg-[var(--tt-sunken)] text-[var(--tt-success-fg)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)]">
                  {typeof call.result === 'string' ? call.result : JSON.stringify(call.result, null, 2)}
                </pre>
              </div>
            )}
          </div>
        ))}
      </div>
    );
  }

  if (type === "user" && content && (agent === "gemini" || agent === "antigravity")) {
    const textContent = Array.isArray(content) ? content.map((c: TraceValue) => c.text).filter(Boolean).join("\n") : (typeof content === 'string' ? content : "");
    if (textContent) {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
                <User size={16} strokeWidth={3} /> User Prompt
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{textContent}</div>
        </div>
      );
    }
  }

  const role = event.role || event.message?.role;
  if ((type === "assistant" || role === "assistant" || role === "model" || role === "gemini" || type === "model" || type === "gemini") && typeof content === 'string' && content.trim() && mode !== "brain") {
    parts.push(
      <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
        <div className="absolute top-0 left-0 w-1 h-full bg-cyan-600"></div>
        <div className="flex justify-between items-start mb-4">
          <div className="flex items-center gap-2 text-[var(--tt-cyan-fg)] font-black text-[10px] uppercase tracking-[0.2em]">
              <Sparkles size={16} strokeWidth={3} /> Response
          </div>
          {renderTimestamp()}
        </div>
        <ResponseBody text={content} />
      </div>
    );
  }

  // 7. CATCH-ALL for separate reasoning events (Claude/Cursor/Copilot/Qwen)
  if ((type === "agent_reasoning" || type === "assistant_thinking" || type === "reasoning" || payload?.type === "reasoning") && mode !== "dialogue") {
    const rawReasoning = payload?.text ?? payload?.content ?? payload?.thinking ?? payload?.summary ?? payload?.value ?? payload?.message ?? event.thoughts ?? (typeof payload === 'string' ? payload : payload);
    const text = displayText(rawReasoning);
    if (text) {
      const isCopilot = agent === "copilot" || type === "assistant_thinking";
      const accent = isCopilot ? "border-l-indigo-500/50" : "border-l-amber-500/50";
      const textColor = isCopilot ? "text-[var(--tt-violet-fg)]" : "text-[var(--tt-warn-fg)]";
      const bg = isCopilot ? "bg-indigo-500/5" : "bg-amber-500/5";
      const border = isCopilot ? "border-indigo-500/20" : "border-amber-500/20";

      parts.push(
        <div className={`${bg} border ${border} rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 ${accent} group`}>
          <div className="flex justify-between items-start mb-3">
            <div className={`flex items-center gap-2 ${textColor} font-bold text-xs uppercase tracking-widest`}>
              <Brain size={16} /> Reasoning{effortBadge}
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-[11px] leading-relaxed font-mono opacity-80">{text}</div>
        </div>
      );
    }
  }

  // 8. CLAUDE / CURSOR (Multi-part support: thinkingArr + text + tool_result)
  if ((type === "user" || role === "user") && message?.role === "user") {
    const toolResults = Array.isArray(message.content) ? message.content.filter((c: TraceValue) => c.type === "tool_result") : [];
    if (toolResults.length > 0 && mode !== "dialogue") {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-5 ml-8 group hover:border-emerald-500/30 transition-all">
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-fg-dim)] font-bold text-xs uppercase tracking-widest group-hover:text-[var(--tt-success-fg)]">
              <Terminal size={16} /> Tool Output
            </div>
            {renderTimestamp()}
          </div>
          {toolResults.map((c: TraceValue, i: number) => (
            <div key={i} className="space-y-3 mb-6 last:mb-0">
               <div className="text-[9px] font-mono text-[var(--tt-fg-faint)] bg-[var(--tt-sunken)] px-2 py-0.5 rounded border border-[var(--tt-border)] w-fit">ID: {c.tool_use_id}</div>
              <pre className="bg-[var(--tt-sunken)] text-[var(--tt-success-fg)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)]">
                {typeof c.content === 'string' ? c.content : JSON.stringify(c.content, null, 2)}
              </pre>
            </div>
          ))}
        </div>
      );
    }
    const textContent = Array.isArray(message.content) ? extractText(message.content) : (typeof message.content === 'string' ? message.content : "");
    if (textContent && mode !== "brain") {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
                <User size={16} strokeWidth={3} /> User Prompt
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{textContent}</div>
        </div>
      );
    }
  }

  if ((type === "assistant" || role === "assistant") && (message?.role === "assistant" || role === "assistant")) {
    const contentArr = Array.isArray(message?.content) ? message.content : [];
    const toolCallsArr = contentArr.filter((c: TraceValue) => c.type === "tool_use");
    const thinkingArr = contentArr.filter((c: TraceValue) => c.type === "thinking");
    const text = extractText(contentArr);

    if (thinkingArr.length > 0 && mode !== "dialogue") {
       thinkingArr.forEach((t: TraceValue, i: number) => {
         const body = displayText(t.thinking || t.text || t.content);
         const isEncrypted = !body && (t.signature || t.type === "redacted_thinking");
         parts.push(
            <div key={`think-${i}`} className="bg-amber-500/5 border border-amber-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-amber-500/50 group">
              <div className="flex justify-between items-start mb-3">
                <div className="flex items-center gap-2 text-[var(--tt-warn-fg)] font-bold text-xs uppercase tracking-widest">
                  <Brain size={16} /> Reasoning{effortBadge} {isEncrypted && <span className="text-[9px] font-mono normal-case tracking-normal text-[var(--tt-warn-fg)]/70 bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/30">encrypted</span>}
                </div>
                {renderTimestamp()}
              </div>
              {isEncrypted ? (
                <div className="text-[var(--tt-fg-dim)] italic text-[11px] leading-relaxed">
                  Extended thinking is sealed by the API — the local log stores only the cryptographic signature, not the reasoning text.
                  <div className="mt-2 text-[9px] font-mono text-[var(--tt-fg-faint)] break-all opacity-60">sig: {String(t.signature || "").slice(0, 64)}…</div>
                </div>
              ) : (
                <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-[11px] leading-relaxed font-mono opacity-80">{body || JSON.stringify(t)}</div>
              )}
            </div>
         );
       });
    }

    if (text && mode !== "brain") {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-emerald-500"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-success-fg)] font-black text-[10px] uppercase tracking-[0.2em]">
                <MessageSquare size={16} strokeWidth={3} /> Response
            </div>
            {renderTimestamp()}
          </div>
          <ResponseBody text={text} />
        </div>
      );
    }

    if (toolCallsArr.length > 0 && mode !== "dialogue") {
      toolCallsArr.forEach((toolUse: TraceValue, i: number) => {
        parts.push(
          <div key={`tool-${i}`} className="bg-blue-500/5 border border-blue-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-blue-500/50 group">
            <div className="flex justify-between items-start mb-4">
              <div className="flex items-center gap-2 text-[var(--tt-brand)] font-bold text-xs uppercase tracking-widest">
                <Code size={16} /> Tool Call: {toolUse.name}
              </div>
              {renderTimestamp()}
            </div>
            <pre className="bg-[var(--tt-sunken)] text-[var(--tt-brand)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)]">
              {JSON.stringify(toolUse.input || toolUse.args || toolUse.payload, null, 2)}
            </pre>
          </div>
        );
      });
    }
  }

  // 9. CODEX (request_item / response_item)
  if (type === "response_item" || type === "request_item") {
    const role = payload?.role || (type === "request_item" ? "user" : "assistant");
    const itemType = payload?.type;
    
    if (itemType === "reasoning" && mode !== "dialogue") {
       parts.push(
          <div className="bg-purple-500/5 border border-purple-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-purple-500/50 group">
            <div className="flex justify-between items-start mb-3">
              <div className="flex items-center gap-2 text-[var(--tt-violet-fg)] font-bold mb-3 text-xs uppercase tracking-widest">
                <Brain size={16} /> Reasoning{effortBadge}
              </div>
              {renderTimestamp()}
            </div>
            <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-xs leading-relaxed font-mono opacity-80">{
              displayText(payload.content ?? payload.summary ?? payload.text)
            }</div>
          </div>
       );
    }

    if (isToolCallType(itemType) && mode !== "dialogue") {
       parts.push(
          <div className="bg-blue-500/5 border border-blue-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-blue-500/50 group">
            <div className="flex justify-between items-start mb-4">
              <div className="flex items-center gap-2 text-[var(--tt-brand)] font-bold mb-4 text-xs uppercase tracking-widest">
                <Code size={16} /> Tool Call: {payload.name}
              </div>
              {renderTimestamp()}
            </div>
            <pre className="bg-[var(--tt-sunken)] text-[var(--tt-brand)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)]">
              {(() => {
                if (itemType === "custom_tool_call" && typeof payload.input === "string") return payload.input;
                const raw = payload.arguments || payload.input || payload.parameters;
                if (typeof raw === "string") { try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return raw; } }
                return JSON.stringify(raw, null, 2);
              })()}
            </pre>
          </div>
       );
    }

    if (itemType === "message") {
       const content = payload.content;
       let text = "";
       if (Array.isArray(content)) {
          text = content.map((c: TraceValue) => c.text || c.input_text).filter(Boolean).join("\n");
       } else if (typeof content === 'string') {
          text = content;
       }

       if (text) {
         const isAssistant = role === "assistant";
         if (mode !== "brain") {
           parts.push(
              <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
                <div className={`absolute top-0 left-0 w-1 h-full ${isAssistant ? 'bg-emerald-600' : 'bg-blue-600'}`}></div>
                <div className="flex justify-between items-start mb-4">
                  <div className={`flex items-center gap-2 ${isAssistant ? 'text-[var(--tt-success-fg)]' : 'text-[var(--tt-brand)]'} font-black text-[10px] uppercase tracking-[0.2em]`}>
                      {isAssistant ? <MessageSquare size={16} strokeWidth={3} /> : <User size={16} strokeWidth={3} />}
                      {isAssistant ? 'Response' : 'User Prompt'}
                  </div>
                  {renderTimestamp()}
                </div>
                {isAssistant
                  ? <ResponseBody text={text} />
                  : <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{text}</div>}
              </div>
           );
         }
       }
    }
  }

  // 10. CODEX event_msg sub-types (user_message, agent_message, agent_reasoning, function_call_output)
  if (type === "event_msg") {
    const msgType = payload?.type;

    if (msgType === "user_message" && payload?.message && mode !== "brain") {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-blue-600"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
              <User size={16} strokeWidth={3} /> User Prompt
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium">{displayText(payload.message)}</div>
        </div>
      );
    } else if (msgType === "agent_message" && payload?.message && mode !== "brain") {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius-lg)] p-6 relative overflow-hidden group hover:border-[var(--tt-border-strong)] transition-all text-left">
          <div className="absolute top-0 left-0 w-1 h-full bg-emerald-500"></div>
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-success-fg)] font-black text-[10px] uppercase tracking-[0.2em]">
              <MessageSquare size={16} strokeWidth={3} /> Agent Response
            </div>
            {renderTimestamp()}
          </div>
          <ResponseBody text={payload.message} />
        </div>
      );
    } else if (msgType === "agent_reasoning" && payload?.text && mode !== "dialogue") {
      parts.push(
        <div className="bg-purple-500/5 border border-purple-500/20 rounded-[var(--tt-radius)] p-6 ml-4 border-l-4 border-l-purple-500/50 group">
          <div className="flex justify-between items-start mb-3">
            <div className="flex items-center gap-2 text-[var(--tt-violet-fg)] font-bold text-xs uppercase tracking-widest">
              <Brain size={16} /> Reasoning{effortBadge}
            </div>
            {renderTimestamp()}
          </div>
          <div className="text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-[11px] leading-relaxed font-mono opacity-80">{displayText(payload.text)}</div>
        </div>
      );
    } else if (msgType !== "user_message" && msgType !== "agent_message" && msgType !== "agent_reasoning" && msgType !== "token_count") {
      // Generic event_msg badge (skip token_count noise)
      parts.push(
        <div className="bg-[var(--tt-panel)]/40 border border-[var(--tt-border)] rounded-xl p-4 text-[10px] text-[var(--tt-fg-dim)] flex items-center gap-4 group hover:tt-tint-2/20 transition-all">
          <Zap size={14} className="text-[var(--tt-violet-fg)]/50 group-hover:text-[var(--tt-violet-fg)]" />
          <span className="font-bold text-[var(--tt-fg-muted)] uppercase tracking-[0.2em]">{msgType}</span>
        </div>
      );
    }
  }

  // 10b. Codex tool result
  if (type === "response_item" && isToolOutputType(payload?.type) && mode !== "dialogue") {
    const output = payload.type === "custom_tool_call_output" && Array.isArray(payload.output)
      ? displayText(payload.output) || payload.output
      : payload.output;
    if (output !== undefined && output !== null) {
      parts.push(
        <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-5 ml-8 group hover:border-emerald-500/30 transition-all">
          <div className="flex justify-between items-start mb-4">
            <div className="flex items-center gap-2 text-[var(--tt-fg-dim)] font-bold text-xs uppercase tracking-widest group-hover:text-[var(--tt-success-fg)]">
              <Terminal size={16} /> Tool Output
            </div>
            {renderTimestamp()}
          </div>
          <pre className="bg-[var(--tt-sunken)] text-[var(--tt-success-fg)] p-5 rounded-xl text-[11px] overflow-x-auto font-mono border border-[var(--tt-border)] max-h-48 overflow-y-auto">
            {typeof output === "string" ? output.slice(0, 2000) : JSON.stringify(output, null, 2).slice(0, 2000)}
          </pre>
        </div>
      );
    }
  }

  // 10c. Muse Code / Prime Agent normalized trace events. Their backend
  // adapters intentionally emit the same small event shape as OpenCode, but
  // retain a neutral tool card rather than borrowing another agent's branding.
  if ((agent === "muse" || agent === "prime") && type === "tool_call" && payload && mode !== "dialogue") {
    parts.push(
      <div className="bg-[var(--tt-panel)]/70 border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-4 group">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-[var(--tt-brand)] font-black text-[10px] uppercase tracking-[0.2em]">
            <Wrench size={14} strokeWidth={3} /> Tool · {payload.tool || "unknown"}
          </div>
          {renderTimestamp()}
        </div>
        {payload.args !== undefined && (
          <details className="mt-2">
            <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">arguments ▸</summary>
            <pre className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-[var(--tt-border)] bg-[var(--tt-sunken)] p-3 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap">{typeof payload.args === "string" ? payload.args : JSON.stringify(payload.args, null, 2)}</pre>
          </details>
        )}
      </div>
    );
  }
  if ((agent === "muse" || agent === "prime") && type === "tool_result" && payload && mode !== "dialogue") {
    parts.push(
      <div className="ml-4 rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-panel)]/50 p-4 group">
        <div className="flex items-center justify-between gap-3 text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-fg-muted)]">
          <span className="flex items-center gap-2"><Terminal size={14} strokeWidth={3} /> Result · {payload.tool || "tool"}</span>
          {renderTimestamp()}
        </div>
        {payload.content && <pre className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-[var(--tt-border)] bg-[var(--tt-sunken)] p-3 text-[10px] font-mono text-[var(--tt-fg-muted)] whitespace-pre-wrap">{String(payload.content).slice(0, 6000)}</pre>}
      </div>
    );
  }
  if (agent === "muse" && type === "usage" && payload?.usage && mode !== "dialogue") {
    const usage = payload.usage;
    parts.push(
      <div className="rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-panel)]/40 px-4 py-3 text-[10px] font-mono text-[var(--tt-fg-muted)]">
        <span className="text-[var(--tt-brand)]">{payload.model || "Muse model"}</span>
        <span className="ml-3">{(usage.input || 0).toLocaleString()} in · {(usage.output || 0).toLocaleString()} out · {(usage.cached || 0).toLocaleString()} cached</span>
      </div>
    );
  }

  if (type === "step_usage") {
    parts.push(<div key="usage-only" className="rounded-lg border border-[var(--tt-border)] bg-[var(--tt-panel)] p-4 text-sm text-[var(--tt-fg-muted)]">Usage-only model step. The harness recorded usage without readable response content.</div>);
  }

  // 11. SYSTEM METADATA
  if (type === "session_meta") {
    parts.push(
      <div className="bg-[var(--tt-panel)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] p-5 opacity-90 border-dashed">
        <div className="flex items-center gap-2 text-[var(--tt-fg-muted)] font-bold mb-4 text-xs uppercase tracking-widest">
          <Info size={16} /> Session Metadata
        </div>
        <div className="grid grid-cols-2 gap-6 text-[11px] font-mono text-[var(--tt-fg-dim)]">
           <div className="flex flex-col gap-1">
              <span className="text-[8px] uppercase tracking-widest opacity-50">CWD</span>
              <span className="text-[var(--tt-fg)] truncate">{payload.cwd}</span>
           </div>
           <div className="flex flex-col gap-1">
              <span className="text-[8px] uppercase tracking-widest opacity-50">Model</span>
              <span className="text-[var(--tt-fg)]">{payload.model_provider}</span>
           </div>
        </div>
      </div>
    );
  }

  if (parts.length === 0 && mode === "all") {
    parts.push(
      <div className="bg-[var(--tt-panel)]/30 border border-[var(--tt-border)] rounded-xl p-3 text-[10px] text-[var(--tt-fg-faint)] flex justify-between items-center opacity-40 hover:opacity-100 transition-opacity">
        <span className="font-mono">System Event: {type}</span>
      </div>
    );
  }

  return (
    <div className="space-y-6 w-full">
      {parts.map((p, i) => <React.Fragment key={i}>{p}</React.Fragment>)}
      {tokens && parts.length > 0 && <StepTokensChip t={tokens} />}
    </div>
  );
}

/* Per-step token usage footer (#128) — one API call's usage, right under the
   step's cards so expensive steps are visible without opening the raw pane. */
function StepTokensChip({ t }: { t: StepTokens }) {
  const bits: string[] = [];
  if (t.output) bits.push(`${formatTokens(t.output)} out`);
  if (t.input) bits.push(`${formatTokens(t.input)} in`);
  if (t.cacheRead) bits.push(`${formatTokens(t.cacheRead)} cache read`);
  if (t.cacheWrite) bits.push(`${formatTokens(t.cacheWrite)} cache write`);
  if (bits.length === 0) return null;
  return (
    <div className="flex justify-end !mt-2">
      <span
        className="inline-flex items-center gap-1.5 text-[9px] font-mono tabular-nums text-[var(--tt-fg-dim)] bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-2 py-0.5"
        title="Token usage for this step (one API call)"
      >
        <Zap size={9} className="text-[var(--tt-brand)]" />
        {bits.join(" · ")}
      </span>
    </div>
  );
}
/**
 * Coding-agent logs are not stable schemas. In particular, Codex may nest a
 * content block in `{ type, text }` instead of returning a primitive string.
 * Convert those blocks before they reach JSX or ReactMarkdown, both of which
 * reject objects as children.
 */
function displayText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(displayText).filter(Boolean).join("\n");
  if (value && typeof value === "object") {
    const block = value as Record<string, unknown>;
    for (const key of ["text", "input_text", "content", "message", "summary", "value", "thinking", "description", "output"]) {
      if (block[key] !== undefined) {
        const text = displayText(block[key]);
        if (text) return text;
      }
    }
  }
  return "";
}

function ResponseBody({ text, tone = "default" }: { text: unknown; tone?: "default" | "muted" }) {
  const [mode, setMode] = useState<"md" | "raw">("md");
  const safeText = displayText(text);
  if (!safeText) return null;
  const base = tone === "muted"
    ? "text-[var(--tt-fg-muted)] whitespace-pre-wrap italic text-xs leading-relaxed font-mono opacity-80"
    : "text-[var(--tt-fg)] whitespace-pre-wrap text-sm leading-relaxed font-medium";
  return (
    <div className="relative group/body">
      {mode === "md" ? (
        <div className="prose prose-sm max-w-none text-[var(--tt-fg)] text-sm leading-relaxed">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{safeText}</ReactMarkdown>
        </div>
      ) : (
        <div className={base}>{safeText}</div>
      )}
      <button
        onClick={(e) => { e.stopPropagation(); setMode(mode === "md" ? "raw" : "md"); }}
        className="absolute -bottom-2 -right-2 text-[8px] font-semibold uppercase tracking-[0.16em] px-2 py-1 rounded-lg bg-[var(--tt-panel)]/80 backdrop-blur-md border border-[var(--tt-border)] text-[var(--tt-fg-dim)] hover:text-[var(--tt-brand)] hover:border-blue-500/50 transition-all opacity-0 group-hover/body:opacity-100 z-10"
        title={mode === "md" ? "Show raw text" : "Render markdown"}
      >
        {mode === "md" ? "View Raw" : "View MD"}
      </button>
    </div>
  );
}

function LoopCard({ loop }: { loop: TraceValue }) {
  const [renderedAt] = useState(Date.now);
  const state: string = loop.state ?? "unknown";
  const tone =
    state === "active"    ? { ring: "border-emerald-500/40", dot: "bg-emerald-400",       text: "text-emerald-400" } :
    state === "cancelled" ? { ring: "border-amber-500/40",   dot: "bg-amber-400",         text: "text-amber-400" } :
                            { ring: "border-[var(--tt-border)]", dot: "bg-[var(--tt-fg-dim)]", text: "text-[var(--tt-fg-dim)]" };

  const interval = (() => {
    const s = loop.cadence_seconds;
    // Only Claude's dynamic ScheduleWakeup loop self-paces; fixed_cron and
    // Grok's "scheduler" mode are fixed intervals.
    if (loop.mode === "dynamic") return s ? `~${s}s heartbeat` : "Self-paced";
    if (s && s % 86400 === 0) return `Every ${s / 86400}d`;
    if (s && s % 3600 === 0)  return `Every ${s / 3600}h`;
    if (s && s % 60 === 0)    return `Every ${s / 60}m`;
    if (s) return `Every ${s}s`;
    return loop.mode === "fixed_cron" ? "Cron schedule" : "Self-paced";
  })();

  const reasonLabel = (r: string | null | undefined) => ({
    cron_expired_7d: "reached its 7-day auto-expiry",
    one_shot_completed: "ran once and finished",
    stale_session_ended: "session ended (no recent fire)",
    cancelled: "cancelled",
  } as Record<string, string>)[r || ""] || r || "";

  const fmt = (iso?: string | null) => {
    if (!iso) return "—";
    const d = new Date(iso);
    return isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
  };
  const rel = (iso?: string | null) => {
    if (!iso) return "";
    const t = new Date(iso).getTime();
    if (isNaN(t)) return "";
    const diff = renderedAt - t, abs = Math.abs(diff);
    const unit = abs >= 86400000 ? `${Math.round(abs / 86400000)}d`
      : abs >= 3600000 ? `${Math.round(abs / 3600000)}h`
      : `${Math.round(abs / 60000)}m`;
    return diff >= 0 ? `${unit} ago` : `in ${unit}`;
  };

  return (
    <div className={`mb-8 bg-[var(--tt-panel)]/60 border ${tone.ring} rounded-[var(--tt-radius-lg)] p-5`}>
      <div className="flex items-center justify-between mb-3">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-fg)] flex items-center gap-2">
          <Repeat size={12} strokeWidth={3} /> Recurring loop
        </div>
        <span className={`flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.1em] ${tone.text}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${tone.dot}`} /> {state}
        </span>
      </div>

      {loop.prompt_preview && (
        <div className="mb-3 bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] px-3 py-2">
          <span className="text-[9px] uppercase tracking-[0.18em] text-[var(--tt-fg-dim)] block mb-1">Runs this prompt</span>
          <span className="text-[12px] text-[var(--tt-fg-muted)] line-clamp-3">{loop.prompt_preview}</span>
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
        <Stat label="Interval" value={interval} />
        <Stat label="Fires (min)" value={`≥${(loop.iterations ?? 0).toLocaleString()}`} />
        <Stat label="Job id" value={loop.job_id || "—"} />
        <Stat label="Trigger" value={loop.source_signal || loop.mode || "—"} />
      </div>

      <div className="space-y-1 text-[11px] font-mono text-[var(--tt-fg-muted)]">
        <DetailRow k="Cadence" v={loop.cadence || "—"} />
        <DetailRow k="Created" v={<>{fmt(loop.created_at)} <span className="text-[var(--tt-fg-dim)]">({rel(loop.created_at)})</span></>} />
        <DetailRow k="Last fired" v={<>{fmt(loop.last_fired)} <span className="text-[var(--tt-fg-dim)]">({rel(loop.last_fired)})</span></>} />
        {state === "active" && loop.next_fire_at && (
          <DetailRow k="Next fire" v={<>{fmt(loop.next_fire_at)} <span className="text-[var(--tt-fg-dim)]">({rel(loop.next_fire_at)})</span></>} />
        )}
        {loop.expires_at && (
          <DetailRow k={state === "expired" ? "Expired" : "Expires"} v={<>{fmt(loop.expires_at)} <span className="text-[var(--tt-fg-dim)]">({rel(loop.expires_at)})</span></>} />
        )}
        {loop.cancelled_at && (
          <DetailRow k="Cancelled" v={<>{fmt(loop.cancelled_at)} <span className="text-[var(--tt-fg-dim)]">({rel(loop.cancelled_at)})</span></>} />
        )}
        {loop.expired_reason && <DetailRow k="Reason" v={reasonLabel(loop.expired_reason)} accent={tone.text} />}
      </div>

      {state === "active" && loop.recurring && (
        <div className="mt-3 text-[10px] text-[var(--tt-fg-dim)]">
          Still scheduled — liveness is recomputed from its last fire and cadence on each load, never cached.
        </div>
      )}
      <div className="mt-1 text-[10px] text-[var(--tt-fg-dim)]">
        Fires is a lower bound (counted from re-injected prompts in this session).
      </div>
    </div>
  );
}


// One card per `/goal` (Codex Goal Mode). Codex counts a goal's tokens and
// wall-clock itself, so every number here is REPORTED by the agent, never
// inferred by us — see docs/design/goal-telemetry.md.
function GoalCard({ goal, sessionTokens }: { goal: TraceValue; sessionTokens?: number }) {
  const state: string = goal.state ?? "unknown";
  const tone =
    state === "active"   ? { ring: "border-emerald-500/40", dot: "bg-emerald-400", text: "text-emerald-400" } :
    state === "complete" ? { ring: "border-sky-500/40",     dot: "bg-sky-400",     text: "text-sky-400" } :
    state === "paused"   ? { ring: "border-amber-500/40",   dot: "bg-amber-400",   text: "text-amber-400" } :
    state === "blocked"  ? { ring: "border-rose-500/40",    dot: "bg-rose-400",    text: "text-rose-400" } :
                           { ring: "border-[var(--tt-border)]", dot: "bg-[var(--tt-fg-dim)]", text: "text-[var(--tt-fg-dim)]" };

  const fmt = (iso?: string | null) => {
    if (!iso) return "—";
    const d = new Date(iso);
    return isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
  };
  const dur = (s?: number | null) => {
    if (s == null) return "—";
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
  };

  const tokens: number | null = goal.tokens ?? null;
  // The goal's tokens are a SHARE OF the session total, never an addition to
  // it. Showing the share inline is what stops anyone reading it as extra spend.
  const share = (tokens != null && sessionTokens && sessionTokens > 0)
    ? (tokens / sessionTokens) * 100
    : null;
  const basis: string = goal.cost_basis ?? "session";
  const bursts: number[] = Array.isArray(goal.evidence?.block_bursts) ? goal.evidence.block_bursts : [];
  const AGENT_LABEL: Record<string, string> = {
    codex: "Codex", claude: "Claude Code", grok: "Grok Build", antigravity: "Antigravity",
  };

  return (
    <div className={`mb-8 bg-[var(--tt-panel)]/60 border ${tone.ring} rounded-[var(--tt-radius-lg)] p-5`}>
      <div className="flex items-center justify-between mb-3">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-fg)] flex items-center gap-2">
          <Target size={12} strokeWidth={3} /> Goal mode
          <span className="text-[9px] font-semibold tracking-[0.1em] text-[var(--tt-fg-dim)]">
            {AGENT_LABEL[goal.source] || goal.source}
          </span>
        </div>
        <span className={`flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.1em] ${tone.text}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${tone.dot}`} /> {state}
          {goal.state_source === "inferred" && (
            <span className="text-[9px] font-normal normal-case tracking-normal text-[var(--tt-fg-dim)]"
                  title="Derived from transcript breadcrumbs — this agent does not record goal status">
              inferred
            </span>
          )}
        </span>
      </div>

      {(goal.objective || goal.evidence?.latest_message) && (
        <div className="mb-3 bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] px-3 py-2">
          <span className="text-[9px] uppercase tracking-[0.18em] text-[var(--tt-fg-dim)] block mb-1">
            {goal.objective ? "Objective" : "Latest progress"}
          </span>
          <span className="text-[12px] text-[var(--tt-fg-muted)] line-clamp-3">
            {goal.objective || goal.evidence?.latest_message}{goal.objective_truncated ? "…" : ""}
          </span>
        </div>
      )}

      {/* Cost means three different things across agents and the label has to
          say which, or a native count reads as incremental spend. */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
        {basis === "native" && <>
          <Stat label="Tokens used" value={tokens != null ? tokens.toLocaleString() : "—"} />
          <Stat label="Time in goal" value={dur(goal.duration_seconds)} />
          <Stat label="Token budget" value={goal.token_budget != null ? goal.token_budget.toLocaleString() : "none set"} />
          <Stat label="Share of session" value={share != null ? `${share < 0.1 ? "<0.1" : share.toFixed(1)}%` : "—"} />
        </>}
        {basis === "attributed_turns" && <>
          <Stat label="Stops blocked" value={(goal.evidence?.blocks ?? 0).toLocaleString()} />
          <Stat label="Extra tokens" value={tokens != null ? tokens.toLocaleString() : "none"} />
          <Stat label="Longest run" value={bursts.length ? `${Math.max(...bursts)} blocks` : "—"} />
          <Stat label="Share of session" value={share != null ? `${share < 0.1 ? "<0.1" : share.toFixed(1)}%` : "—"} />
        </>}
        {basis === "session" && <>
          <Stat label="Checkpoints" value={goal.evidence?.checkpoints != null ? String(goal.evidence.checkpoints) : "—"} />
          <Stat label="Goal cost" value="whole session" />
          <Stat label="Session tokens" value={sessionTokens != null ? sessionTokens.toLocaleString() : "—"} />
          <Stat label="Reported done" value={goal.evidence?.completed ? "yes" : "not reported"} />
        </>}
      </div>

      <div className="space-y-1 text-[11px] font-mono text-[var(--tt-fg-muted)]">
        {goal.created_at && <DetailRow k="Started" v={fmt(goal.created_at)} />}
        {goal.updated_at && <DetailRow k={basis === "attributed_turns" ? "Last block" : "Last update"} v={fmt(goal.updated_at)} />}
        {goal.evidence?.status_raw && <DetailRow k="Status (agent's own)" v={goal.evidence.status_raw} accent={tone.text} />}
        {goal.evidence?.deferrals != null && <DetailRow k="Continuation deferrals" v={goal.evidence.deferrals} />}
        {bursts.length > 1 && <DetailRow k="Block runs" v={bursts.join(" · ")} />}
        {goal.evidence?.cap_hit && <DetailRow k="Hit the block cap" v="yes (8 consecutive)" accent="text-amber-400" />}
        {goal.goal_id && <DetailRow k="Goal id" v={goal.goal_id} />}
      </div>

      <div className="mt-3 text-[10px] text-[var(--tt-fg-dim)] space-y-1">
        <div>
          {goal.state_source === "reported"
            ? "Status and counts are reported by the agent itself, and read fresh on every load rather than cached."
            : "Status is inferred from session breadcrumbs. This agent records no completion event, so a goal is never shown as finished."}
        </div>
        {basis === "native" && tokens != null &&
          <div>These tokens are part of the session total above, not additional to it.</div>}
        {basis === "attributed_turns" &&
          <div>Counts only the turns that ran because a stop was blocked, so this is additional work the goal caused.</div>}
        {basis === "session" &&
          <div>No per-goal boundary exists for this agent, so the session cost is the goal cost. It is not extra spend.</div>}
        {goal.evidence?.objective_recoverable === false &&
          <div>This agent records progress updates but not the objective itself, so the latest progress note is shown instead.</div>}
      </div>
    </div>
  );
}


function DelegationCard({ delegation, usage, agent, sessionId, onOpenSubagent, onShowDetails }: { delegation: TraceValue; usage?: SessionUsage | null; agent: string; sessionId: string; onOpenSubagent?: (entry: TraceValue) => void; onShowDetails?: () => void }) {
  const subagents: TraceValue[] = delegation?.subagents || [];
  const spawnCount: number = delegation?.spawn_count ?? 0;
  const children: string[] = delegation?.child_session_ids || [];
  const parentId: string | null = delegation?.parent_session_id || null;
  // Plugins are work handed to another tool (a Grok search, a Codex rescue),
  // so their pass/fail belongs here, visible when the session opens, even for
  // a session that spawned no subagents.
  const plugins = pluginUsage(usage ?? null);
  // Nothing delegated, no plugin used and not itself a child → no card, no fake zeros.
  if (spawnCount === 0 && children.length === 0 && !parentId && plugins.length === 0) return null;
  const totals = delegation?.totals;
  // Children listed in subagent entries don't need a duplicate "Child session" row.
  const inlineChildIds = new Set(subagents.map((s: TraceValue) => s.child_session_id).filter(Boolean));
  const backTo = encodeURIComponent(`/sessions/${sessionId}?agent=${agent}`);
  return (
    <div className="mb-4 bg-[var(--tt-panel)]/60 border border-[var(--tt-brand)]/30 rounded-[var(--tt-radius-lg)] p-5">
      <div className="flex items-center justify-between mb-3">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[var(--tt-brand)] flex items-center gap-2">
          <GitBranch size={12} strokeWidth={3} /> Delegated work
        </div>
        {!delegation.tokens_recorded && spawnCount > 0 && (
          <span className="text-[10px] font-mono text-[var(--tt-fg-dim)]">tokens not recorded by {agent}</span>
        )}
      </div>

      {/* Claude: full per-subagent attribution */}
      {totals && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
          <Stat label="Subagents" value={String(spawnCount)} />
          <Stat label="Delegated tokens" value={formatTokens(totals.total)} />
          <Stat label="Cache writes" value={formatTokens(totals.cache_creation)} />
          <Stat label="Delegated cost" value={formatCost(delegation.cost)} />
        </div>
      )}
      {plugins.length > 0 && <PluginPassFail plugins={plugins} onShowDetails={onShowDetails} />}
      {subagents.length > 0 && (
        <div className="max-h-64 space-y-1 overflow-y-auto overscroll-contain scrollbar-thin">
          {subagents.map((s: TraceValue, i: number) => (
            <div
              key={s.agent_id ?? s.child_session_id ?? i}
              onClick={() => onOpenSubagent?.(s)}
              role={onOpenSubagent ? "button" : undefined}
              title={onOpenSubagent ? "View this subagent's trace" : undefined}
              className={`flex items-center justify-between gap-3 text-[11px] font-mono text-[var(--tt-fg-muted)] py-1.5 px-2 rounded ${onOpenSubagent ? "cursor-pointer hover:bg-[var(--tt-sunken)] hover:text-[var(--tt-fg)]" : "hover:bg-[var(--tt-sunken)]"}`}
            >
              <span className="flex items-center gap-2 min-w-0">
                <AgentSigil
                  seed={s.description || s.phase || s.agent_id || s.child_session_id || s.agent_type || ""}
                  size={15}
                />
                {s.kind === "workflow" && (
                  <span
                    title={s.workflow_id ? `dynamic workflow ${s.workflow_id}` : "dynamic workflow"}
                    className="text-[9px] font-bold uppercase tracking-wider px-1 py-0.5 rounded bg-[var(--tt-cyan-fg)]/15 text-[var(--tt-cyan-fg)] shrink-0"
                  >wf</span>
                )}
                <Badge>{s.agent_type || s.agent_role || "subagent"}</Badge>
                <span className="truncate text-[var(--tt-fg)]">{s.description || s.phase || s.nickname || s.agent_id}</span>
                {s.status === "failed" ? (
                  <span
                    title={`All ${s.tool_calls ?? ""} tool calls in this run failed`}
                    className="text-[9px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap shrink-0 bg-[var(--tt-danger-bg)] text-[var(--tt-danger-fg)] border-[var(--tt-danger-bd)]"
                  >failed</span>
                ) : s.tool_errors > 0 ? (
                  <span title={`${s.tool_errors} of ${s.tool_calls} tool calls failed`}><UsageErrorPill n={s.tool_errors} label="tool errors" /></span>
                ) : null}
              </span>
              <span className="flex items-center gap-3 shrink-0">
                {s.model && <span className="text-[var(--tt-fg-dim)]">{s.model.replace(/-\d{8}$/, "")}</span>}
                {typeof s.duration_ms === "number" && <span className="text-[var(--tt-fg-dim)]">{(s.duration_ms / 1000).toFixed(1)}s</span>}
                {s.tokens != null && (
                  <>
                    <span>in/out {formatTokens(s.tokens?.input)}/{formatTokens(s.tokens?.output)}</span>
                    <span className="text-[var(--tt-cyan-fg)]">{formatTokens(s.tokens?.cached)} cached</span>
                  </>
                )}
                {s.cost != null && <span className="text-[var(--tt-fg)]">{formatCost(s.cost)}</span>}
                {onOpenSubagent && <span className="text-[var(--tt-brand)]">view ▸</span>}
                {s.child_session_id && (
                  <Link
                    href={`/sessions/${s.child_session_id}?agent=${agent}&from=${backTo}`}
                    onClick={(e) => e.stopPropagation()}
                    className="text-[var(--tt-brand)] hover:underline"
                  >open</Link>
                )}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Cursor: spawn count only — its transcripts carry no usage data and no descriptions */}
      {spawnCount > 0 && agent === "cursor" && (
        <div className="mt-2 text-[11px] text-[var(--tt-fg-muted)]">
          Cursor&apos;s subagent transcripts contain no token usage, so their cost can&apos;t be attributed.
        </div>
      )}

      {/* OpenCode / Hermes: linked child sessions (already counted as sessions) */}
      {(children.some((cid) => !inlineChildIds.has(cid)) || parentId) && (
        <div className="space-y-1 text-[11px] font-mono">
          {/* Same sigil as the Agents sidebar, and deliberately the same seed.
              These agents carry no description or agent_id — OpenCode-family
              stores link a child by session id alone — so the sidebar's seed
              chain falls through to child_session_id, and passing anything
              else here would draw two different marks for one child. */}
          {parentId && (
            <div className="text-[var(--tt-fg-muted)] flex items-center gap-2">
              <AgentSigil seed={parentId} size={15} />
              <span>
                Spawned by{" "}
                <Link href={`/sessions/${parentId}?agent=${agent}&from=${backTo}`} className="text-[var(--tt-brand)] hover:underline">{parentId}</Link>
              </span>
            </div>
          )}
          {children.filter((cid) => !inlineChildIds.has(cid)).map((cid) => (
            <div key={cid} className="text-[var(--tt-fg-muted)] flex items-center gap-2">
              <AgentSigil seed={cid} size={15} />
              <span className="min-w-0">
                Child session{" "}
                {onOpenSubagent ? (
                  <button onClick={() => onOpenSubagent({ child_session_id: cid })} className="text-[var(--tt-brand)] hover:underline font-mono">{cid}</button>
                ) : (
                  <Link href={`/sessions/${cid}?agent=${agent}&from=${backTo}`} className="text-[var(--tt-brand)] hover:underline">{cid}</Link>
                )}
                <span className="text-[var(--tt-fg-dim)]"> · tokens counted in its own session</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function PluginPassFail({ plugins, onShowDetails }: { plugins: ReturnType<typeof pluginUsage>; onShowDetails?: () => void }) {
  const kindLabel = { mcp: "MCP", skill: "skill", subagent: "subagent" } as const;
  return (
    <div className="mb-3 space-y-1.5">
      <div className="flex items-center justify-between text-[9px] font-semibold uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">
        <span>Plugins ({plugins.length})</span>
        {onShowDetails && (
          <button onClick={onShowDetails} className="normal-case tracking-normal text-[var(--tt-brand)] hover:underline">
            all tools used ▸
          </button>
        )}
      </div>
      {plugins.map((g) => {
        const passed = g.calls - g.failed;
        return (
          <div
            key={g.plugin}
            className={`rounded border px-2.5 py-1.5 text-[11px] font-mono ${
              g.failed ? "border-[var(--tt-danger-bd)] bg-[var(--tt-danger-bg)]/40" : "border-[var(--tt-border)] bg-[var(--tt-sunken)]/40"
            }`}
          >
            <div className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2 min-w-0">
                {g.failed ? <AlertTriangle size={12} className="text-[var(--tt-danger-fg)] shrink-0" /> : <Check size={12} className="text-[var(--tt-success-fg)] shrink-0" />}
                <span className="text-[var(--tt-fg)] font-semibold">{g.plugin}</span>
              </span>
              <span className="flex items-center gap-2 shrink-0 tabular">
                {passed > 0 && <span className="text-[var(--tt-success-fg)]">{passed} passed</span>}
                {g.failed > 0 && <span className="text-[var(--tt-danger-fg)]">{g.failed} failed</span>}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 pl-5 text-[10px] text-[var(--tt-fg-dim)]">
              {g.items.map((i) => (
                <span key={`${i.kind}:${i.name}`} className={i.failed ? "text-[var(--tt-danger-fg)]" : undefined}>
                  {kindLabel[i.kind]} {i.name} ×{i.calls}
                  {i.failed ? ` · ${i.failed === i.calls ? "all" : i.failed} failed` : ""}
                </span>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function HermesOverlayCard({ overlay }: { overlay: TraceValue }) {
  const perf = overlay?.performance;
  const journey: string[] = overlay?.model_journey || [];
  const mem = overlay?.memory_io;
  const apiCalls = overlay?.api_calls || [];
  // "not_captured" = no API-call lines survive for this session (Hermes rotates
  // agent.log). Worth saying out loud rather than rendering nothing.
  const notCaptured =
    (perf?.log_coverage ?? overlay?.log_coverage) === "not_captured";
  if (!perf && journey.length === 0 && (!mem || mem.total === 0) && !notCaptured) return null;
  return (
    <div className="mb-8 bg-[var(--tt-panel)]/60 border border-[#eab308]/30 rounded-[var(--tt-radius-lg)] p-5 group">
      <div className="flex items-center justify-between mb-3">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[#eab308] flex items-center gap-2">
          <Activity size={12} strokeWidth={3} /> Hermes performance
        </div>
        {journey.length > 1 && (
          <div className="text-[10px] font-mono text-[var(--tt-fg-muted)] flex items-center gap-1.5">
            {journey.map((m, i) => (
              <span key={i} className="flex items-center gap-1.5">
                {i > 0 && <span className="text-[var(--tt-fg-dim)]">→</span>}
                <span>{m}</span>
              </span>
            ))}
          </div>
        )}
      </div>
      {perf && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
          <Stat label="API calls" value={String(perf.api_call_count)} />
          <Stat label="Total latency" value={`${perf.total_latency_s}s`} />
          <Stat label="Avg latency" value={`${perf.avg_latency_s}s`} />
          <Stat label="Cache hit" value={perf.cache_hit_pct != null ? `${perf.cache_hit_pct}%` : "—"} />
        </div>
      )}
      {notCaptured && (
        <div className="text-[11px] text-[var(--tt-fg-dim)] mb-3 leading-snug">
          Per-call latency not captured for this session. Hermes writes API-call timings
          to a rotating log, so older sessions no longer have them.
        </div>
      )}
      {mem && mem.total > 0 && (
        <div className="text-[11px] text-[var(--tt-fg-muted)] mb-3">
          <span className="text-[var(--tt-cyan-fg)] font-semibold">Memory I/O:</span>{" "}
          {mem.add_memory > 0 && <span>+{mem.add_memory} memory </span>}
          {mem.add_user > 0 && <span>+{mem.add_user} user </span>}
          {mem.replace_memory > 0 && <span>~{mem.replace_memory} memory </span>}
          {mem.replace_user > 0 && <span>~{mem.replace_user} user </span>}
          {mem.remove_memory > 0 && <span>-{mem.remove_memory} memory </span>}
          {mem.remove_user > 0 && <span>-{mem.remove_user} user </span>}
        </div>
      )}
      {apiCalls.length > 0 && (
        <details>
          <summary className="text-[10px] font-mono text-[var(--tt-fg-dim)] cursor-pointer hover:text-[var(--tt-fg)]">per-call breakdown · {apiCalls.length} call{apiCalls.length === 1 ? "" : "s"} ▸</summary>
          <div className="mt-2 space-y-1 max-h-64 overflow-y-auto">
            {apiCalls.map((c: TraceValue, i: number) => (
              <div key={`${c.n ?? "x"}-${i}`} className="flex items-center justify-between text-[10px] font-mono text-[var(--tt-fg-muted)] py-1 px-2 hover:bg-[var(--tt-sunken)] rounded">
                <span>#{c.n} · {c.model}</span>
                <span className="flex items-center gap-3">
                  <span>in/out {c.input.toLocaleString()}/{c.output.toLocaleString()}</span>
                  <span className="text-[var(--tt-fg)]">{c.latency_s}s</span>
                  {c.cache_hit_pct != null && (
                    <span className={c.cache_hit_pct >= 80 ? "text-emerald-400" : c.cache_hit_pct >= 40 ? "text-amber-400" : "text-[var(--tt-fg-dim)]"}>
                      {c.cache_hit_pct}% cache
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function GrokForensicsCard({ forensics, cost }: { forensics: TraceValue; cost?: number }) {
  if (!forensics || forensics.error) return null;

  const summary = forensics.summary || {};
  const plan = forensics.plan_mode || {};
  const tokenProg = forensics.token_progression || [];
  const permEvents = forensics.permission_events || [];
  const counts = forensics.counts || {};
  const signals = forensics.signals || {};

  const latestTokens = tokenProg.length > 0 ? Number(tokenProg[tokenProg.length - 1].totalTokens || 0) : null;

  // Context usage
  const ctxUsed = Number(signals.context_tokens_used ?? 0);
  const ctxWindow = Number(signals.context_window_tokens ?? 0);
  const ctxPctRaw = Number(
    signals.context_window_usage_pct ??
      (ctxWindow > 0 ? (ctxUsed / ctxWindow) * 100 : 0)
  );
  const ctxPct = Math.max(0, Math.min(100, ctxPctRaw));

  // Duration formatting (e.g. "1m 49s")
  const fmtDuration = (secs: number) => {
    const s = Math.max(0, Math.round(secs));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m ${rem}s`;
  };
  // TTFT: ms or s
  const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);

  const toolsUsed: string[] = Array.isArray(signals.tools_used) ? signals.tools_used : [];

  // Metric tiles — only render those with a meaningful source value.
  const has = (k: string) => signals[k] != null && Number(signals[k]) > 0;
  type Tile = { label: string; value: string; show: boolean };
  const tiles: Tile[] = [
    { label: "Tools", value: Number(signals.tool_call_count ?? 0).toLocaleString(), show: has("tool_call_count") },
    { label: "Turns", value: Number(signals.turn_count ?? 0).toLocaleString(), show: has("turn_count") },
    { label: "Duration", value: fmtDuration(Number(signals.session_duration_seconds ?? 0)), show: has("session_duration_seconds") },
    { label: "Errors", value: Number(signals.error_count ?? 0).toLocaleString(), show: has("error_count") },
    { label: "Tool failures", value: Number(signals.tool_failure_count ?? 0).toLocaleString(), show: has("tool_failure_count") },
    { label: "Cancellations", value: Number(signals.cancellation_count ?? 0).toLocaleString(), show: has("cancellation_count") },
    { label: "Compactions", value: Number(signals.compaction_count ?? 0).toLocaleString(), show: has("compaction_count") },
    { label: "Doom-loops", value: Number(signals.doom_loop_detections ?? 0).toLocaleString(), show: has("doom_loop_detections") },
    {
      label: "Lines",
      value: `+${Number(signals.agent_lines_added ?? 0).toLocaleString()} / −${Number(signals.agent_lines_removed ?? 0).toLocaleString()}`,
      show: has("agent_lines_added") || has("agent_lines_removed"),
    },
    { label: "Files touched", value: Number(signals.agent_files_touched ?? 0).toLocaleString(), show: has("agent_files_touched") },
    { label: "Avg TTFT", value: fmtMs(Number(signals.avg_time_to_first_token_ms ?? 0)), show: has("avg_time_to_first_token_ms") },
  ];
  const visibleTiles = tiles.filter((t) => t.show);

  return (
    <div className="mb-8 bg-[var(--tt-panel)]/60 border border-zinc-600/40 rounded-[var(--tt-radius-lg)] p-5">
      <div className="flex items-center justify-between mb-3">
        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-zinc-300 flex items-center gap-2">
          <Cpu size={12} strokeWidth={3} className="text-zinc-400" /> Grok Build Forensics
        </div>
        <div className="text-[10px] font-mono text-[var(--tt-fg-muted)]">
          {summary.num_messages || 0} msgs · {counts.tools || 0} tool events
        </div>
      </div>

      {/* Summary + Git context */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4 text-[11px]">
        <div className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded p-3">
          <div className="text-[var(--tt-fg-dim)] mb-1">Session</div>
          <div className="font-medium text-[var(--tt-fg)]">{summary.generated_title || summary.session_summary || "—"}</div>
          <div className="text-[var(--tt-fg-muted)] mt-1">
            Model: <span className="font-mono">{summary.current_model_id || "grok-build"}</span>
          </div>
          {typeof cost === "number" && cost > 0 && (
            <div className="text-[var(--tt-fg-muted)] mt-0.5">
              API equiv.: <span className="font-mono text-[var(--tt-fg)]">${cost.toFixed(4)}</span>
              <span className="text-[var(--tt-fg-faint)] ml-1">· API list-price estimate</span>
            </div>
          )}
        </div>
        <div className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded p-3">
          <div className="text-[var(--tt-fg-dim)] mb-1">Git Context</div>
          <div className="font-mono text-[var(--tt-fg)] truncate">{summary.git_root_dir || "—"}</div>
          <div className="text-[var(--tt-fg-muted)] mt-0.5">
            {summary.head_branch ? <span className="text-emerald-400">{summary.head_branch}</span> : null}
            {summary.head_commit ? <span className="ml-2 text-[var(--tt-fg-faint)]">{String(summary.head_commit).slice(0, 8)}</span> : null}
          </div>
        </div>
      </div>

      {/* Context Usage — authoritative context-window pressure */}
      {ctxWindow > 0 && (
        <div className="mb-4 bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded p-3">
          <div className="flex items-center justify-between text-[11px] mb-1.5">
            <span className="text-[10px] uppercase tracking-wider text-[var(--tt-fg-dim)]">Context Usage</span>
            <span className="font-mono text-[var(--tt-fg)]">
              {ctxUsed.toLocaleString()} / {ctxWindow.toLocaleString()}
              <span className="text-zinc-400 ml-2">{ctxPct.toFixed(1)}%</span>
            </span>
          </div>
          <div className="h-1.5 w-full bg-[var(--tt-border)] rounded-full overflow-hidden">
            <div className="h-full bg-zinc-300 rounded-full" style={{ width: `${ctxPct}%` }} />
          </div>
        </div>
      )}

      {/* Signals metrics grid */}
      {visibleTiles.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-4">
          {visibleTiles.map((t) => (
            <div key={t.label} className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-2.5 py-1.5">
              <div className="text-[9px] uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">{t.label}</div>
              <div className="text-[12px] font-mono tabular text-[var(--tt-fg)] mt-0.5">{t.value}</div>
            </div>
          ))}
        </div>
      )}

      {/* Tools used — canonical names from signals */}
      {toolsUsed.length > 0 && (
        <div className="mb-4">
          <div className="text-[10px] uppercase tracking-wider text-[var(--tt-fg-dim)] mb-1.5">Tools Used</div>
          <div className="flex flex-wrap gap-1.5">
            {toolsUsed.map((t, i) => (
              <span
                key={`${t}-${i}`}
                className="text-[10px] font-mono px-2 py-0.5 rounded border border-zinc-600/40 bg-zinc-700/20 text-zinc-300"
              >
                {t}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Permission decisions — very useful forensics */}
      {permEvents.length > 0 && (
        <div className="mb-4">
          <div className="text-[10px] uppercase tracking-wider text-[var(--tt-fg-dim)] mb-1">Permission Decisions</div>
          <div className="space-y-1 text-[11px]">
            {permEvents.slice(-6).map((p: TraceValue, i: number) => (
              <div key={i} className="flex items-center gap-2 bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-2 py-1">
                <span className="font-mono text-[var(--tt-fg-muted)]">{p.tool_name}</span>
                {p.decision && (
                  <span className={p.decision === "allow" ? "text-emerald-400" : "text-amber-400"}>
                    {p.decision}
                  </span>
                )}
                {p.wait_ms != null && <span className="text-[var(--tt-fg-faint)] text-[10px]">({p.wait_ms}ms)</span>}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Context Growth (streaming samples) — NOT billed input/output */}
      {tokenProg.length > 0 && (
        <div className="mb-4">
          <div className="text-[10px] uppercase tracking-wider text-[var(--tt-fg-dim)] mb-1 flex items-center gap-2">
            Context Growth (streaming samples) <span className="text-zinc-400">({tokenProg.length})</span>
            {latestTokens != null && <span className="font-mono text-[var(--tt-fg)]">→ {latestTokens.toLocaleString()} total</span>}
          </div>
          <div className="text-[9px] text-[var(--tt-fg-faint)] mb-1.5">
            Cumulative context observed during streaming — not billed input/output tokens.
          </div>
          <div className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded p-2 max-h-28 overflow-y-auto text-[10px] font-mono">
            {tokenProg.slice(-12).map((t: TraceValue, i: number) => (
              <div key={i} className="flex justify-between py-0.5">
                <span className="text-[var(--tt-fg-muted)]">{t.updateType || "update"}</span>
                <span className="text-[var(--tt-fg)]">{Number(t.totalTokens || 0).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Plan mode + high level counts */}
      <div className="flex flex-wrap gap-3 text-[11px]">
        <div className="px-3 py-1 rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)]">
          Plan mode: <span className={plan?.state === "Active" ? "text-zinc-200 font-medium" : "text-[var(--tt-fg-muted)]"}>{plan?.state || "Inactive"}</span>
        </div>
        <div className="px-3 py-1 rounded border border-[var(--tt-border)] bg-[var(--tt-sunken)] text-[var(--tt-fg-muted)]">
          {counts.tools || 0} tool events · {counts.permissions || 0} permission prompts
        </div>
      </div>
    </div>
  );
}

function HermesChainBanner({ current, all, from }: { current: Session; all: Session[]; from?: string | null }) {
  const fromSuffix = from ? `&from=${encodeURIComponent(from)}` : "";
  // Compression-style continuation chain via parent_session_id.
  // delegate_task subagents are NOT in state.db (verified — see HERMES_INTERNALS.md §1.6).
  const parent = current.parent_session_id
    ? all.find((s) => s.id === current.parent_session_id)
    : null;
  const children = all.filter((s) => s.parent_session_id === current.id);
  if (!parent && children.length === 0) return null;
  // Chain-specific phrasing where the raw reason has one, otherwise the
  // canonical outcome label (which renders `unknown: <raw>` for anything the
  // backend has no mapping for, rather than dropping it).
  const chainRaw = (s: Session) => s.outcome_raw ?? s.end_reason ?? null;
  const chainLabel = (s: Session) => {
    const raw = chainRaw(s);
    if (raw === "compression") return "compression continuation";
    if (raw === "orphaned_compression") return "orphaned compression";
    if (raw === "branched") return "branched";
    return outcomeLabel(s.outcome, raw);
  };
  const cur = chainLabel(current);
  return (
    <div className="mb-6 bg-violet-500/5 border border-violet-500/20 rounded-[var(--tt-radius-lg)] p-3">
      <div className="text-[9px] font-black uppercase tracking-[0.2em] text-violet-300 mb-2 flex items-center gap-2">
        <GitBranch size={11} strokeWidth={3} /> Session chain
        {cur && <span className="text-[var(--tt-fg-muted)] font-normal normal-case">· {cur}</span>}
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        {parent && (
          <Link
            href={`/sessions/${parent.id}?agent=hermes${fromSuffix}`}
            className="inline-flex items-center gap-1.5 text-[11px] font-mono bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-2 py-1 hover:border-violet-500/50 hover:bg-violet-500/5 text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] transition-colors"
          >
            <ChevronLeft size={11} />
            <span className="truncate max-w-[200px]">{parent.display || parent.id}</span>
          </Link>
        )}
        <span className="text-[10px] tabular text-[var(--tt-fg-dim)] px-1">this</span>
        {children.map((c) => (
          <Link
            key={c.id}
            href={`/sessions/${c.id}?agent=hermes${fromSuffix}`}
            className="inline-flex items-center gap-1.5 text-[11px] font-mono bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded px-2 py-1 hover:border-violet-500/50 hover:bg-violet-500/5 text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] transition-colors"
          >
            <span className="truncate max-w-[200px]">{c.display || c.id}</span>
            <ChevronRight size={11} />
            {chainRaw(c) === "branched" && (
              <span className="text-[9px] text-violet-300 ml-0.5">branched</span>
            )}
          </Link>
        ))}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-[var(--tt-sunken)] border border-[var(--tt-border)] rounded-[var(--tt-radius)] px-3 py-2">
      <div className="text-[9px] uppercase tracking-[0.18em] text-[var(--tt-fg-dim)]">{label}</div>
      <div className="text-[14px] font-mono tabular text-[var(--tt-fg)]">{value}</div>
    </div>
  );
}
