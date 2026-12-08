"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import { cn } from "@/lib/cn";
import type {
  RecallIndexProjects, RecallProject, RecallProjectIndex, RecallProjectIndexStatus,
} from "@/lib/recall";

export type IndexStatus = RecallProjectIndexStatus | "not_indexed";
type Status = IndexStatus;

/** Short label and tone for each index state. Shared with the status bar. */
export const INDEX_STATUS: Record<Status, { label: string; tone: "ok" | "warn" | "busy" | "dim" }> = {
  indexed: { label: "Indexed", tone: "ok" },
  update_available: { label: "Update available", tone: "warn" },
  model_changed: { label: "Re-index needed", tone: "warn" },
  indexing: { label: "Indexing", tone: "busy" },
  interrupted: { label: "Interrupted", tone: "warn" },
  not_indexed: { label: "Not indexed", tone: "dim" },
};

const TONE: Record<"ok" | "warn" | "busy" | "dim", string> = {
  ok: "text-[var(--tt-success-fg)] border-[color:var(--tt-success-fg)]/35",
  warn: "text-[var(--tt-warn-fg)] border-[var(--tt-warn-bd)] bg-[var(--tt-warn-bg)]",
  busy: "text-[var(--tt-brand)] border-[color:var(--tt-brand)]/40",
  dim: "text-[var(--tt-fg-dim)] border-[var(--tt-border)]",
};

export function statusOf(idx: RecallProjectIndex | undefined): Status {
  return idx?.status ?? "not_indexed";
}

export function IndexStatusPill({ status, className }: { status: Status; className?: string }) {
  const s = INDEX_STATUS[status];
  return (
    <span className={cn(
      "inline-flex shrink-0 items-center h-5 px-1.5 rounded-full border text-[10.5px] font-medium whitespace-nowrap",
      TONE[s.tone], className,
    )}>
      {s.label}
    </span>
  );
}

/** "1 of 201 projects indexed for meaning search". */
export function coverageText(index: RecallIndexProjects | null, projects: RecallProject[]): string {
  if (!index) return "";
  const keys = new Set(projects.map((p) => p.key));
  const covered = Object.keys(index.projects).filter((k) => keys.has(k)).length;
  return `${covered} of ${projects.length} ${projects.length === 1 ? "project" : "projects"} indexed for meaning search`;
}

/**
 * Searchable project picker that shows each project's index state, so the
 * selected scope and its coverage are read in one place.
 */
export function ProjectPicker({ projects, index, value, onChange, disabled, open, onOpenChange, selectedStatus }: {
  projects: RecallProject[];
  index: RecallIndexProjects | null;
  /** Project key, or "" for all projects. */
  value: string;
  onChange: (key: string) => void;
  disabled?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The selected project's exact state from its delta; wins over the cheap list status. */
  selectedStatus?: IndexStatus | null;
}) {
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const selected = projects.find((p) => p.key === value) ?? null;
  const showStatus = !!index?.semantic_enabled;
  const statusFor = (key: string): IndexStatus | null =>
    key === value && selectedStatus ? selectedStatus : index?.projects[key] ? statusOf(index.projects[key]) : null;

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setQuery("");
    inputRef.current?.focus();
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) onOpenChange(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, onOpenChange]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (p: RecallProject) => !q || p.name.toLowerCase().includes(q) || p.key.toLowerCase().includes(q);
    const indexed: RecallProject[] = [];
    const rest: RecallProject[] = [];
    for (const p of projects) {
      if (!match(p)) continue;
      (index?.projects[p.key] ? indexed : rest).push(p);
    }
    return { indexed, rest };
  }, [projects, index, query]);

  const pick = (key: string) => { onChange(key); onOpenChange(false); };

  const row = (p: RecallProject) => {
    const on = p.key === value;
    return (
      <li key={p.key}>
        <button
          type="button"
          role="option"
          aria-selected={on}
          onClick={() => pick(p.key)}
          className={cn(
            "w-full flex items-center gap-2 px-3 py-1.5 text-left text-[12.5px] hover:tt-tint-1 focus:tt-tint-1 focus:outline-none",
            on && "tt-tint-1",
          )}
          title={p.key}
        >
          <Check size={12} className={cn("shrink-0", on ? "text-[var(--tt-brand)]" : "invisible")} />
          <span className="min-w-0 flex-1 truncate text-[var(--tt-fg)]">{p.name}</span>
          <span className="shrink-0 tabular text-[11px] text-[var(--tt-fg-dim)]">{p.session_count}</span>
          {/* The group heading already says "Not indexed"; only indexed rows carry a pill. */}
          {showStatus && statusFor(p.key) && statusFor(p.key) !== "not_indexed" && <IndexStatusPill status={statusFor(p.key)!} />}
        </button>
      </li>
    );
  };

  return (
    <div ref={rootRef} className="relative sm:w-[300px] shrink-0"
      onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); onOpenChange(false); } }}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="Project"
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
        className="w-full h-9 flex items-center gap-2 px-3 rounded-[var(--tt-radius)] bg-[var(--tt-panel)] border border-[var(--tt-border)] text-[13px] text-[var(--tt-fg)] hover:border-[var(--tt-border-strong)] focus:outline-none focus:ring-1 focus:ring-[color:var(--tt-brand)]/30 disabled:opacity-60"
      >
        <span className="min-w-0 flex-1 truncate text-left">{selected ? selected.name : "All projects"}</span>
        {showStatus && selected && <IndexStatusPill status={statusFor(selected.key) ?? "not_indexed"} />}
        <ChevronDown size={14} className="shrink-0 text-[var(--tt-fg-dim)]" />
      </button>

      {open && (
        <div className="absolute z-30 mt-1 w-full sm:w-[380px] rounded-[var(--tt-radius-lg)] border border-[var(--tt-border)] bg-[var(--tt-panel)] shadow-lg">
          <div className="relative border-b border-[var(--tt-border)]">
            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--tt-fg-dim)] pointer-events-none" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find a project"
              aria-label="Find a project"
              className="w-full h-9 pl-8 pr-3 bg-transparent text-[12.5px] text-[var(--tt-fg)] placeholder:text-[var(--tt-fg-faint)] focus:outline-none"
            />
          </div>
          <ul role="listbox" aria-label="Projects" className="max-h-[360px] overflow-y-auto py-1">
            {!query && (
              <li>
                <button
                  type="button"
                  role="option"
                  aria-selected={value === ""}
                  onClick={() => pick("")}
                  className={cn(
                    "w-full flex items-center gap-2 px-3 py-1.5 text-left text-[12.5px] hover:tt-tint-1 focus:tt-tint-1 focus:outline-none",
                    value === "" && "tt-tint-1",
                  )}
                >
                  <Check size={12} className={cn("shrink-0", value === "" ? "text-[var(--tt-brand)]" : "invisible")} />
                  <span className="flex-1 text-[var(--tt-fg)]">All projects</span>
                  {showStatus && (
                    <span className="text-[11px] tabular text-[var(--tt-fg-dim)]">{coverageText(index, projects).replace(" for meaning search", "")}</span>
                  )}
                </button>
              </li>
            )}
            {showStatus && groups.indexed.length > 0 && (
              <>
                <GroupLabel>Indexed for meaning search</GroupLabel>
                {groups.indexed.map(row)}
              </>
            )}
            {groups.rest.length > 0 && (
              <>
                {showStatus && <GroupLabel>Not indexed · exact-word search only</GroupLabel>}
                {groups.rest.map(row)}
              </>
            )}
            {groups.indexed.length + groups.rest.length === 0 && (
              <li className="px-3 py-3 text-[12px] text-[var(--tt-fg-dim)]">No project matches “{query}”.</li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}

function GroupLabel({ children }: { children: React.ReactNode }) {
  return (
    <li role="presentation" className="px-3 pt-2.5 pb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--tt-fg-dim)]">
      {children}
    </li>
  );
}
