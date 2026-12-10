"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, Loader2, SlidersHorizontal, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button, Card, CardHeader, CardTitle } from "@/components/ui";
import { categoryAnchor } from "@/components/settings/categories";
import {
  MEMBER_LABEL_MAX, RANGES, WEEKDAYS, draftsEqual, putSpendWatchConfig, toDraft, validateDraft,
  type DraftField, type SettingsDraft, type SpendWatchConfig, type Weekday,
} from "@/lib/spendWatch";
import { Field, INPUT_CLASS, Segmented, SwitchRow, fieldAria } from "./controls";

const DAY_LABEL: Record<Weekday, string> = {
  mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun",
};

function GroupTitle({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--tt-fg-dim)] pt-5 pb-1 border-t border-[var(--tt-border)] first:border-t-0 first:pt-0">
      {children}
    </h3>
  );
}

/**
 * Spend Watch settings. The on/off switch saves at once (it is the opt-in);
 * everything else is staged and saved together, so the backend validates one
 * consistent set and its 422 detail can be shown inline.
 */
export function SettingsPanel({
  config, onConfig, summarizerReady,
}: {
  config: SpendWatchConfig;
  onConfig: (next: SpendWatchConfig) => void;
  /** Whether a summarizer is configured in Settings → AI trace summaries. */
  summarizerReady: boolean;
}) {
  const saved = config.settings;
  const [draft, setDraft] = useState<SettingsDraft>(() => toDraft(saved));
  const [baseline, setBaseline] = useState<SettingsDraft>(() => toDraft(saved));
  const [errors, setErrors] = useState<Partial<Record<DraftField, string>>>({});
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [toggling, setToggling] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const dirty = !draftsEqual({ ...draft, enabled: false }, { ...baseline, enabled: false });
  const set = <K extends DraftField>(key: K, value: SettingsDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => (e[key] ? { ...e, [key]: undefined } : e));
    setSavedFlash(false);
  };

  const toggleEnabled = async (next: boolean) => {
    setToggling(true);
    setToggleError(null);
    try {
      const res = await putSpendWatchConfig({ settings: { enabled: next } });
      onConfig(res);
      setDraft((d) => ({ ...d, enabled: res.settings.enabled }));
      setBaseline((b) => ({ ...b, enabled: res.settings.enabled }));
    } catch (e) {
      setToggleError(e instanceof Error ? e.message : String(e));
    } finally {
      setToggling(false);
    }
  };

  const save = async () => {
    setServerError(null);
    setSavedFlash(false);
    const result = validateDraft({ ...draft, enabled: saved.enabled });
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      // `enabled` is left out: the switch above owns it.
      const { enabled: _enabled, ...settings } = result.settings;
      void _enabled;
      const res = await putSpendWatchConfig({ settings });
      onConfig(res);
      const fresh = toDraft(res.settings);
      setDraft(fresh);
      setBaseline(fresh);
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 2500);
    } catch (e) {
      setServerError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const reset = () => {
    setDraft({ ...baseline, enabled: saved.enabled });
    setErrors({});
    setServerError(null);
  };

  const toggleDay = (day: Weekday) => {
    const has = draft.digest_days.includes(day);
    set("digest_days", WEEKDAYS.filter((d) => (d === day ? !has : draft.digest_days.includes(d))));
  };

  const num = (
    field: DraftField, label: string, unit: string,
    range: { min: number; max: number; step: number }, hint?: string,
  ) => (
    <Field id={`sw-${field}`} label={label} unit={unit} error={errors[field]} hint={hint}>
      <input
        {...fieldAria(`sw-${field}`, errors[field], !!hint)}
        type="number"
        inputMode="decimal"
        min={range.min}
        max={range.max}
        step={range.step}
        value={draft[field] as string}
        onChange={(e) => set(field, e.target.value as never)}
        className={cn(INPUT_CLASS, "tabular")}
      />
    </Field>
  );

  const errorCount = Object.values(errors).filter(Boolean).length;

  return (
    <Card padding="lg" id="spend-watch-settings" className="scroll-mt-24">
      <CardHeader>
        <div>
          <CardTitle><SlidersHorizontal size={14} className="text-[var(--tt-brand)]" /> Settings</CardTitle>
          <p className="text-[12px] text-[var(--tt-fg-dim)] mt-0.5">
            Findings are computed on this machine. No digest or alert is sent until Spend Watch is on and a channel is added.
          </p>
        </div>
      </CardHeader>

      <div className="rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-sunken)] px-4">
        <SwitchRow
          id="sw-enabled"
          label="Spend Watch"
          hint={saved.enabled
            ? "On. The digest and alerts go to your enabled channels on the schedule below."
            : "Off. No digests or alerts are sent. You can still look at findings and run a preview here."}
          checked={saved.enabled}
          onChange={toggleEnabled}
          disabled={toggling}
        >
          {toggleError && <p role="alert" className="mt-1 text-[11px] text-[var(--tt-danger-fg)]">{toggleError}</p>}
        </SwitchRow>
      </div>

      <div className="mt-5 space-y-1">
        <GroupTitle>Schedule</GroupTitle>
        <div className="grid grid-cols-1 sm:grid-cols-[160px_1fr] gap-4 py-2">
          <Field id="sw-digest_time" label="Digest time" error={errors.digest_time} hint="Local time on this machine.">
            <input
              {...fieldAria("sw-digest_time", errors.digest_time, true)}
              type="time"
              required
              value={draft.digest_time}
              onChange={(e) => set("digest_time", e.target.value)}
              className={cn(INPUT_CLASS, "tabular")}
            />
          </Field>
          <div className="min-w-0">
            <div id="sw-days-label" className="text-[12px] font-medium text-[var(--tt-fg-muted)] mb-1.5">Digest days</div>
            <div role="group" aria-labelledby="sw-days-label" className="flex flex-wrap gap-1.5">
              {WEEKDAYS.map((d) => {
                const on = draft.digest_days.includes(d);
                return (
                  <button
                    key={d}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleDay(d)}
                    className={cn(
                      "h-8 min-w-[44px] px-2.5 rounded-full border text-[12px] font-medium transition-colors",
                      on
                        ? "border-[color:var(--tt-brand)]/40 text-[var(--tt-brand)] bg-[color:var(--tt-brand-glow)]"
                        : "border-[var(--tt-border)] text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1",
                    )}
                  >
                    {DAY_LABEL[d]}
                  </button>
                );
              })}
            </div>
            {draft.digest_days.length === 0 && (
              <p className="mt-1 text-[11px] text-[var(--tt-warn-fg)]">No days selected: no daily digest is sent. Alerts still go out.</p>
            )}
          </div>
        </div>
        <SwitchRow
          id="sw-alerts_immediate"
          label="Immediate alerts"
          hint="Post critical findings as soon as they are detected, once per finding per day."
          checked={draft.alerts_immediate}
          onChange={(v) => set("alerts_immediate", v)}
        />

        <GroupTitle>Explanations</GroupTitle>
        <div className="py-2">
          <div aria-hidden className="text-[12px] font-medium text-[var(--tt-fg-muted)] mb-1.5">Digest narrative</div>
          <Segmented
            label="Digest narrative"
            value={draft.narrative}
            onChange={(v) => set("narrative", v)}
            options={[
              { value: "off", label: "Off" },
              { value: "summarizer", label: "Summarizer" },
            ]}
          />
          <p className="mt-1 text-[11px] leading-snug text-[var(--tt-fg-dim)] max-w-[560px]">
            Off: the digest opens with a plain summary built from the numbers. Summarizer: your configured summarizer model writes the opening paragraph from the findings.
          </p>
          {draft.narrative === "summarizer" && !summarizerReady && (
            <p className="mt-1 text-[11px] text-[var(--tt-warn-fg)]">
              No summarizer is set up, so the template is used.{" "}
              <Link href={`/settings#${categoryAnchor("agents")}`} className="underline underline-offset-2">Set one up in Settings</Link>
            </p>
          )}
        </div>
        <SwitchRow
          id="sw-investigate"
          label="Investigate findings"
          hint="Let the summarizer read the sessions behind a finding and explain the cause. Runs locally and uses your summarizer."
          checked={draft.investigate}
          onChange={(v) => set("investigate", v)}
        />
        <SwitchRow
          id="sw-share_explanations"
          label="Share explanations in messages"
          hint="Include those explanations in the digest and alerts."
          checked={draft.share_explanations}
          onChange={(v) => set("share_explanations", v)}
        >
          <p className="mt-1 flex items-start gap-1.5 text-[11px] text-[var(--tt-warn-fg)]">
            <TriangleAlert size={12} aria-hidden className="mt-px shrink-0" />
            Explanations can quote session content, such as prompts or code.
          </p>
        </SwitchRow>

        <GroupTitle>Message</GroupTitle>
        <div className="py-2 max-w-[420px]">
          <Field
            id="sw-member_label"
            label="Member label"
            error={errors.member_label}
            hint={`Who the messages come from, e.g. "Asha · Payments team". ${draft.member_label.length}/${MEMBER_LABEL_MAX}`}
          >
            <input
              {...fieldAria("sw-member_label", errors.member_label, true)}
              type="text"
              maxLength={MEMBER_LABEL_MAX}
              value={draft.member_label}
              placeholder="Asha · Payments team"
              onChange={(e) => set("member_label", e.target.value)}
              className={INPUT_CLASS}
            />
          </Field>
        </div>
        <SwitchRow
          id="sw-include_project_names"
          label="Include project names"
          hint="Name projects by their folder name only, never the full path. Off sends findings without project names."
          checked={draft.include_project_names}
          onChange={(v) => set("include_project_names", v)}
        />

        <GroupTitle>Detection</GroupTitle>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 py-2">
          {num("lookback_days", "Baseline lookback", "days", RANGES.lookback_days, "Days of history the baseline is built from.")}
          {num("spike_ratio", "Spend spike ratio", "×", RANGES.spike_ratio, "Flag a day that costs this many times the baseline.")}
          {num("spike_min_usd", "Spike minimum", "USD", RANGES.spike_min_usd, "Ignore spikes smaller than this.")}
          {num("runaway_session_usd", "Runaway session", "USD", RANGES.runaway_session_usd, "Flag one session that costs more than this.")}
          {num("reasoning_min_tokens", "Reasoning tokens", "tokens", RANGES.reasoning_min_tokens, "Flag sessions that spend at least this many reasoning tokens.")}
          {num("cache_hit_min_pct", "Minimum cache hit rate", "%", RANGES.cache_hit_min_pct, "Flag sessions whose cache hit rate is below this.")}
          {num("model_fit_max_output_tokens", "Cheaper model fit", "tokens", RANGES.model_fit_max_output_tokens, "Suggest a cheaper model for sessions with fewer output tokens than this.")}
        </div>
        <SwitchRow
          id="sw-budget_forecast"
          label="Budget forecast"
          hint="Warn when a budget is forecast to run out before its period ends."
          checked={draft.budget_forecast}
          onChange={(v) => set("budget_forecast", v)}
        />
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-[var(--tt-border)] pt-4">
        <Button variant="primary" size="sm" onClick={save} disabled={saving || !dirty}>
          {saving ? <Loader2 size={13} className="animate-spin" /> : savedFlash ? <Check size={13} /> : null}
          {savedFlash ? "Saved" : "Save settings"}
        </Button>
        {dirty && !saving && (
          <Button variant="ghost" size="sm" onClick={reset}>Discard changes</Button>
        )}
        {errorCount > 0 && (
          <span role="alert" className="text-[11px] text-[var(--tt-danger-fg)]">Fix the highlighted fields to save.</span>
        )}
        {serverError && (
          <span role="alert" className="text-[11px] text-[var(--tt-danger-fg)] break-words">{serverError}</span>
        )}
      </div>
    </Card>
  );
}
