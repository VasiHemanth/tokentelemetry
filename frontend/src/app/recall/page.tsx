"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { History, Search, AlertTriangle, RotateCw, MessageSquare, SlidersHorizontal, Settings2 } from "lucide-react";
import Link from "next/link";

import { useResource } from "@/lib/api";
import { cn } from "@/lib/cn";
import {
  PageHeader, Card, Button, EmptyState, Skeleton, AgentBadge,
} from "@/components/ui";
import { AskPanel } from "@/components/recall/AskPanel";
import { useRecallSemantic, type RecallSemantic } from "@/components/recall/SemanticControl";
import { ProjectPicker, coverageText, type IndexStatus } from "@/components/recall/ProjectPicker";
import { ProjectIndexBar, RECALL_SETTINGS_HREF } from "@/components/recall/ProjectIndexBar";
import { resolveRecallProject } from "@/lib/recallPure";
import { DocHitCard } from "@/components/recall/DocHit";
import { DocumentDrawer, type OpenDoc } from "@/components/recall/DocumentDrawer";
import { DocTypeIcon, docTypeMeta } from "@/components/recall/docTypes";
import { HitGroupCard, SessionHeadLine, type HitGroup } from "@/components/recall/SessionRow";
import {
  RECALL_DEFAULT_MAX_SESSIONS, RECALL_WIDE_MAX_SESSIONS, RECALL_DOC_TYPES,
  fetchRecallSearch, queryNeedles, recallSessionsPath, localDayKey, localDayLabel,
  type RecallProjectsResponse, type RecallSessionsResponse, type RecallSearchResponse,
  type RecallSession, type RecallMode, type RecallDocType, type RecallIndexProjects,
} from "@/lib/recall";

const STORAGE_KEY = "tt-recall-project";
const ALL = "";
// Search modes in the words people use; the API values stay keyword/hybrid/semantic.
const MATCH_LABELS: Record<"keyword" | "hybrid" | "semantic", { label: string; hint: string }> = {
  keyword: { label: "Exact words", hint: "Find the words you typed. Best for file names, errors and identifiers." },
  hybrid: { label: "Words + meaning", hint: "Exact words and related meaning combined." },
  semantic: { label: "Meaning", hint: "Find related ideas even when the wording differs." },
};

function readStoredProject(): string {
  try { return window.localStorage.getItem(STORAGE_KEY) ?? ALL; } catch { return ALL; }
}
function storeProject(v: string) {
  try { window.localStorage.setItem(STORAGE_KEY, v); } catch { /* storage unavailable */ }
}

interface Submitted { q: string; maxSessions: number; nonce: number }
type Tab = "search" | "ask";

export default function RecallPage() {
  const { data: projectsData, loading: projectsLoading, error: projectsError, refetch } =
    useResource<RecallProjectsResponse>("/recall/projects");
  const projects = useMemo(() => projectsData?.projects ?? [], [projectsData]);

  const [project, setProject] = useState<string>(ALL);
  const [hydrated, setHydrated] = useState(false);
  const [agents, setAgents] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [submitted, setSubmitted] = useState<Submitted | null>(null);
  const [tab, setTab] = useState<Tab>("search");
  // Empty means "server default".
  const [mode, setMode] = useState<RecallMode | "">("");
  const [types, setTypes] = useState<RecallDocType[]>([]);
  // Project asked for in the URL (?project=), resolved once the project list has loaded.
  const [wanted, setWanted] = useState<string | null>(null);
  const sem = useRecallSemantic();
  const { data: indexData, refetch: refetchIndex } = useResource<RecallIndexProjects>("/recall/index/projects");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [exactStatus, setExactStatus] = useState<{ key: string; status: IndexStatus | null } | null>(null);
  const semEnabled = !!sem.settings?.semantic.enabled;
  const defaultMode: RecallMode = sem.settings?.semantic.default_mode ?? "keyword";
  const defaultForTypes = types.some((type) => type !== "session") ? "hybrid" : defaultMode;
  const effectiveMode: RecallMode | null = semEnabled ? (mode || defaultForTypes) : null;

  useEffect(() => {
    // Restore after mount so server and client markup match.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setProject(readStoredProject());
    try {
      const params = new URLSearchParams(window.location.search);
      const q = params.get("project");
      if (q) setWanted(q);
      if (params.get("tab") === "ask") setTab("ask");
    } catch { /* no location */ }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!wanted || projectsLoading) return;
    // A worktree path resolves to the repo that contains it.
    const parent = resolveRecallProject(projects, wanted);
    if (parent) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setProject(parent.key);
      storeProject(parent.key);
    }
    setWanted(null);
  }, [wanted, projects, projectsLoading]);

  // A stored project that no longer exists falls back to All projects.
  const selected = projects.find((p) => p.key === project) ?? null;
  const effectiveProject = selected ? selected.key : ALL;

  const agentOptions = useMemo(() => {
    const set = new Set<string>();
    (selected ? [selected] : projects).forEach((p) => p.agents.forEach((a) => set.add(a)));
    return Array.from(set).sort();
  }, [selected, projects]);
  const activeAgents = agents.filter((a) => agentOptions.includes(a));

  const pickProject = (key: string) => {
    setProject(key);
    storeProject(key);
    setAgents([]);
    setSubmitted((s) => (s ? { ...s, nonce: s.nonce + 1, maxSessions: RECALL_DEFAULT_MAX_SESSIONS } : s));
  };
  const toggleType = (t: RecallDocType) => {
    setTypes((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]));
    setSubmitted((s) => (s ? { ...s, nonce: s.nonce + 1 } : s));
  };
  const toggleAgent = (a: string) => {
    setAgents((cur) => (cur.includes(a) ? cur.filter((x) => x !== a) : [...cur, a]));
    setSubmitted((s) => (s ? { ...s, nonce: s.nonce + 1 } : s));
  };
  const submit = () => {
    const q = input.trim();
    if (!q) { setSubmitted(null); return; }
    setSubmitted({ q, maxSessions: RECALL_DEFAULT_MAX_SESSIONS, nonce: Date.now() });
  };
  const searchMore = () =>
    setSubmitted((s) => (s ? { ...s, maxSessions: RECALL_WIDE_MAX_SESSIONS, nonce: s.nonce + 1 } : s));

  const statusRef = useRef<HTMLDivElement>(null);
  const showIndexPanel = () => {
    const el = statusRef.current;
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.focus({ preventScroll: true });
  };
  const activeFilters = activeAgents.length + (semEnabled ? types.length : 0);

  const filtersButton = (agentOptions.length > 1 || (tab === "search" && semEnabled)) ? (
              <button
                type="button"
                aria-expanded={filtersOpen}
                onClick={() => setFiltersOpen((v) => !v)}
                className={cn(
                  "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[var(--tt-radius)] border text-[12px] font-medium transition-colors",
                  filtersOpen || activeFilters > 0
                    ? "border-[color:var(--tt-brand)]/40 text-[var(--tt-fg)]"
                    : "border-[var(--tt-border)] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)]",
                )}
              >
                <SlidersHorizontal size={12} /> Filters
                {activeFilters > 0 && (
                  <span className="tabular rounded-full bg-[color:var(--tt-brand-glow)] px-1.5 text-[10.5px] text-[var(--tt-brand)]">{activeFilters}</span>
                )}
              </button>
  ) : null;

  return (
    <div className={cn(
      "mx-auto w-full min-w-0 space-y-6 px-4 pt-8 pb-20 sm:px-8",
      tab === "search" && "max-w-[1100px]",
    )}>
      <PageHeader
        eyebrow="Cross-harness"
        title="Recall"
        description="Search past sessions from every connected agent as one corpus, scoped to a project."
        icon={<History size={20} strokeWidth={2.25} />}
      />

      <div role="tablist" aria-label="Recall mode" className="flex gap-1 border-b border-[var(--tt-border)]">
        {([["search", "Search", Search], ["ask", "Ask", MessageSquare]] as const).map(([id, label, Icon]) => (
          <button
            key={id}
            role="tab"
            type="button"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={cn(
              "inline-flex items-center gap-1.5 h-9 px-3 -mb-px border-b-2 text-[13px] font-medium transition-colors",
              tab === id
                ? "border-[var(--tt-brand)] text-[var(--tt-fg)]"
                : "border-transparent text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)]",
            )}
          >
            <Icon size={13} /> {label}
          </button>
        ))}
      </div>

      {projectsError ? (
        <Card>
          <EmptyState
            icon={<AlertTriangle size={20} />}
            title="Could not load projects"
            description={projectsError.message}
            action={<Button onClick={refetch}><RotateCw size={14} /> Retry</Button>}
          />
        </Card>
      ) : (
        <>
          <div className="flex flex-col sm:flex-row gap-3">
            <ProjectPicker
              projects={projects}
              index={indexData ?? null}
              value={effectiveProject}
              onChange={pickProject}
              disabled={projectsLoading || !hydrated}
              open={pickerOpen}
              onOpenChange={setPickerOpen}
              selectedStatus={exactStatus && exactStatus.key === effectiveProject ? exactStatus.status : null}
            />
            {tab === "search" && (<div className="relative flex-1">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--tt-fg-dim)] pointer-events-none" />
              <input
                type="text"
                maxLength={300}
                value={input}
                placeholder='Search past sessions, e.g. render pipeline or "exact phrase"'
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
                className="w-full h-9 pl-9 pr-3 rounded-[var(--tt-radius)] bg-[var(--tt-panel)] border border-[var(--tt-border)] text-[13px] text-[var(--tt-fg)] placeholder:text-[var(--tt-fg-faint)] hover:border-[var(--tt-border-strong)] focus:border-[color:var(--tt-brand)]/40 focus:outline-none focus:ring-1 focus:ring-[color:var(--tt-brand)]/30 transition-colors"
              />
            </div>)}
            {tab === "ask" && filtersButton}
          </div>

          {/* Second row: match mode (how the query is matched) and the filters toggle. */}
          {tab === "search" && <div className="-mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
            {tab === "search" && semEnabled && (
              <div role="radiogroup" aria-label="How results are matched"
                className="inline-flex rounded-[var(--tt-radius)] border border-[var(--tt-border)] p-0.5">
                {(["keyword", "hybrid", "semantic"] as const).map((m) => {
                  const on = effectiveMode === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      title={MATCH_LABELS[m].hint}
                      onClick={() => {
                        setMode(m);
                        setSubmitted((s) => (s ? { ...s, nonce: s.nonce + 1 } : s));
                      }}
                      className={cn(
                        "h-6 px-2.5 rounded-[calc(var(--tt-radius)-2px)] text-[11.5px] font-medium transition-colors",
                        on ? "bg-[color:var(--tt-brand-glow)] text-[var(--tt-brand)]" : "text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)]",
                      )}
                    >
                      {MATCH_LABELS[m].label}
                    </button>
                  );
                })}
              </div>
            )}
            {tab === "search" && filtersButton}
            {tab === "search" && (
              <span className="text-[11px] text-[var(--tt-fg-dim)]">
                Enter to search. Quote a phrase to require it verbatim. Secrets are redacted.
              </span>
            )}
          </div>}

          {filtersOpen && (
            <div className="space-y-2.5 rounded-[var(--tt-radius-lg)] border border-[var(--tt-border)] bg-[var(--tt-panel)] px-3.5 py-3">
              {agentOptions.length > 0 && (
                <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by agent">
                  <span className="w-12 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-dim)]">Agents</span>
                  {agentOptions.map((a) => {
                    const on = activeAgents.includes(a);
                    return (
                      <button
                        key={a}
                        type="button"
                        aria-pressed={on}
                        disabled={agentOptions.length < 2}
                        title={agentOptions.length < 2 ? undefined : on ? "Remove from filter" : "Only show this agent"}
                        onClick={() => toggleAgent(a)}
                        className={cn(
                          "rounded-full transition-opacity disabled:cursor-default",
                          activeAgents.length > 0 && !on && "opacity-45 hover:opacity-80",
                          on && "ring-1 ring-[color:var(--tt-brand)]/50 ring-offset-1 ring-offset-[var(--tt-bg)]",
                        )}
                      >
                        <AgentBadge agent={a} />
                      </button>
                    );
                  })}
                </div>
              )}
              {tab === "search" && semEnabled && (
                <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by type">
                  <span className="w-12 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-dim)]">Types</span>
                  {RECALL_DOC_TYPES.map((t) => {
                    const on = types.includes(t);
                    return (
                      <button
                        key={t}
                        type="button"
                        aria-pressed={on}
                        onClick={() => toggleType(t)}
                        className={cn(
                          "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border text-[12px] font-medium transition-colors",
                          on
                            ? "border-[color:var(--tt-brand)]/40 text-[var(--tt-brand)] bg-[color:var(--tt-brand-glow)]"
                            : "border-[var(--tt-border)] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1",
                        )}
                      >
                        <DocTypeIcon type={t} size={12} />
                        {docTypeMeta(t).label}
                      </button>
                    );
                  })}
                </div>
              )}
              {activeFilters > 0 && (
                <button type="button" onClick={() => { setAgents([]); setTypes([]); setSubmitted((s) => (s ? { ...s, nonce: s.nonce + 1 } : s)); }}
                  className="text-[11.5px] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] underline-offset-2 hover:underline">
                  Clear filters
                </button>
              )}
            </div>
          )}

          <div ref={statusRef} tabIndex={-1} className="outline-none">
            {selected ? (
              <ProjectIndexBar
                key={selected.key}
                project={selected.key}
                projectName={selected.name}
                sessionCount={selected.session_count}
                sem={sem}
                picker={indexData?.projects[selected.key]}
                onIndexChanged={refetchIndex}
                onStatus={(status) => setExactStatus({ key: selected.key, status })}
              />
            ) : (
              <AllProjectsCoverage
                ready={!projectsLoading && !!sem.settings}
                semEnabled={semEnabled}
                coverage={coverageText(indexData ?? null, projects)}
                onManage={() => setPickerOpen(true)}
              />
            )}
          </div>

          {tab === "ask" ? (
            <AskPanel project={effectiveProject} projectName={selected?.name ?? null} agents={activeAgents} />
          ) : submitted ? (
            <SearchResults
              submitted={submitted}
              project={effectiveProject}
              agents={activeAgents}
              showProject={!selected}
              onSearchMore={searchMore}
              mode={effectiveMode}
              types={semEnabled ? types : []}
              sem={sem}
              projectName={selected?.name ?? null}
              onShowIndex={showIndexPanel}
            />
          ) : (
            <Timeline
              ready={hydrated && !projectsLoading}
              project={effectiveProject}
              agents={activeAgents}
              showProject={!selected}
              hasProjects={projects.length > 0}
            />
          )}
        </>
      )}
    </div>
  );
}

function AllProjectsCoverage({ ready, semEnabled, coverage, onManage }: {
  ready: boolean; semEnabled: boolean; coverage: string; onManage: () => void;
}) {
  if (!ready) return <div className="h-11 rounded-[var(--tt-radius-lg)] tt-tint-1 animate-pulse" aria-busy />;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--tt-radius-lg)] border border-[var(--tt-border)] bg-[var(--tt-panel)] px-3.5 py-2.5 text-[12.5px] text-[var(--tt-fg-muted)]">
      <p className="flex-1 min-w-[240px]">
        <span className="font-medium text-[var(--tt-fg)]">Exact-word search covers every session.</span>{" "}
        {semEnabled
          ? <span className="tabular">{coverage}; meaning search is per project.</span>
          : "Meaning search is off."}
      </p>
      {semEnabled ? (
        <Button size="sm" variant="ghost" onClick={onManage}>Manage indexes</Button>
      ) : (
        <Link href={RECALL_SETTINGS_HREF} className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--tt-brand)] hover:underline">
          <Settings2 size={12} /> Set up meaning search
        </Link>
      )}
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="space-y-3">
      {[0, 1, 2].map((i) => <Skeleton key={i} className="h-20 w-full" />)}
    </div>
  );
}

function Timeline({ ready, project, agents, showProject, hasProjects }: {
  ready: boolean; project: string; agents: string[]; showProject: boolean; hasProjects: boolean;
}) {
  const path = ready ? recallSessionsPath(project || null, agents) : null;
  const { data, loading, error, refetch } = useResource<RecallSessionsResponse>(path);

  if (!ready || loading) return <ListSkeleton />;
  if (error) {
    return (
      <Card>
        <EmptyState
          icon={<AlertTriangle size={20} />}
          title="Could not load sessions"
          description={error.message}
          action={<Button onClick={refetch}><RotateCw size={14} /> Retry</Button>}
        />
      </Card>
    );
  }
  const sessions = data?.sessions ?? [];
  if (!sessions.length) {
    return (
      <Card>
        <EmptyState
          icon={<History size={20} />}
          title="No sessions yet"
          description={hasProjects
            ? "No sessions match this project and agent filter."
            : "Once your agents log activity, their sessions will appear here."}
        />
      </Card>
    );
  }

  const days: { key: string; label: string; items: RecallSession[] }[] = [];
  for (const s of sessions) {
    const key = localDayKey(s.last_ts) || "none";
    const last = days[days.length - 1];
    if (last && last.key === key) last.items.push(s);
    else days.push({ key, label: localDayLabel(s.last_ts), items: [s] });
  }

  return (
    <div className="space-y-5">
      <div className="text-[11px] text-[var(--tt-fg-dim)] tabular">
        Recent sessions{data ? ` (${sessions.length} of ${data.total})` : ""}
      </div>
      {days.map((d) => (
        <section key={d.key} className="space-y-2">
          <h2 className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-dim)]">{d.label}</h2>
          <div className="rounded-[var(--tt-radius-lg)] border border-[var(--tt-border)] bg-[var(--tt-panel)] divide-y divide-[var(--tt-border)]">
            {d.items.map((s) => (
              <div key={`${s.agent}:${s.id}`} className="px-4 py-3">
                <SessionHeadLine
                  s={{ agent: s.agent, id: s.id, title: s.title, model: s.model, cost: s.cost, ts: s.last_ts, project: s.project }}
                  showProject={showProject}
                />
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function SearchResults({ submitted, project, agents, showProject, onSearchMore, mode, types, sem, projectName, onShowIndex }: {
  submitted: Submitted; project: string; agents: string[]; showProject: boolean; onSearchMore: () => void;
  onShowIndex: () => void;
  mode: RecallMode | null; types: RecallDocType[]; sem: RecallSemantic; projectName: string | null;
}) {
  const [openDoc, setOpenDoc] = useState<OpenDoc | null>(null);
  const typesKey = types.join(",");
  const [state, setState] = useState<{
    loading: boolean; error: string | null; data: RecallSearchResponse | null;
  }>({ loading: true, error: null, data: null });
  const agentsKey = agents.join(",");
  const seq = useRef(0);

  useEffect(() => {
    const ctl = new AbortController();
    const mine = ++seq.current;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState((s) => ({ ...s, loading: true, error: null }));
    fetchRecallSearch(
      {
        q: submitted.q,
        project: project || null,
        agents: agentsKey ? agentsKey.split(",") : [],
        maxSessions: submitted.maxSessions,
        mode,
        types: typesKey ? (typesKey.split(",") as RecallDocType[]) : undefined,
      },
      ctl.signal,
    )
      .then((data) => { if (seq.current === mine) setState({ loading: false, error: null, data }); })
      .catch((e: unknown) => {
        if (ctl.signal.aborted || seq.current !== mine) return;
        setState({ loading: false, error: e instanceof Error ? e.message : String(e), data: null });
      });
    return () => ctl.abort();
  }, [submitted.q, submitted.maxSessions, submitted.nonce, project, agentsKey, mode, typesKey]);

  const needles = useMemo(() => queryNeedles(submitted.q), [submitted.q]);
  const { loading, error, data } = state;
  const docHits = useMemo(
    () => (data?.hits ?? []).filter((h) => h.doc_type && h.doc_type !== "session"),
    [data],
  );

  const groups = useMemo<HitGroup[]>(() => {
    if (!data) return [];
    const map = new Map<string, HitGroup>();
    for (const h of data.hits) {
      if (h.doc_type && h.doc_type !== "session") continue;
      const k = `${h.agent}:${h.id}`;
      let g = map.get(k);
      if (!g) {
        g = {
          agent: h.agent, id: h.id, title: h.title, model: h.model, cost: h.cost,
          last_ts: h.last_ts, project: h.project, hits: [],
        };
        map.set(k, g);
      }
      g.hits.push({ turn: h.turn, kind: h.kind, snippet: h.snippet, source: h.source, match: h.match });
    }
    return Array.from(map.values());
  }, [data]);

  if (error) {
    return (
      <Card>
        <EmptyState icon={<AlertTriangle size={20} />} title="Search failed" description={error} />
      </Card>
    );
  }
  if (loading && !data) return <ListSkeleton />;
  if (!data) return null;

  const cov = data.coverage;
  const incomplete = cov.sessions_skipped > 0 || cov.timed_out || cov.truncated > 0;
  const byAgent = Object.entries(data.by_agent).sort((a, b) => b[1] - a[1]);
  const unindexed = cov.semantic && cov.semantic.mode !== "keyword" ? cov.semantic.unindexed_sessions : 0;
  const canWiden = submitted.maxSessions < RECALL_WIDE_MAX_SESSIONS && cov.skipped_reason === "max_sessions";

  return (
    <div className={cn("space-y-4", loading && "opacity-60 transition-opacity")} aria-busy={loading}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--tt-fg-muted)]">
        <span className="tabular">{data.hits.length} {data.hits.length === 1 ? "hit" : "hits"}</span>
        {byAgent.length > 0 && (
          <span className="tabular text-[var(--tt-fg-dim)]">
            {byAgent.map(([a, n]) => `${a} ${n}`).join(" · ")}
          </span>
        )}
      </div>

      {incomplete && (
        <div
          role="status"
          className="flex flex-wrap items-start gap-3 rounded-[var(--tt-radius)] border border-[var(--tt-warn-bd)] bg-[var(--tt-warn-bg)] px-3 py-2.5 text-[12px] text-[var(--tt-warn-fg)]"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          <div className="flex-1 min-w-[220px] space-y-0.5">
            {cov.sessions_skipped > 0 && (
              <div className="tabular">
                Searched {cov.sessions_scanned} of {cov.candidates} sessions
                {cov.skipped_reason === "timeout" ? " before the time budget ran out" : ""}
                {canWiden ? "; narrow by project or search more." : "; narrow by project or agent."}
              </div>
            )}
            {cov.timed_out && cov.sessions_skipped === 0 && (
              <div>The search hit its time budget and may be incomplete.</div>
            )}
            {cov.truncated > 0 && (
              <div className="tabular">
                {cov.truncated} very long {cov.truncated === 1 ? "session was" : "sessions were"} searched only in its last 20,000 chunks.
              </div>
            )}
            {cov.unreadable > 0 && <div className="tabular">{cov.unreadable} could not be read.</div>}
          </div>
          {canWiden && (
            <Button size="sm" onClick={onSearchMore} disabled={loading}>
              Search more ({RECALL_WIDE_MAX_SESSIONS} sessions)
            </Button>
          )}
        </div>
      )}

      {unindexed > 0 && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-sunken)] px-3 py-2 text-[12px] text-[var(--tt-fg-muted)]">
          <span className="flex-1 min-w-[220px] tabular">
            {unindexed} of {cov.semantic!.indexed_sessions + unindexed} searched {unindexed === 1 ? "session is" : "sessions are"} not indexed and matched by keyword only.
          </span>
          {sem.index?.state !== "running" && (project ? (
            <Button size="sm" onClick={onShowIndex}>
              {`Index ${projectName ?? "this project"}`}
            </Button>
          ) : (
            // Indexes are per project; the backend has no all-projects build.
            <span className="text-[var(--tt-fg-dim)]">Select a project to index it</span>
          ))}
          {sem.index?.state === "running" && (
            <span className="tabular text-[var(--tt-fg-dim)]">Indexing {sem.index.sessions_done + sem.index.sessions_skipped}/{sem.index.sessions_total}</span>
          )}
        </div>
      )}

      {groups.length === 0 && docHits.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Search size={20} />}
            title={`No matches for "${submitted.q}"`}
            description={incomplete
              ? "Not every session was searched, so this does not mean it was never discussed."
              : "Try fewer or different words, or another project."}
          />
        </Card>
      ) : (
        <div className="space-y-3">
          {groups.map((g) => (
            <HitGroupCard key={`${g.agent}:${g.id}`} g={g} needles={needles} showProject={showProject} />
          ))}
          {docHits.map((h, i) => (
            <DocHitCard
              key={`${h.doc_id ?? h.title}-${i}`}
              hit={h}
              needles={needles}
              project={project}
              onOpen={setOpenDoc}
            />
          ))}
        </div>
      )}
      <DocumentDrawer doc={openDoc} project={project} onClose={() => setOpenDoc(null)} />
    </div>
  );
}
