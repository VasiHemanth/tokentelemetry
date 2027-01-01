"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";
import { AgentBadge } from "@/components/ui";
import { getAgent } from "@/lib/agents";
import {
  RECALL_DOC_TYPES, fetchRecallMap, streamIndexEvents,
  type IndexDocEvent, type IndexDoneEvent, type IndexErrorEvent, type IndexProgress, type IndexStartEvent,
} from "@/lib/recall";
import { DocTypeIcon, docTypeMeta } from "./docTypes";
import { TheaterEngine, type MapPoint } from "./indexingEngine";

// Live view of one index run, drawn from the real /recall/index/events stream.
// Counters come from `progress` events and are exact. Cards are sampled to a
// readable pace; every document still lands on the map. Events replayed when
// you open the page mid-run are placed without animation.

const CARD_GAP_MS = 280;
const MAX_QUIET_RETRIES = 5;
/** Events closer together than this are a replayed backlog, not live work. */
const BACKLOG_GAP_MS = 150;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = window.setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { window.clearTimeout(t); resolve(); }, { once: true });
  });
}

const fmt = (n: number | undefined) => (n ?? 0).toLocaleString();

function duration(s: number | null): string {
  if (s == null || !Number.isFinite(s) || s < 0) return "–";
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  if (m < 60) return r ? `${m} min ${r} s` : `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0" title={hint}>
      <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--tt-fg-dim)]">{label}</div>
      <div className="tabular text-[15px] font-semibold text-[var(--tt-fg)] truncate">{value}</div>
    </div>
  );
}

export function IndexingTheater({ project, enabled, images, runId, onFinished, model, compact }: {
  project: string; enabled: boolean; images: boolean;
  runId: string | null;
  onFinished?: (ok: boolean) => void;
  /** Shown under the model in the pipeline. */
  model?: string;
  /** Embedded under a status line that already names the run: no heading of its own. */
  compact?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<TheaterEngine | null>(null);
  const reducedRef = useRef(false);
  const finishedCb = useRef(onFinished);
  useEffect(() => { finishedCb.current = onFinished; }, [onFinished]);

  const [phase, setPhase] = useState<"idle" | "running" | "done" | "error">("idle");
  const [reconnecting, setReconnecting] = useState(false);
  const [start, setStart] = useState<IndexStartEvent | null>(null);
  const [progress, setProgress] = useState<IndexProgress | null>(null);
  const [done, setDone] = useState<IndexDoneEvent | null>(null);
  const [failure, setFailure] = useState<{ message: string; fix?: string } | null>(null);
  const [tip, setTip] = useState<{ left: number; top: number; p: MapPoint } | null>(null);
  const [mapCount, setMapCount] = useState(0);
  const [current, setCurrent] = useState<{ title: string; type: string; agent: string } | null>(null);
  // Document rate over a sliding window, for the time-left estimate.
  const samples = useRef<{ t: number; n: number }[]>([]);
  const [rate, setRate] = useState<number | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedRef.current = mq.matches;
    const engine = new TheaterEngine();
    engineRef.current = engine;
    engine.attach(canvas, mq.matches);
    const onMq = () => { reducedRef.current = mq.matches; engine.setReduced(mq.matches); };
    mq.addEventListener("change", onMq);
    const ro = new ResizeObserver(() => engine.resize());
    ro.observe(canvas);
    const mo = new MutationObserver(() => engine.kick(true));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
    return () => {
      mq.removeEventListener("change", onMq);
      ro.disconnect();
      mo.disconnect();
      engine.destroy();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => { engineRef.current?.setModel(model ?? ""); }, [model]);
  useEffect(() => { engineRef.current?.setLive(phase === "running"); }, [phase]);

  // Elapsed time ticks once a second while running.
  useEffect(() => {
    if (phase !== "running") return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [phase]);

  // One stream per runId. Reconnects with the last seq so a drop loses nothing.
  useEffect(() => {
    if (!runId) return;
    const engine = engineRef.current;
    if (!engine) return;
    const ctl = new AbortController();
    engine.reset();
    setPhase("running"); setStart(null); setProgress(null); setDone(null); setFailure(null);
    setReconnecting(false); setMapCount(0); setCurrent(null); setRate(null); setStartedAt(null);
    samples.current = [];
    let lastSeq = 0;
    let finished = false;
    let quiet = 0;
    let lastCard = 0;
    let lastEv = 0;
    let live = false;
    const titles = new Map<string, { title: string; agent: string }>();

    const onDoc = (ev: IndexDocEvent) => {
      if (!images && ev.doc_type === "image") return;
      titles.set(ev.doc_id, { title: ev.title, agent: ev.agent });
      if (titles.size > 400) titles.delete(titles.keys().next().value as string);
      const t = performance.now();
      if (live && !reducedRef.current && t - lastCard >= CARD_GAP_MS) {
        lastCard = t;
        const a = getAgent(ev.agent);
        engine.showCard({
          docId: ev.doc_id, type: ev.doc_type, title: ev.title,
          agentLabel: a.label.split(" ")[0], agentColor: a.hex, chunks: ev.chunks,
        });
        setCurrent({ title: ev.title, type: ev.doc_type, agent: ev.agent });
      } else {
        engine.noteDoc(ev, live);
      }
    };

    const onProgress = (ev: IndexProgress) => {
      setProgress(ev);
      setMapCount(engine.points.length);
      const t = Date.now();
      const s = samples.current;
      s.push({ t, n: ev.documents_done + (ev.documents_unreadable ?? 0) });
      while (s.length > 2 && t - s[0].t > 30000) s.shift();
      if (s.length >= 2 && s[s.length - 1].t - s[0].t > 2000) {
        setRate((s[s.length - 1].n - s[0].n) / ((s[s.length - 1].t - s[0].t) / 1000));
      }
    };

    const finish = (ok: boolean) => {
      finished = true;
      setMapCount(engine.points.length);
      setCurrent(null);
      finishedCb.current?.(ok);
    };

    // An update adds to an existing index: show what is already there as the backdrop.
    if (enabled) {
      void fetchRecallMap(project, ctl.signal)
        .then(({ points }) => { if (!ctl.signal.aborted) { engine.addExisting(points); setMapCount(engine.points.length); } })
        .catch(() => { /* the live stream still draws this run */ });
    }

    void (async () => {
      while (!ctl.signal.aborted && !finished) {
        let got = false;
        try {
          for await (const ev of streamIndexEvents(runId, lastSeq, ctl.signal)) {
            if (ctl.signal.aborted) return;
            got = true;
            setReconnecting(false);
            const t = performance.now();
            if (!live && lastEv && t - lastEv > BACKLOG_GAP_MS) live = true;
            lastEv = t;
            const terminal = ev.type === "done" || ev.type === "error";
            if (!terminal && ev.seq <= lastSeq) continue;
            lastSeq = Math.max(lastSeq, ev.seq);
            switch (ev.type) {
              case "start":
                setStart(ev);
                setStartedAt(Date.now());
                break;
              case "doc": onDoc(ev); break;
              case "vector": {
                if (!images && ev.doc_type === "image") break;
                const meta = titles.get(ev.doc_id);
                engine.addVector(ev, meta?.title ?? "", meta?.agent ?? "", live);
                break;
              }
              case "progress": onProgress(ev); break;
              case "done": setDone(ev); setPhase("done"); finish(true); break;
              case "error": setFailure(ev as IndexErrorEvent); setPhase("error"); finish(false); break;
            }
            if (finished) break;
          }
        } catch {
          if (ctl.signal.aborted) return;
        }
        if (finished || ctl.signal.aborted) break;
        live = true;
        quiet = got ? 0 : quiet + 1;
        if (quiet > MAX_QUIET_RETRIES) {
          setFailure({ message: "Lost the connection to the index run.", fix: "Reload the page to reattach, or start the run again." });
          setPhase("error");
          finish(false);
          break;
        }
        setReconnecting(true);
        await sleep(got ? 300 : 1000, ctl.signal);
      }
    })();

    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one stream per run; project and enabled are fixed for it
  }, [runId, images]);

  useEffect(() => {
    if (!enabled || (runId && phase !== "done")) return;
    const ctl = new AbortController();
    void fetchRecallMap(project, ctl.signal).then(({ points }) => {
      if (ctl.signal.aborted || !engineRef.current) return;
      engineRef.current.setMap(points);
      setMapCount(engineRef.current.points.length);
      setTip(null);
    }).catch(() => { /* retain the map from the live stream */ });
    return () => ctl.abort();
  }, [enabled, images, phase, project, runId]);

  const onMapMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const engine = engineRef.current;
    if (!engine) return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const p = engine.hitTest(x, y);
    engine.setHover(p);
    setTip(p ? { left: Math.max(4, Math.min(x + 12, r.width - 240)), top: Math.max(4, y - 40), p } : null);
  };
  const onMapLeave = () => { engineRef.current?.setHover(null); setTip(null); };

  const total = start?.totals.documents ?? 0;
  // Unreadable items are finished too: nothing more will happen to them in this run.
  const unreadable = progress?.documents_unreadable ?? 0;
  const docsDone = (progress?.documents_done ?? 0) + unreadable;
  const pct = total > 0 ? Math.min(100, (docsDone / total) * 100) : 0;
  const byType = RECALL_DOC_TYPES.filter((t) => (start?.totals.by_type?.[t] ?? 0) > 0 || (progress?.by_type?.[t] ?? 0) > 0);
  const byAgent = Object.entries(progress?.by_agent ?? {}).sort((a, b) => b[1] - a[1]);
  const saved = phase === "idle" && enabled && mapCount > 0;
  const visible = phase !== "idle" || saved;
  const elapsed = startedAt ? (now - startedAt) / 1000 : null;
  const left = rate && rate > 0 && total > docsDone ? (total - docsDone) / rate : null;
  const live = phase === "running";

  return (
    <section
      aria-label="Indexing"
      aria-busy={live}
      className={visible ? "rounded-[var(--tt-radius-lg)] border border-[var(--tt-border)] bg-[var(--tt-panel)] p-4 space-y-3.5" : "hidden"}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {live && <Loader2 size={14} className="animate-spin text-[var(--tt-brand)]" />}
        {phase === "done" && <CheckCircle2 size={14} className="text-[var(--tt-success-fg)]" />}
        {phase === "error" && <AlertTriangle size={14} className="text-[var(--tt-danger-fg)]" />}
        <h3 className={compact && phase === "running" ? "sr-only" : "text-[13px] font-semibold text-[var(--tt-fg)]"}>
          {phase === "done" && compact ? "Run finished" : phase === "done" || saved ? "Project knowledge map" : phase === "error" ? "Indexing stopped" : `Indexing${start?.project?.name ? ` ${start.project.name}` : ""}`}
        </h3>
        {reconnecting && live && <span className="text-[11px] text-[var(--tt-warn-fg)]" role="status">Reconnecting</span>}
        {total > 0 && !saved && (
          <span className="ml-auto tabular text-[12px] text-[var(--tt-fg-muted)]">
            <span className="font-semibold text-[var(--tt-fg)]">{Math.floor(pct)}%</span> · {fmt(docsDone)} of {fmt(total)} items{unreadable > 0 ? `, ${fmt(unreadable)} could not be read` : ""}
          </span>
        )}
      </div>

      {total > 0 && !saved && (
        <div className="space-y-2">
          {/* Progress stacked by type: shows what the run is made of, not only how far it is. */}
          <div className="flex h-2 w-full overflow-hidden rounded-full tt-tint-2" aria-hidden>
            {byType.map((t) => {
              const n = progress?.by_type?.[t] ?? 0;
              return n > 0 ? (
                <div key={t} className="h-full transition-[width] duration-500"
                  style={{ width: `${(n / total) * 100}%`, background: `var(${docTypeMeta(t).color})` }} />
              ) : null;
            })}
          </div>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-[var(--tt-fg-muted)]" aria-label="Items by type">
            {byType.map((t) => (
              <li key={t} className="inline-flex items-center gap-1.5 tabular">
                <DocTypeIcon type={t} size={11} />
                {docTypeMeta(t).plural}
                <span className="text-[var(--tt-fg)]">{fmt(progress?.by_type?.[t] ?? 0)}</span>
                <span className="text-[var(--tt-fg-dim)]">/ {fmt(start?.totals.by_type?.[t] ?? 0)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="relative">
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={live
            ? "Indexing: documents are split into chunks, embedded by the model, and placed on the map by meaning."
            : `Project knowledge map, ${mapCount} documents plotted. Hover a dot for its title.`}
          className={`w-full rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-sunken)] ${live ? "h-[300px] max-sm:h-[380px]" : "h-[260px]"}`}
          onMouseMove={onMapMove}
          onMouseLeave={onMapLeave}
        />
        {tip && (
          <div
            className="pointer-events-none absolute z-10 max-w-[240px] rounded-[var(--tt-radius)] border border-[var(--tt-border-strong)] bg-[var(--tt-overlay)] px-2.5 py-1.5 text-[11.5px] text-[var(--tt-fg)] shadow-md"
            style={{ left: tip.left, top: tip.top }}
          >
            <div className="flex items-center gap-1.5">
              <DocTypeIcon type={tip.p.type} size={12} />
              <span className="truncate">{tip.p.title || tip.p.docId}</span>
            </div>
            {tip.p.agent && <div className="text-[10px] text-[var(--tt-fg-dim)]">{getAgent(tip.p.agent).label} · {docTypeMeta(tip.p.type).label.toLowerCase()}</div>}
          </div>
        )}
      </div>

      {live && current && (
        <p className="flex items-center gap-1.5 min-w-0 text-[11.5px] text-[var(--tt-fg-dim)]" aria-live="off">
          <span className="shrink-0">Now reading</span>
          <DocTypeIcon type={current.type} size={11} />
          <span className="truncate text-[var(--tt-fg-muted)]">{current.title || "(untitled)"}</span>
        </p>
      )}

      {!saved && (live || phase === "done") && (
        <div className="grid gap-3 grid-cols-3 sm:grid-cols-6 border-t border-[var(--tt-border)] pt-3">
          <Stat label="Chunks embedded" value={fmt(progress?.chunks_embedded)} />
          <Stat label="Reused" value={fmt(progress?.chunks_reused)} hint="Chunks already embedded in another project or an earlier run; no model call needed." />
          <Stat label="Speed" value={`${(progress?.per_sec ?? 0).toFixed(1)}/s`} hint="Chunks embedded per second." />
          <Stat label="Elapsed" value={phase === "done" && done ? duration(done.elapsed_s) : duration(elapsed)} />
          <Stat label="Time left" value={phase === "done" ? "Done" : duration(left)} hint="From the last 30 seconds of progress." />
          <Stat label="On the map" value={fmt(mapCount)} />
        </div>
      )}

      {byAgent.length > 0 && !saved && (
        <ul className="flex flex-wrap gap-2" aria-label="Items by agent">
          {byAgent.map(([a, n]) => (
            <li key={a} className="inline-flex items-center gap-1.5 tabular text-[11px] text-[var(--tt-fg-dim)]">
              <AgentBadge agent={a} size="xs" /> {fmt(n)}
            </li>
          ))}
        </ul>
      )}

      {phase === "done" && done && (
        <p className="text-[12px] text-[var(--tt-fg-muted)] tabular" role="status">
          Indexed {fmt(progress?.documents_done)} items in {duration(done.elapsed_s)}. Each dot is one item, placed so
          similar content sits close together. Hover a dot to see what it is.
        </p>
      )}
      {phase === "error" && failure && (
        <p className="text-[12px] text-[var(--tt-danger-fg)]" role="alert">
          {failure.message}{failure.fix ? ` ${failure.fix}` : ""}
        </p>
      )}
    </section>
  );
}
