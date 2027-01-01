"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Database, Loader2, RefreshCw, Settings2,
} from "lucide-react";
import { Button } from "@/components/ui";
import { cn } from "@/lib/cn";
import {
  effectiveModelName, fetchRecallCapability, fetchRecallDelta, fetchRecallIndexSummary, formatEstimate,
  formatShortDate, indexRunProcessed, startRecallIndexRun,
  type RecallCapability, type RecallDelta, type RecallIndexSummary, type RecallProjectIndex,
} from "@/lib/recall";
import { sameRecallProject } from "@/lib/recallPure";
import { CapabilityNote } from "./CapabilityNote";
import { staleSummary } from "./DeltaBanner";
import { IndexContents } from "./IndexContents";
import { IndexingTheater } from "./IndexingTheater";
import type { IndexStatus } from "./ProjectPicker";
import type { RecallSemantic } from "./SemanticControl";

export const RECALL_SETTINGS_HREF = "/settings#cat-recall";

/**
 * The selected project's meaning-search state, in one line with one next
 * action, and the project's index contents one click below it.
 */
export function ProjectIndexBar({ project, projectName, sessionCount, sem, picker, onIndexChanged, onStatus }: {
  project: string;
  projectName: string;
  sessionCount: number;
  sem: RecallSemantic;
  /** This project's row from /recall/index/projects, if it has an index. */
  picker: RecallProjectIndex | undefined;
  /** Called when a run finishes, so the picker can refresh its statuses. */
  onIndexChanged: () => void;
  /** The exact state once known, so the picker shows the same thing. */
  onStatus?: (status: IndexStatus | null) => void;
}) {
  const { settings, index: run } = sem;
  const [delta, setDelta] = useState<RecallDelta | null>(null);
  const [deltaError, setDeltaError] = useState<string | null>(null);
  const [cap, setCap] = useState<RecallCapability | null>(null);
  const [slowOk, setSlowOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState<RecallIndexSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const sset = settings?.semantic;
  const isApi = sset?.provider === "api";
  const engineReady = !!sset?.enabled && (isApi || (!!settings?.ollama.reachable && !!settings?.ollama.model_installed));

  const loadDelta = useCallback(() => {
    const ctl = new AbortController();
    fetchRecallDelta(project, ctl.signal)
      .then((d) => { if (alive.current) { setDelta(d); setDeltaError(null); } })
      .catch((e: unknown) => {
        if (!ctl.signal.aborted && alive.current) setDeltaError(e instanceof Error ? e.message : String(e));
      });
    return ctl;
  }, [project]);

  const loadSummary = useCallback(() => {
    const ctl = new AbortController();
    setSummaryError(null);
    fetchRecallIndexSummary(project, ctl.signal)
      .then((s) => { if (alive.current) setSummary(s); })
      .catch((e: unknown) => {
        if (!ctl.signal.aborted && alive.current) setSummaryError(e instanceof Error ? e.message : String(e));
      });
    return ctl;
  }, [project]);

  // The exact delta is per project (it walks the project's files), so only the selected one is checked.
  useEffect(() => {
    if (!engineReady) return;
    const ctl = loadDelta();
    fetchRecallCapability(project, ctl.signal)
      .then((c) => { if (alive.current) setCap(c); })
      .catch(() => { /* the note is advisory */ });
    return () => ctl.abort();
  }, [project, engineReady, loadDelta]);

  useEffect(() => {
    if (!open || summary) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount; state is set from the response
    const ctl = loadSummary();
    return () => ctl.abort();
  }, [open, summary, loadSummary]);

  const runHere = run?.state === "running" && sameRecallProject(run.project?.key, project, project);
  const runElsewhere = run?.state === "running" && !runHere;
  const runFailed = run?.state === "error" && sameRecallProject(run.project?.key, project, project);

  // The live view attaches to this project's run and stays after it ends, to show the result.
  const [theaterRun, setTheaterRun] = useState<string | null>(null);
  const [theaterOpen, setTheaterOpen] = useState(true);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- follow the run the server reports
    if (runHere && run?.run && run.run !== theaterRun) { setTheaterRun(run.run); setTheaterOpen(true); }
  }, [runHere, run?.run, theaterRun]);

  // A finished run changes the delta, the contents and the picker's status.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (runHere) { wasRunning.current = true; return; }
    if (!wasRunning.current) return;
    wasRunning.current = false;
    // The old delta lists work this run just did; the new one can take a while to load.
    setDelta(null);
    loadDelta();
    setSummary(null);
    onIndexChanged();
  }, [runHere, loadDelta, onIndexChanged]);

  const start = async (full: boolean) => {
    setBusy(true); setError(null);
    try {
      const r = await startRecallIndexRun(project, full);
      if (!alive.current) return;
      if (!r.started && !sameRecallProject(r.project, project, project)) {
        setError("Another project is indexing. Try again when that run finishes.");
      }
      sem.refreshIndex();
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const exact: IndexStatus | null = runHere ? "indexing"
    : runFailed || picker?.status === "interrupted" ? "interrupted"
    : delta?.state === "up_to_date" ? "indexed"
    : delta?.state === "stale" ? "update_available"
    : delta?.state === "model_changed" ? "model_changed"
    : delta?.state === "never_indexed" ? "not_indexed" : null;
  // Report only when the value changes; the callback itself may be recreated each render.
  const onStatusRef = useRef(onStatus);
  useEffect(() => { onStatusRef.current = onStatus; });
  useEffect(() => { onStatusRef.current?.(exact); }, [exact]);

  const capBlocked = cap?.status === "blocked";
  const capSlow = cap?.status === "slow" && !slowOk;
  const canIndex = engineReady && !capBlocked && !capSlow && !runElsewhere && !busy;
  const why = runElsewhere ? `${run?.project?.name ?? "Another project"} is indexing. One project indexes at a time.`
    : capBlocked ? "See the note below." : capSlow ? "Choose Index anyway in the note below." : undefined;
  const est = formatEstimate(delta?.estimate_seconds);

  // ---- the one line: icon, sentence, primary action
  let icon = <Database size={14} className="text-[var(--tt-fg-dim)] shrink-0" />;
  let line: React.ReactNode;
  let action: React.ReactNode = null;
  let warn = false;
  const sessions = `${sessionCount.toLocaleString()} ${sessionCount === 1 ? "session" : "sessions"}`;

  if (!settings) {
    line = <span className="text-[var(--tt-fg-dim)]">Checking meaning search</span>;
  } else if (!engineReady) {
    line = (
      <>
        <span className="font-medium text-[var(--tt-fg)]">Exact-word search covers all {sessions}.</span>{" "}
        {!sset?.enabled
          ? "Meaning search is off."
          : isApi ? "The embedding API is not set up." : settings.ollama.reachable ? "The embedding model is not downloaded." : "Ollama is not reachable."}
      </>
    );
    action = (
      <Link href={RECALL_SETTINGS_HREF} className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--tt-brand)] hover:underline">
        <Settings2 size={12} /> Set up meaning search
      </Link>
    );
  } else if (runHere) {
    const done = run ? indexRunProcessed(run) : 0;
    const total = run?.sessions_total ?? 0;
    icon = <Loader2 size={14} className="animate-spin text-[var(--tt-brand)] shrink-0" />;
    // The live view below carries the counts; skipped (unchanged) items are not work left to do.
    line = theaterRun ? (
      <>
        <span className="font-medium text-[var(--tt-fg)]">{picker ? `Updating ${projectName}'s index.` : `Indexing ${projectName}.`}</span>{" "}
        {picker ? "Everything already indexed stays searchable while it runs." : "Items become searchable as soon as each one is embedded."}
      </>
    ) : (
      <>
        <span className="font-medium text-[var(--tt-fg)]">Indexing {projectName}</span>
        <span className="tabular text-[var(--tt-fg-muted)]"> · {done.toLocaleString()} of {total.toLocaleString()} items</span>
      </>
    );
  } else if (runFailed || picker?.status === "interrupted") {
    warn = true;
    icon = <AlertTriangle size={14} className="shrink-0" />;
    // Every item is saved as soon as it is embedded, so Resume only embeds what is left.
    const sum = (c?: Partial<Record<string, number>>) => Object.values(c ?? {}).reduce<number>((a, n) => a + (n ?? 0), 0);
    const remaining = delta ? sum(delta.new) + sum(delta.changed) : null;
    const saved = picker?.documents ?? 0;
    const pct = remaining != null && saved + remaining > 0 ? Math.floor((saved / (saved + remaining)) * 100) : null;
    line = (
      <>
        <span className="font-medium">
          {runFailed && run?.error ? `Indexing stopped: ${run.error}` : "Indexing was interrupted"}
          {pct != null ? ` at ${pct}%` : ""}.
        </span>{" "}
        {remaining != null && (
          <span className="tabular">
            {remaining.toLocaleString()} {remaining === 1 ? "item" : "items"} left{est ? `, about ${est}` : ""}.{" "}
          </span>
        )}
        The {saved.toLocaleString()} already indexed {saved === 1 ? "is" : "are"} searchable; resuming picks up from there.
      </>
    );
    action = <Button size="sm" variant="primary" disabled={!canIndex} title={why} onClick={() => void start(false)}>Resume</Button>;
  } else if (deltaError && !delta) {
    line = <span className="text-[var(--tt-danger-fg)]">Could not check this project&apos;s index: {deltaError}</span>;
  } else if (!delta) {
    line = <span className="text-[var(--tt-fg-dim)]">Checking {projectName}&apos;s index</span>;
  } else if (delta.state === "never_indexed") {
    line = (
      <>
        <span className="font-medium text-[var(--tt-fg)]">Not indexed for meaning search.</span>{" "}
        Exact-word search already covers its {sessions}.
        {delta.new_chunks_estimate ? <span className="tabular"> Indexing embeds about {delta.new_chunks_estimate.toLocaleString()} chunks{est ? `, ${est}` : ""}.</span> : null}
      </>
    );
    action = <Button size="sm" variant="primary" disabled={!canIndex} title={why} onClick={() => void start(false)}>Index this project</Button>;
  } else if (delta.state === "model_changed") {
    warn = true;
    icon = <AlertTriangle size={14} className="shrink-0" />;
    line = <>Indexed with <span className="font-mono">{delta.lock?.model ?? "another model"}</span>. Meaning search is off for this project until it is re-indexed with {effectiveModelName(settings)}.</>;
    action = <Button size="sm" variant="primary" disabled={!canIndex} title={why} onClick={() => void start(true)}>Re-index</Button>;
  } else if (delta.state === "stale") {
    icon = <RefreshCw size={14} className="text-[var(--tt-brand)] shrink-0" />;
    line = (
      <>
        <span className="font-medium text-[var(--tt-fg)]">Indexed for meaning search.</span>{" "}
        <span className="tabular">Update available: {staleSummary(delta)}</span>
      </>
    );
    action = <Button size="sm" variant="primary" disabled={!canIndex} title={why} onClick={() => void start(false)}>Update index{est ? ` (${est})` : ""}</Button>;
  } else if (delta.state === "up_to_date") {
    icon = <CheckCircle2 size={14} className="text-[var(--tt-success-fg)] shrink-0" />;
    line = (
      <>
        <span className="font-medium text-[var(--tt-fg)]">Indexed for meaning search</span>
        <span className="text-[var(--tt-fg-muted)]"> · up to date as of {formatShortDate(delta.last_indexed_at)}{delta.lock?.model ? ` with ${delta.lock.model}` : ""}</span>
      </>
    );
  } else {
    line = <>Indexing is not available for this project right now.</>;
  }

  const hasIndex = !!picker || delta?.state === "up_to_date" || delta?.state === "stale" || delta?.state === "model_changed";
  const pct = runHere && run && run.sessions_total > 0
    ? Math.min(100, Math.round((indexRunProcessed(run) / run.sessions_total) * 100)) : 0;

  return (
    <section aria-label={`Meaning search for ${projectName}`}
      className={cn(
        "rounded-[var(--tt-radius-lg)] border",
        warn ? "border-[var(--tt-warn-bd)] bg-[var(--tt-warn-bg)] text-[var(--tt-warn-fg)]" : "border-[var(--tt-border)] bg-[var(--tt-panel)]",
      )}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2.5 text-[12.5px] text-[var(--tt-fg-muted)]" role="status">
        {icon}
        <p className="flex-1 min-w-[240px]">{line}</p>
        {action}
        {engineReady && (
          <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {hasIndex ? "View indexed content" : "See what will be indexed"}
            {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </Button>
        )}
      </div>
      {runHere && !theaterRun && (
        <div className="h-1 mx-3.5 mb-2.5 rounded-full tt-tint-2 overflow-hidden" aria-hidden>
          <div className="h-full bg-[var(--tt-brand)] transition-all" style={{ width: `${pct}%` }} />
        </div>
      )}
      {theaterRun && theaterOpen && (
        <div className="px-3.5 pb-3.5">
          <IndexingTheater
            project={project}
            enabled={engineReady}
            images={!!sset?.images}
            runId={theaterRun}
            model={effectiveModelName(settings)}
            compact
          />
          {!runHere && (
            <button type="button" onClick={() => setTheaterOpen(false)}
              className="mt-2 text-[11.5px] text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)] underline-offset-2 hover:underline">
              Hide
            </button>
          )}
        </div>
      )}
      {(error || capBlocked || capSlow) && (
        <div className="px-3.5 pb-3 space-y-2">
          {error && <p className="text-[12px] text-[var(--tt-danger-fg)]">{error}</p>}
          <CapabilityNote cap={cap} busy={busy || runHere} onIndexAnyway={() => setSlowOk(true)} />
        </div>
      )}
      {open && (
        <div className="border-t border-[var(--tt-border)] px-3.5 py-3 text-[var(--tt-fg)]">
          {summaryError ? (
            <p className="text-[12px] text-[var(--tt-danger-fg)]">Could not list this project&apos;s content: {summaryError}</p>
          ) : !summary ? (
            <p className="inline-flex items-center gap-2 text-[12px] text-[var(--tt-fg-dim)]">
              <Loader2 size={12} className="animate-spin" /> Looking through {projectName}
            </p>
          ) : (
            <IndexContents project={project} summary={summary} />
          )}
        </div>
      )}
    </section>
  );
}
