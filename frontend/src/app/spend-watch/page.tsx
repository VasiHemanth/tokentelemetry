"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import {
  Radar, Play, Loader2, AlertTriangle, RotateCw, CircleCheck, Wallet, Activity, CalendarClock,
  TriangleAlert,
} from "lucide-react";

import { useResource } from "@/lib/api";
import { cn } from "@/lib/cn";
import { formatCost } from "@/lib/format";
import type { SummarizerConfig } from "@/lib/summarizer";
import {
  PageHeader, Card, Button, Badge, EmptyState, Skeleton, StatTile, Section,
} from "@/components/ui";
import {
  countBySeverity, getSpendWatchConfig, nextDigestAt, runSpendWatch, sortFindings,
  spendWatchFindingsPath, spendWatchHistoryPath,
  type FindingsResponse, type HistoryResponse, type RunResult, type SpendWatchConfig,
  type SpendWatchWindow,
} from "@/lib/spendWatch";
import { Segmented } from "@/components/spendwatch/controls";
import { FindingCard, SEVERITY_META } from "@/components/spendwatch/FindingCard";
import { DigestPreview } from "@/components/spendwatch/DigestPreview";
import { SettingsPanel } from "@/components/spendwatch/SettingsPanel";
import { ChannelsCard } from "@/components/spendwatch/ChannelsCard";
import { RunHistory } from "@/components/spendwatch/RunHistory";

const WINDOW_LABEL: Record<SpendWatchWindow, string> = {
  "24h": "the last 24 hours",
  "7d": "the last 7 days",
};

function formatNextDigest(d: Date, now: Date): string {
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const sameDay = d.toDateString() === now.toDateString();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (sameDay) return `today at ${time}`;
  if (d.toDateString() === tomorrow.toDateString()) return `tomorrow at ${time}`;
  return `${d.toLocaleDateString(undefined, { weekday: "short" })} at ${time}`;
}

export default function SpendWatchPage() {
  const [config, setConfig] = useState<SpendWatchConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configTick, setConfigTick] = useState(0);
  const [win, setWin] = useState<SpendWatchWindow>("24h");
  const [run, setRun] = useState<RunResult | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    let cancelled = false;
    getSpendWatchConfig()
      .then((c) => { if (!cancelled) { setConfig(c); setConfigError(null); } })
      .catch((e) => { if (!cancelled) setConfigError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [configTick]);

  // Keeps "next digest" and "last run" relative times current.
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);

  const findings = useResource<FindingsResponse>(spendWatchFindingsPath(win));
  const history = useResource<HistoryResponse>(spendWatchHistoryPath(20));
  const summarizer = useResource<SummarizerConfig>("/config/summarizer");
  const refetchHistory = history.refetch;

  const summarizerReady = !!(summarizer.data?.enabled && summarizer.data.backend);
  const summarizerName = summarizerReady ? (summarizer.data?.model || null) : null;

  // A preview run for the selected window replaces the cached findings: it is
  // newer and carries any explanations and the digest.
  const runForWindow = run && run.window === win ? run : null;
  const fresh = findings.data && findings.data.window === win ? findings.data : null;
  const shown: FindingsResponse | null = runForWindow ?? fresh;
  const sorted = useMemo(() => sortFindings(shown?.findings ?? []), [shown]);
  const counts = countBySeverity(sorted);

  const runNow = useCallback(async () => {
    setRunning(true);
    setRunError(null);
    try {
      const result = await runSpendWatch(win, false);
      setRun(result);
      refetchHistory();
    } catch (e) {
      setRunError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }, [win, refetchHistory]);

  // Saved settings (thresholds, lookback, project names) change what the
  // findings are, so the shown findings and any preview run are stale now.
  const refetchFindings = findings.refetch;
  const onSettingsSaved = useCallback((next: SpendWatchConfig) => {
    setConfig(next);
    setRun(null);
    refetchFindings();
  }, [refetchFindings]);

  const settings = config?.settings;
  const nextDigest = settings?.enabled ? nextDigestAt(settings, now) : null;
  const lastRun = history.data?.runs?.[0];
  const lastRunAt = lastRun ? new Date(lastRun.at) : null;
  const enabledChannels = config?.channels.filter((c) => c.enabled).length ?? 0;

  const scrollToSettings = () => {
    const el = document.getElementById("spend-watch-settings");
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
    (el?.querySelector("#sw-enabled") as HTMLElement | null)?.focus({ preventScroll: true });
  };

  return (
    <div className="mx-auto w-full min-w-0 max-w-[1100px] space-y-6 px-4 pt-8 pb-20 sm:px-8">
      <PageHeader
        eyebrow="Opt-in agent"
        title="Spend watch"
        description="Watches this machine's AI agent spend, explains what looks wrong, and posts a daily digest and alerts to your team's channels."
        icon={<Radar size={20} strokeWidth={2.25} />}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Segmented<SpendWatchWindow>
              label="Window"
              value={win}
              onChange={setWin}
              options={[
                { value: "24h", label: "24h", title: "Last 24 hours" },
                { value: "7d", label: "7d", title: "Last 7 days" },
              ]}
            />
            <Button variant="primary" onClick={runNow} disabled={running} title="Run the checks now and preview the digest. Nothing is sent.">
              {running ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
              Run now
            </Button>
          </div>
        }
      />

      {/* Status line */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-[var(--tt-fg-muted)]" aria-live="polite">
        {!config ? (
          configError ? null : <Skeleton className="h-5 w-64" />
        ) : settings?.enabled ? (
          <span className="inline-flex items-center gap-2">
            <Badge variant="success" size="sm">On</Badge>
            <span className="tabular">
              {nextDigest ? `Next digest ${formatNextDigest(nextDigest, now)}` : "No digest days selected"}
            </span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-2">
            <Badge variant="neutral" size="sm">Off</Badge>
            <span>No digests or alerts are sent while Spend Watch is off.</span>
          </span>
        )}
        <span className="inline-flex items-center gap-1.5 tabular text-[var(--tt-fg-dim)]">
          <CalendarClock size={13} aria-hidden />
          {lastRunAt && !Number.isNaN(lastRunAt.getTime())
            ? `Last run ${formatDistanceToNow(lastRunAt, { addSuffix: true })}`
            : history.loading ? "Last run …" : "No runs yet"}
        </span>
      </div>

      {runError && (
        <div role="alert" className="flex items-start gap-2 rounded-[var(--tt-radius)] border border-[var(--tt-danger-bd)] bg-[var(--tt-danger-bg)] px-3 py-2.5 text-[12px] text-[var(--tt-danger-fg)]">
          <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0" />
          <span className="break-words">{`Run failed: ${runError}`}</span>
        </div>
      )}

      {configError && !config && (
        <Card>
          <EmptyState
            icon={<AlertTriangle size={20} />}
            title="Could not load Spend Watch settings"
            description={configError}
            action={<Button onClick={() => setConfigTick((t) => t + 1)}><RotateCw size={14} /> Retry</Button>}
          />
        </Card>
      )}

      {/* First run: explain the feature and that it is off. */}
      {config && !config.settings.enabled && (
        <Card tone="sunken" padding="lg">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-2">
              <h2 className="text-[15px] font-semibold text-[var(--tt-fg)]">Spend Watch is off</h2>
              <p className="text-[13px] leading-relaxed text-[var(--tt-fg-muted)] max-w-[680px]">
                Spend Watch checks your agents&apos; spend for spikes, runaway sessions, wasted reasoning tokens, low cache hit rates, sessions a cheaper model could handle, and budgets that are about to run out. It explains each problem in plain language and posts a daily digest and immediate alerts to Slack, Microsoft Teams or a webhook.
              </p>
              <p className="text-[13px] leading-relaxed text-[var(--tt-fg-muted)] max-w-[680px]">
                The findings below are computed on this machine. No digest or alert is sent until you turn Spend Watch on and add a channel.
              </p>
            </div>
            <Button onClick={scrollToSettings} className="shrink-0">Set up Spend Watch</Button>
          </div>
        </Card>
      )}

      {config?.settings.enabled && enabledChannels === 0 && (
        <div role="status" className="flex items-start gap-2 rounded-[var(--tt-radius)] border border-[var(--tt-warn-bd)] bg-[var(--tt-warn-bg)] px-3 py-2.5 text-[12px] text-[var(--tt-warn-fg)]">
          <TriangleAlert size={14} aria-hidden className="mt-0.5 shrink-0" />
          <span>Spend Watch is on, but no channel is enabled, so nothing is sent. Add or enable a channel below.</span>
        </div>
      )}

      {/* Totals */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {shown ? (
          <>
            <StatTile
              label="Spend"
              value={formatCost(shown.totals.spend_usd)}
              hint={`In ${WINDOW_LABEL[win]}`}
              icon={<Wallet size={14} />}
            />
            <StatTile
              label="Sessions"
              value={shown.totals.sessions.toLocaleString()}
              hint={`In ${WINDOW_LABEL[win]}`}
              icon={<Activity size={14} />}
            />
            <StatTile
              label="Baseline daily spend"
              value={formatCost(shown.totals.baseline_daily_usd)}
              hint={settings ? `Median per day over the ${settings.lookback_days} days before the window` : "Median per day"}
              icon={<CalendarClock size={14} />}
            />
          </>
        ) : (
          [0, 1, 2].map((i) => <Skeleton key={i} className="h-[110px] w-full" />)
        )}
      </div>

      {/* Findings */}
      <Section
        title="Findings"
        description={shown
          ? (
            <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 tabular">
              {(["critical", "warn", "info"] as const).map((s) => {
                const Icon = SEVERITY_META[s].icon;
                return (
                  <span key={s} className="inline-flex items-center gap-1">
                    <Icon size={12} aria-hidden />
                    {`${counts[s]} ${SEVERITY_META[s].label.toLowerCase()}`}
                  </span>
                );
              })}
              <span className="text-[var(--tt-fg-dim)]">
                {`Checked ${new Date(shown.generated_at).toLocaleString()}`}
                {runForWindow ? " · from Run now" : ""}
              </span>
            </span>
          )
          : undefined}
      >
        {findings.error && !shown ? (
          <Card>
            <EmptyState
              icon={<AlertTriangle size={20} />}
              title="Could not load findings"
              description={findings.error.message}
              action={<Button onClick={findings.refetch}><RotateCw size={14} /> Retry</Button>}
            />
          </Card>
        ) : !shown ? (
          <div className="space-y-3">
            {[0, 1].map((i) => <Skeleton key={i} className="h-40 w-full" />)}
          </div>
        ) : sorted.length === 0 ? (
          <Card>
            <EmptyState
              icon={<CircleCheck size={20} />}
              title={`No problems found in ${WINDOW_LABEL[win]}`}
              description="Spend Watch looked for spend spikes, runaway sessions, wasted reasoning tokens, low cache hit rates, sessions a cheaper model could handle, and budgets forecast to run out."
            />
          </Card>
        ) : (
          <div className={cn("space-y-3", running && "opacity-60 transition-opacity")} aria-busy={running}>
            {sorted.map((f) => (
              <FindingCard key={f.id} finding={f} summarizerName={summarizerName} />
            ))}
          </div>
        )}
      </Section>

      <DigestPreview
        digest={runForWindow?.digest ?? null}
        summarizerName={summarizerName}
        generatedAt={runForWindow?.generated_at ?? null}
      />

      {config && (
        <>
          <SettingsPanel config={config} onConfig={onSettingsSaved} summarizerReady={summarizerReady} />
          <ChannelsCard config={config} onConfig={setConfig} />
        </>
      )}

      <RunHistory
        runs={history.data?.runs ?? []}
        channels={config?.channels ?? []}
        loading={history.loading}
        error={history.error}
      />
    </div>
  );
}
