"use client";

import { useEffect, useId, useState } from "react";
import { Info, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui";
import { recallAcceleration, type RecallAcceleration, type RecallMode } from "@/lib/recall";

const SEARCH_ENGINES_DOCS = "https://tokentelemetry.com/docs/features/recall/#search-engines";

function SearchEngineHelp() {
  const tooltipId = useId();
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);

  function close() {
    setOpen(false);
    setPinned(false);
  }

  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        aria-label="About Recall search engines"
        aria-describedby={tooltipId}
        onPointerEnter={(event) => { if (event.pointerType !== "touch") setOpen(true); }}
        onPointerLeave={(event) => { if (event.pointerType !== "touch") setOpen(false); }}
        onFocus={() => setOpen(true)}
        onBlur={close}
        onClick={() => {
          if (pinned) close();
          else setPinned(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && (open || pinned)) {
            event.stopPropagation();
            close();
          }
        }}
        className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tt-brand)]"
      >
        <Info size={15} aria-hidden />
      </button>
      <span id={tooltipId} role="tooltip" hidden={!open && !pinned}
        className="absolute inset-x-0 top-full z-10 w-full max-w-[360px] space-y-2 rounded-[var(--tt-radius)] border border-[var(--tt-border-strong)] bg-[var(--tt-panel)] px-3 py-2.5 text-[12px] leading-relaxed text-[var(--tt-fg-muted)] shadow-lg">
        <span className="block"><strong className="text-[var(--tt-fg)]">Portable SQLite</strong> compares saved embeddings in Python. It works with the standard installation.</span>
        <span className="block"><strong className="text-[var(--tt-fg)]">Native SQLite</strong> uses the optional sqlite-vec extension for faster comparisons. Its index uses extra disk space, and Recall switches to Portable if Native is unavailable.</span>
      </span>
      <a href={SEARCH_ENGINES_DOCS} target="_blank" rel="noopener noreferrer"
        className="rounded text-[12px] text-[var(--tt-fg-muted)] underline underline-offset-2 hover:text-[var(--tt-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--tt-brand)]">
        How search works
      </a>
    </span>
  );
}

export function SearchPreferences({ onDefaultModeChange }: {
  onDefaultModeChange?: (mode: RecallMode) => void;
}) {
  const descriptionId = useId();
  const [status, setStatus] = useState<RecallAcceleration | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const ctl = new AbortController();
    recallAcceleration("GET", undefined, ctl.signal)
      .then(setStatus)
      .catch((err: unknown) => {
        if (!ctl.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => ctl.abort();
  }, []);

  async function update(
    method: "GET" | "PUT" | "DELETE",
    patch?: Partial<Pick<RecallAcceleration, "enabled" | "default_mode">>,
  ) {
    setBusy(true);
    setConfirmRemove(false);
    setError("");
    setMessage("");
    try {
      const next = await recallAcceleration(method, patch);
      setStatus(next);
      if (patch?.default_mode) onDefaultModeChange?.(next.default_mode);
      if (method === "DELETE") {
        setMessage(next.compacted
          ? "Acceleration index removed and storage reclaimed."
          : "Acceleration index removed. SQLite can reuse the freed space.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 rounded-[var(--tt-radius-lg)] border border-[var(--tt-border)] bg-[var(--tt-panel)] px-4 py-3">
      <div className="relative flex flex-wrap items-center gap-x-2 gap-y-2">
        <h3 className="text-[12px] font-semibold text-[var(--tt-fg)]">Search preferences</h3>
        {status && (
          <span role="status" className="rounded-full border border-[var(--tt-border)] px-2 py-0.5 text-[11px] text-[var(--tt-fg-muted)]">
            {status.engine === "native" ? "Native SQLite" : status.fallback ? "Portable fallback" : "Portable SQLite"}
          </span>
        )}
        <SearchEngineHelp />
        <Button type="button" size="sm" variant="ghost" className="ml-auto"
          aria-label="Refresh Recall search status" title="Refresh Recall search status"
          disabled={busy || (!status && !error)} onClick={() => void update("GET")}>
          <RefreshCw size={13} aria-hidden />
        </Button>
      </div>
      {!status && !error && <p className="text-[12px] text-[var(--tt-fg-muted)]">Loading search preferences…</p>}
      {status && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--tt-fg)]">
              <input type="checkbox" checked={status.enabled} aria-describedby={descriptionId}
                disabled={busy || status.overridden || (!status.available && !status.enabled)}
                onChange={(event) => void update("PUT", { enabled: event.currentTarget.checked })}
                className="accent-[var(--tt-brand)]" />
              Accelerate search
            </label>
            <label className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--tt-fg-muted)]">
              Default match mode
              <select value={status.default_mode} disabled={busy}
                onChange={(event) => void update("PUT", { default_mode: event.currentTarget.value as RecallMode })}
                className="h-8 rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-panel)] px-2 text-[12px] text-[var(--tt-fg)]">
                <option value="hybrid">Words + meaning</option>
                <option value="keyword">Exact words</option>
                <option value="semantic">Meaning</option>
              </select>
            </label>
          </div>
          <div id={descriptionId} className="space-y-1 text-[12px] text-[var(--tt-fg-muted)]">
            <p>Native search reuses your embeddings. The first whole-project search builds a local index that uses extra disk space.</p>
            {status.overridden && <p>The server launch configuration controls acceleration.</p>}
            {!status.available && (
              <p>Install native search on the server with <code className="font-mono text-[11px]">tokentelemetry recall-vec0-install</code>, then refresh this panel.</p>
            )}
            {status.fallback && status.available && <p>The last native search used the portable fallback. Recall will try native search again on the next semantic query.</p>}
          </div>
          {status.cached_projects > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tt-border)] pt-2">
              <p className="text-[12px] text-[var(--tt-fg-muted)]">
                Acceleration index cached for {status.cached_projects} {status.cached_projects === 1 ? "project" : "projects"}.
              </p>
              {!confirmRemove && (
                <Button type="button" size="sm" variant="ghost" disabled={busy || status.enabled || !status.available}
                  onClick={() => setConfirmRemove(true)}>
                  Remove acceleration index
                </Button>
              )}
              {status.enabled && <p className="text-[11px] text-[var(--tt-fg-dim)]">Turn off acceleration to remove its index.</p>}
              {confirmRemove && (
                <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Confirm index removal">
                  <p className="text-[12px] text-[var(--tt-fg-muted)]">Keep the original embeddings and remove the acceleration index?</p>
                  <Button type="button" size="sm" variant="danger" onClick={() => void update("DELETE")}>Remove index</Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmRemove(false)}>Cancel</Button>
                </div>
              )}
            </div>
          )}
        </>
      )}
      {error && <p role="alert" className="text-[12px] text-[var(--tt-danger-fg)]">{error}</p>}
      {message && <p role="status" className="text-[12px] text-[var(--tt-fg-muted)]">{message}</p>}
    </div>
  );
}
