"use client";

import { useId } from "react";
import Link from "next/link";
import {
  OctagonAlert, TriangleAlert, Info, Folder, Cpu, Lightbulb, Sparkles,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { formatCost } from "@/lib/format";
import { AgentBadge } from "@/components/ui";
import {
  findingSessionHref, formatMetric, metricLabel,
  type Finding, type FindingKind, type Severity,
} from "@/lib/spendWatch";

export const SEVERITY_META: Record<Severity, {
  label: string; icon: typeof Info; chip: string; stripe: string;
}> = {
  critical: {
    label: "Critical",
    icon: OctagonAlert,
    chip: "bg-[var(--tt-danger-bg)] text-[var(--tt-danger-fg)] border-[var(--tt-danger-bd)]",
    stripe: "bg-[var(--tt-danger)]",
  },
  warn: {
    label: "Warning",
    icon: TriangleAlert,
    chip: "bg-[var(--tt-warn-bg)] text-[var(--tt-warn-fg)] border-[var(--tt-warn-bd)]",
    stripe: "bg-[var(--tt-warn)]",
  },
  info: {
    label: "Info",
    icon: Info,
    chip: "bg-[var(--tt-info-bg)] text-[var(--tt-info-fg)] border-[var(--tt-info-bd)]",
    stripe: "bg-[var(--tt-info)]",
  },
};

export const KIND_LABEL: Record<FindingKind, string> = {
  spend_spike: "Spend spike",
  runaway_session: "Runaway session",
  reasoning_waste: "Reasoning tokens",
  low_cache_hit: "Low cache hits",
  model_fit: "Cheaper model fits",
  budget_forecast: "Budget forecast",
};

export function SeverityChip({ severity }: { severity: Severity }) {
  const meta = SEVERITY_META[severity] ?? SEVERITY_META.info;
  const Icon = meta.icon;
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-semibold", meta.chip)}>
      <Icon size={12} aria-hidden />
      {meta.label}
    </span>
  );
}

const SESSIONS_SHOWN = 5;

export function FindingCard({
  finding, summarizerName,
}: {
  finding: Finding;
  /** Name of the configured summarizer, used when the finding does not name one. */
  summarizerName: string | null;
}) {
  const meta = SEVERITY_META[finding.severity] ?? SEVERITY_META.info;
  const metrics = Object.entries(finding.metrics ?? {}).filter(([, v]) => typeof v === "number");
  const { project, agent, model } = finding.scope ?? {};
  const sessions = finding.sessions ?? [];
  const explainedBy = finding.explanation_model || summarizerName;
  // Finding ids embed session ids, which can contain spaces; aria-labelledby
  // is a space-separated id list, so use a generated id instead.
  const titleId = useId();

  return (
    <article
      aria-labelledby={titleId}
      className="relative overflow-hidden rounded-[var(--tt-radius-lg)] border border-[var(--tt-border)] bg-[var(--tt-panel)] p-5 pl-6"
    >
      <span aria-hidden className={cn("absolute left-0 top-0 bottom-0 w-[3px]", meta.stripe)} />

      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <SeverityChip severity={finding.severity} />
            <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--tt-fg-dim)]">
              {KIND_LABEL[finding.kind] ?? finding.kind}
            </span>
          </div>
          <h3 id={titleId} className="text-[15px] font-semibold tracking-tight text-[var(--tt-fg)]">
            {finding.title}
          </h3>
        </div>
        {typeof finding.impact_usd === "number" && Number.isFinite(finding.impact_usd) && (
          <div className="text-right shrink-0">
            <div className="text-[11px] text-[var(--tt-fg-dim)]">Estimated impact</div>
            <div className="tabular text-[18px] font-semibold text-[var(--tt-fg)]">{formatCost(finding.impact_usd)}</div>
          </div>
        )}
      </header>

      <p className="mt-2 text-[13px] leading-relaxed text-[var(--tt-fg-muted)] max-w-[760px]">{finding.detail}</p>

      {(project || agent || model) && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5" aria-label="Scope">
          {project && (
            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--tt-border)] tt-tint-2 px-1.5 py-0.5 text-[11px] text-[var(--tt-fg-muted)] max-w-[260px]" title="Project">
              <Folder size={11} aria-hidden className="shrink-0" />
              <span className="truncate">{project}</span>
            </span>
          )}
          {agent && <AgentBadge agent={agent} />}
          {model && (
            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--tt-border)] tt-tint-2 px-1.5 py-0.5 font-mono text-[11px] text-[var(--tt-fg-muted)] max-w-[260px]" title="Model">
              <Cpu size={11} aria-hidden className="shrink-0" />
              <span className="truncate">{model}</span>
            </span>
          )}
        </div>
      )}

      {metrics.length > 0 && (
        <dl className="mt-4 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-2.5">
          {metrics.map(([k, v]) => (
            <div key={k} className="min-w-0">
              <dt className="text-[11px] text-[var(--tt-fg-dim)] truncate" title={metricLabel(k)}>{metricLabel(k)}</dt>
              <dd className="tabular text-[13px] font-medium text-[var(--tt-fg)]">{formatMetric(k, v)}</dd>
            </div>
          ))}
        </dl>
      )}

      {finding.recommendation && (
        <div className="mt-4 flex items-start gap-2 rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-sunken)] px-3 py-2.5">
          <Lightbulb size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--tt-brand)]" />
          <div className="min-w-0">
            <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--tt-fg-dim)]">Recommendation</div>
            <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--tt-fg)]">{finding.recommendation}</p>
          </div>
        </div>
      )}

      {finding.explanation && (
        <div className="mt-3 rounded-[var(--tt-radius)] border border-[var(--tt-border)] px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--tt-fg-dim)]">Explanation</span>
            {finding.explanation_source === "summarizer" && (
              <span className="inline-flex items-center gap-1 text-[11px] text-[var(--tt-fg-dim)]">
                <Sparkles size={11} aria-hidden />
                {explainedBy ? `from ${explainedBy} summarizer` : "from your summarizer"}
              </span>
            )}
          </div>
          <p className="mt-1 whitespace-pre-line text-[13px] leading-relaxed text-[var(--tt-fg-muted)]">{finding.explanation}</p>
        </div>
      )}

      {sessions.length > 0 && (
        <div className="mt-4">
          <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--tt-fg-dim)] mb-1.5">
            Sessions
          </div>
          <ul className="divide-y divide-[var(--tt-border)] rounded-[var(--tt-radius)] border border-[var(--tt-border)]">
            {sessions.slice(0, SESSIONS_SHOWN).map((s) => {
              const href = findingSessionHref(s.href, "/spend-watch");
              const label = s.title?.trim() || s.id;
              const row = (
                <>
                  <AgentBadge agent={s.agent} withLabel={false} className="shrink-0" />
                  <span className={cn("min-w-0 flex-1 truncate text-[13px]", s.title ? "text-[var(--tt-fg)]" : "font-mono text-[12px] text-[var(--tt-fg-muted)]")}>
                    {label}
                  </span>
                  <span className="tabular shrink-0 text-[12px] text-[var(--tt-fg-muted)]">{formatCost(s.cost_usd)}</span>
                </>
              );
              return (
                <li key={`${s.agent}:${s.id}`}>
                  {href ? (
                    <Link href={href} className="flex items-center gap-2 px-3 py-2 hover:tt-tint-1 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--tt-brand)]/40">
                      {row}
                    </Link>
                  ) : (
                    <div className="flex items-center gap-2 px-3 py-2">{row}</div>
                  )}
                </li>
              );
            })}
          </ul>
          {sessions.length > SESSIONS_SHOWN && (
            <p className="mt-1 text-[11px] text-[var(--tt-fg-dim)] tabular">
              {`and ${sessions.length - SESSIONS_SHOWN} more`}
            </p>
          )}
        </div>
      )}
    </article>
  );
}
