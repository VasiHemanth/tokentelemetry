"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Loader2 } from "lucide-react";
import { AgentBadge, Button } from "@/components/ui";
import { cn } from "@/lib/cn";
import {
  RECALL_DOC_TYPES, fetchRecallInventory, recallSessionHref,
  type RecallDocType, type RecallIndexSummary, type RecallInventoryItem, type RecallInventoryStatus,
} from "@/lib/recall";
import { RecallImage } from "./DocumentDrawer";
import { DocTypeIcon, docTypeMeta } from "./docTypes";

const PAGE = 25;

const ITEM_STATUS: Record<RecallInventoryStatus, { label: string; hint: string; cls: string }> = {
  indexed: { label: "Indexed", hint: "Searchable by meaning.", cls: "text-[var(--tt-success-fg)] border-[color:var(--tt-success-fg)]/35" },
  pending: { label: "Next run", hint: "Found in the project; the next index run will embed it.", cls: "text-[var(--tt-brand)] border-[color:var(--tt-brand)]/40" },
  changed: { label: "Changed", hint: "Indexed, but changed since. The next run re-embeds it.", cls: "text-[var(--tt-warn-fg)] border-[var(--tt-warn-bd)] bg-[var(--tt-warn-bg)]" },
  excluded: { label: "Excluded", hint: "Not embedded with the current settings.", cls: "text-[var(--tt-fg-dim)] border-[var(--tt-border)]" },
  removed: { label: "Removed", hint: "No longer on disk. The next run drops it.", cls: "text-[var(--tt-fg-dim)] border-[var(--tt-border)]" },
  unreadable: { label: "No text", hint: "Indexed, but nothing in it could be embedded.", cls: "text-[var(--tt-fg-dim)] border-[var(--tt-border)]" },
};

function breakdown(c: RecallIndexSummary["by_type"][RecallDocType]): string {
  const parts: string[] = [];
  if (c.indexed) parts.push(`${c.indexed} indexed`);
  const next = (c.pending ?? 0) + (c.changed ?? 0);
  if (next) parts.push(`${next} next run`);
  if (c.excluded) parts.push(`${c.excluded} excluded`);
  if (c.unreadable) parts.push(`${c.unreadable} no text`);
  return parts.join(" · ");
}

/**
 * What Recall holds for one project: a count per content type, and below it the
 * items of the type you pick, with what is indexed and what the next run adds.
 */
export function IndexContents({ project, summary }: { project: string; summary: RecallIndexSummary }) {
  const types = RECALL_DOC_TYPES.filter((t) => t === "image" || (summary.by_type[t]?.total ?? 0) > 0);
  const first = types.find((t) => (summary.by_type[t]?.total ?? 0) > 0) ?? "session";
  const [kind, setKind] = useState<RecallDocType>(first);

  return (
    <div className="space-y-3">
      <div role="tablist" aria-label="Indexed content by type" className="flex flex-wrap gap-1.5">
        {types.map((t) => {
          const c = summary.by_type[t] ?? { total: 0 };
          const on = kind === t;
          return (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => setKind(t)}
              className={cn(
                "inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[var(--tt-radius)] border text-[12px] transition-colors",
                on
                  ? "border-[color:var(--tt-brand)]/45 bg-[color:var(--tt-brand-glow)] text-[var(--tt-fg)]"
                  : "border-[var(--tt-border)] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1",
              )}
            >
              <DocTypeIcon type={t} size={12} />
              <span className="tabular font-semibold">{c.total.toLocaleString()}</span>
              <span>{c.total === 1 ? (t === "mcp" ? "MCP server" : docTypeMeta(t).label.toLowerCase()) : docTypeMeta(t).plural}</span>
            </button>
          );
        })}
      </div>
      <TypeList key={`${project}:${kind}`} project={project} kind={kind} summary={summary} />
    </div>
  );
}

function TypeList({ project, kind, summary }: { project: string; kind: RecallDocType; summary: RecallIndexSummary }) {
  const counts = summary.by_type[kind] ?? { total: 0 };
  const [items, setItems] = useState<RecallInventoryItem[]>([]);
  const [next, setNext] = useState<number | null>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ctl = useRef<AbortController | null>(null);

  const load = (offset: number) => {
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    setLoading(true); setError(null);
    fetchRecallInventory(project, kind, offset, PAGE, c.signal)
      .then((page) => {
        if (c.signal.aborted) return;
        setItems((cur) => (offset === 0 ? page.items : [...cur, ...page.items]));
        setNext(page.next_offset);
      })
      .catch((e: unknown) => { if (!c.signal.aborted) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (!c.signal.aborted) setLoading(false); });
  };

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount; state is set from the response
    if (counts.total > 0) load(0);
    return () => ctl.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, kind]);

  const meta = docTypeMeta(kind);
  const sub = breakdown(counts);

  if (counts.total === 0) {
    return (
      <div className="rounded-[var(--tt-radius)] border border-dashed border-[var(--tt-border)] px-3.5 py-3 text-[12px] text-[var(--tt-fg-muted)] space-y-1">
        {kind === "image" ? <ImagesEmpty summary={summary} /> : <p>No {meta.plural} found in this project.</p>}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[12px]">
        <span className="font-semibold text-[var(--tt-fg)]">{meta.plural.charAt(0).toUpperCase() + meta.plural.slice(1)}</span>
        {sub && <span className="tabular text-[var(--tt-fg-muted)]">{sub}</span>}
      </div>
      {kind === "image" && summary.image_note && (
        <p className="text-[12px] text-[var(--tt-fg-muted)]">{summary.image_note}</p>
      )}
      {kind === "mcp" && <McpNote items={items} />}

      {kind === "image" ? (
        <ul className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
          {items.map((it) => <ImageTile key={it.doc_id} it={it} project={project} />)}
        </ul>
      ) : (
        <ul className="rounded-[var(--tt-radius-lg)] border border-[var(--tt-border)] bg-[var(--tt-panel)] divide-y divide-[var(--tt-border)]">
          {items.map((it) => <Item key={it.doc_id} it={it} />)}
        </ul>
      )}
      {loading && items.length === 0 && (
        <p className="inline-flex items-center gap-2 text-[12px] text-[var(--tt-fg-dim)]">
          <Loader2 size={12} className="animate-spin" /> Loading {meta.plural}
        </p>
      )}
      {error && (
        <p className="flex items-center gap-1.5 text-[12px] text-[var(--tt-danger-fg)]">
          <AlertTriangle size={12} /> Could not load {meta.plural}: {error}
        </p>
      )}
      {next !== null && items.length > 0 && (
        <Button size="sm" variant="ghost" disabled={loading} onClick={() => load(next)}>
          {loading ? <Loader2 size={12} className="animate-spin" /> : null}
          Show more ({items.length} of {counts.total})
        </Button>
      )}
    </div>
  );
}

function ImagesEmpty({ summary }: { summary: RecallIndexSummary }) {
  if (summary.image_note) return <p>{summary.image_note}</p>;
  if (!summary.has_index) {
    return (
      <>
        <p>No images found so far.</p>
        <p className="text-[var(--tt-fg-dim)]">
          Image files in the project would show here. Images pasted into Claude Code and Codex
          sessions are found while those sessions are indexed, so this can change after the first run.
        </p>
      </>
    );
  }
  return <p>This project has no images Recall can index.</p>;
}

/** Explains why one MCP server can be listed more than once. */
function McpNote({ items }: { items: RecallInventoryItem[] }) {
  const seen = new Map<string, Set<string>>();
  for (const it of items) {
    const s = seen.get(it.title) ?? new Set<string>();
    s.add(it.agent);
    seen.set(it.title, s);
  }
  const shared = [...seen.entries()].filter(([, a]) => a.size > 1).map(([n]) => n);
  if (!shared.length) return null;
  return (
    <p className="text-[12px] text-[var(--tt-fg-muted)]">
      {shared.join(", ")} {shared.length === 1 ? "is" : "are"} configured in more than one agent.
      Each agent&apos;s config is indexed separately, so you can tell which agent had it.
    </p>
  );
}

function Item({ it }: { it: RecallInventoryItem }) {
  const st = ITEM_STATUS[it.status];
  const title = it.title || "(untitled)";
  return (
    <li className="px-3.5 py-2.5 space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
        <AgentBadge agent={it.agent} />
        {it.type === "session" && it.session_id ? (
          <Link href={recallSessionHref(it.agent, it.session_id)} title={title}
            className="min-w-0 flex-1 basis-48 truncate text-[12.5px] font-medium text-[var(--tt-fg)] hover:text-[var(--tt-brand)]">
            {title}
          </Link>
        ) : (
          <span className="min-w-0 flex-1 basis-48 truncate text-[12.5px] font-medium text-[var(--tt-fg)]" title={title}>{title}</span>
        )}
        {it.scope && it.type !== "session" && (
          <span className="text-[11px] text-[var(--tt-fg-dim)]">{it.scope === "user" ? "user-wide" : it.scope}</span>
        )}
        {it.status === "indexed" && it.chunks > 0 && (
          <span className="tabular text-[11px] text-[var(--tt-fg-dim)]">{it.chunks.toLocaleString()} {it.chunks === 1 ? "chunk" : "chunks"}</span>
        )}
        <span title={st.hint} className={cn("inline-flex h-5 items-center px-1.5 rounded-full border text-[10.5px] font-medium", st.cls)}>
          {st.label}
        </span>
      </div>
      {it.path && it.type !== "session" && (
        <p className="font-mono text-[11px] text-[var(--tt-fg-dim)] truncate" title={it.path}>{it.path}</p>
      )}
      {it.type === "mcp" && it.preview && <EmbedPreview text={it.preview} />}
    </li>
  );
}

/** The text Recall embeds for an MCP server, clamped until expanded. */
function EmbedPreview({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 220;
  return (
    <div className="text-[11.5px] leading-relaxed text-[var(--tt-fg-muted)] rounded-[var(--tt-radius)] bg-[var(--tt-sunken)] px-2.5 py-1.5">
      <p className={cn(!open && long && "line-clamp-2")}>
        <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--tt-fg-dim)] mr-1.5">Embeds</span>
        {text}
      </p>
      {long && (
        <button type="button" onClick={() => setOpen((v) => !v)}
          className="mt-0.5 text-[11px] text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)] underline-offset-2 hover:underline">
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

/** One image: a preview when it is indexed, its name or source, and its status. */
function ImageTile({ it, project }: { it: RecallInventoryItem; project: string }) {
  const st = ITEM_STATUS[it.status];
  const name = it.path ? it.path.split("/").pop() || it.path : it.title || "(untitled)";
  return (
    <li className="rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-panel)] overflow-hidden">
      <div className="h-28 flex items-center justify-center bg-[var(--tt-sunken)]">
        {it.status === "indexed" ? (
          <RecallImage docId={it.doc_id} project={project} alt={name} className="max-h-28 max-w-full object-contain" />
        ) : (
          <span className="text-[11px] text-[var(--tt-fg-dim)]">{st.label}</span>
        )}
      </div>
      <div className="px-2 py-1.5 space-y-0.5 min-w-0">
        <p className="truncate text-[11.5px] font-medium text-[var(--tt-fg)]" title={it.path ?? it.title}>{name}</p>
        <p className="flex items-center gap-1.5 text-[10.5px] text-[var(--tt-fg-dim)] min-w-0">
          <span className={cn("inline-flex h-4 items-center px-1 rounded-full border text-[10px] shrink-0", st.cls)} title={st.hint}>{st.label}</span>
          {it.session_id ? (
            <Link href={recallSessionHref(it.agent, it.session_id)} className="truncate hover:text-[var(--tt-brand)] hover:underline underline-offset-2">
              from session
            </Link>
          ) : (
            <span className="truncate">{it.agent}</span>
          )}
        </p>
      </div>
    </li>
  );
}
