// Pure helpers and types for the Spend Watch UI. No imports, so node tests can
// load this file. The API client lives in ./spendWatch.ts.
//
// Types mirror the backend contract for /spend-watch/* exactly.

export type SpendWatchWindow = "24h" | "7d";
export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
export type NarrativeMode = "off" | "summarizer";
export type ChannelKind = "slack" | "teams" | "webhook";
export type Severity = "info" | "warn" | "critical";
export type FindingKind =
  | "spend_spike"
  | "runaway_session"
  | "reasoning_waste"
  | "low_cache_hit"
  | "model_fit"
  | "budget_forecast";
export type RunTrigger = "schedule" | "manual" | "alert";

export interface SpendWatchThresholds {
  spike_ratio: number;
  spike_min_usd: number;
  runaway_session_usd: number;
  reasoning_min_tokens: number;
  cache_hit_min: number;
  model_fit_max_output_tokens: number;
  budget_forecast: boolean;
}

export interface SpendWatchSettings {
  enabled: boolean;
  digest_time: string;
  digest_days: Weekday[];
  alerts_immediate: boolean;
  narrative: NarrativeMode;
  investigate: boolean;
  share_explanations: boolean;
  member_label: string;
  include_project_names: boolean;
  lookback_days: number;
  thresholds: SpendWatchThresholds;
}

/** What PUT accepts. `url`/`secret` omitted on an existing id keeps the stored value. */
export interface ChannelIn {
  id?: string;
  kind: ChannelKind;
  name: string;
  url?: string;
  secret?: string;
  enabled: boolean;
}

/** What the backend returns: the URL is masked and the secret never comes back. */
export interface ChannelOut {
  id: string;
  kind: ChannelKind;
  name: string;
  url_masked: string;
  has_secret: boolean;
  enabled: boolean;
}

export interface SpendWatchConfig {
  settings: SpendWatchSettings;
  channels: ChannelOut[];
}

export interface SettingsPatch {
  settings?: Partial<SpendWatchSettings>;
  channels?: ChannelIn[];
}

export interface FindingSession {
  agent: string;
  id: string;
  title: string | null;
  cost_usd: number;
  href: string;
}

export interface Finding {
  id: string;
  kind: FindingKind;
  severity: Severity;
  title: string;
  detail: string;
  scope: { project?: string; agent?: string; model?: string };
  metrics: Record<string, number>;
  sessions: FindingSession[];
  recommendation: string;
  impact_usd: number | null;
  explanation: string | null;
  explanation_source: "summarizer" | null;
  /** Not in the contract; shown when a backend sends it. */
  explanation_model?: string | null;
}

export interface Totals {
  spend_usd: number;
  sessions: number;
  baseline_daily_usd: number;
}

export interface Digest {
  title: string;
  narrative: string | null;
  narrative_source: "summarizer" | "template";
  text: string;
  /** Not in the contract; shown when a backend sends it. */
  narrative_model?: string | null;
}

export interface Delivery {
  channel_id: string;
  ok: boolean;
  error: string | null;
}

export interface FindingsResponse {
  generated_at: string;
  window: string;
  findings: Finding[];
  totals: Totals;
}

export interface RunResult extends FindingsResponse {
  run_id: string;
  digest: Digest;
  delivered: Delivery[];
}

export interface RunRecord {
  run_id: string;
  at: string;
  trigger: RunTrigger;
  window: string;
  findings_count: number;
  delivered: Delivery[];
}

export interface HistoryResponse {
  runs: RunRecord[];
}

export interface ChannelTestResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

// ---- Constants ---------------------------------------------------------------

export const WEEKDAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
export const MAX_CHANNELS = 10;
export const MEMBER_LABEL_MAX = 80;
export const CHANNEL_NAME_MAX = 60;
export const CHANNEL_URL_MAX = 2048;
export const CHANNEL_SECRET_MAX = 256;

/** Inclusive input ranges, copied from backend/spend_watch/config.py
 *  (_THRESHOLD_RULES and lookback_days). The backend stays the authority. */
export const RANGES = {
  lookback_days: { min: 7, max: 60, step: 1 },
  spike_ratio: { min: 1.1, max: 100, step: 0.1 },
  spike_min_usd: { min: 0, max: 1_000_000, step: 1 },
  runaway_session_usd: { min: 0.01, max: 1_000_000, step: 0.5 },
  reasoning_min_tokens: { min: 1, max: 100_000_000, step: 100 },
  /** Shown to people as a percentage; stored as a 0..1 fraction. */
  cache_hit_min_pct: { min: 0, max: 100, step: 1 },
  model_fit_max_output_tokens: { min: 1, max: 10_000_000, step: 100 },
} as const;

export const DEFAULT_SETTINGS: SpendWatchSettings = {
  enabled: false,
  digest_time: "09:00",
  digest_days: ["mon", "tue", "wed", "thu", "fri"],
  alerts_immediate: true,
  narrative: "off",
  investigate: false,
  share_explanations: false,
  member_label: "",
  include_project_names: true,
  lookback_days: 14,
  thresholds: {
    spike_ratio: 2.0,
    spike_min_usd: 5.0,
    runaway_session_usd: 10.0,
    reasoning_min_tokens: 5000,
    cache_hit_min: 0.3,
    model_fit_max_output_tokens: 2000,
    budget_forecast: true,
  },
};

// ---- Findings ----------------------------------------------------------------

const SEVERITY_RANK: Record<Severity, number> = { critical: 0, warn: 1, info: 2 };

export function severityRank(s: string): number {
  return s in SEVERITY_RANK ? SEVERITY_RANK[s as Severity] : 3;
}

/** Severity first (critical, warn, info), then estimated impact (largest first,
 *  unknown impact last), then title so the order is stable. Does not mutate. */
export function sortFindings<T extends Pick<Finding, "severity" | "impact_usd" | "title">>(findings: T[]): T[] {
  return [...findings].sort((a, b) => {
    const s = severityRank(a.severity) - severityRank(b.severity);
    if (s !== 0) return s;
    const ai = typeof a.impact_usd === "number" && Number.isFinite(a.impact_usd) ? a.impact_usd : null;
    const bi = typeof b.impact_usd === "number" && Number.isFinite(b.impact_usd) ? b.impact_usd : null;
    if (ai !== bi) {
      if (ai === null) return 1;
      if (bi === null) return -1;
      if (bi !== ai) return bi - ai;
    }
    return a.title.localeCompare(b.title);
  });
}

export function countBySeverity(findings: Pick<Finding, "severity">[]): Record<Severity, number> {
  const out: Record<Severity, number> = { critical: 0, warn: 0, info: 0 };
  for (const f of findings) if (f.severity in out) out[f.severity] += 1;
  return out;
}

/** "cache_hit_rate" -> "Cache hit rate"; "window_spend_usd" -> "Window spend"
 *  (the formatted value already carries the unit). */
export function metricLabel(key: string): string {
  const words = key.replace(/_(usd|pct|percent)$/i, "").replace(/_/g, " ").trim();
  if (!words) return key;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Format a metric by the unit its key implies. Keys are backend-chosen, so this
 *  only recognises the conventions the detectors use (`*_usd`, `*cache_hit*`,
 *  `*fraction*`, `ratio*`, `days*`) and otherwise prints a plain number. */
export function formatMetric(key: string, value: number): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const k = key.toLowerCase();
  if (k.endsWith("_usd")) {
    const abs = Math.abs(value);
    if (abs > 0 && abs < 0.01) return `$${value.toFixed(4)}`;
    return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (k.endsWith("_pct") || k.endsWith("_percent")) return `${trimNumber(value, 1)}%`;
  if ((k.includes("cache_hit") || k.includes("fraction")) && value >= 0 && value <= 1) {
    // Fractions in 0..1 read better as percentages.
    return `${trimNumber(value * 100, 1)}%`;
  }
  if (k === "ratio" || k.startsWith("ratio_") || k.endsWith("_ratio")) return `${trimNumber(value, 2)}×`;
  if (k.startsWith("days") || k.endsWith("_days")) return `${trimNumber(value, 1)} d`;
  if (Number.isInteger(value)) return value.toLocaleString("en-US");
  return trimNumber(value, 2);
}

function trimNumber(v: number, digits: number): string {
  return v.toLocaleString("en-US", { maximumFractionDigits: digits });
}

/** Session link for a finding: the backend's href, kept in-app, with a `from` so
 *  the session page's Back returns here. External or malformed hrefs fall back to
 *  null so they are never rendered as links. */
export function findingSessionHref(href: string, from: string): string | null {
  if (typeof href !== "string" || !href.startsWith("/") || href.startsWith("//")) return null;
  if (/[?&]from=/.test(href)) return href;
  const sep = href.includes("?") ? "&" : "?";
  return `${href}${sep}from=${encodeURIComponent(from)}`;
}

// ---- Schedule ----------------------------------------------------------------

const JS_DAY_TO_WEEKDAY: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export function parseDigestTime(value: string): { h: number; m: number } | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value ?? "");
  if (!match) return null;
  return { h: Number(match[1]), m: Number(match[2]) };
}

/** The next local time a digest is due, strictly after `now`, or null when no
 *  day is selected or the time is invalid. Uses local Y/M/D components, so a
 *  DST change or a UTC offset never shifts the day. */
export function nextDigestAt(
  settings: Pick<SpendWatchSettings, "digest_time" | "digest_days">,
  now: Date,
): Date | null {
  const t = parseDigestTime(settings.digest_time);
  const days = new Set(settings.digest_days ?? []);
  if (!t || days.size === 0) return null;
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, t.h, t.m, 0, 0);
    if (!days.has(JS_DAY_TO_WEEKDAY[candidate.getDay()])) continue;
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  return null;
}

/** Keep the user's chosen days in Monday-first order with no duplicates. */
export function normalizeDays(days: string[]): Weekday[] {
  const set = new Set(days);
  return WEEKDAYS.filter((d) => set.has(d));
}

// ---- Settings validation -------------------------------------------------------

/** The settings form keeps numbers as strings so a half-typed value is not lost. */
export interface SettingsDraft {
  enabled: boolean;
  digest_time: string;
  digest_days: Weekday[];
  alerts_immediate: boolean;
  narrative: NarrativeMode;
  investigate: boolean;
  share_explanations: boolean;
  member_label: string;
  include_project_names: boolean;
  lookback_days: string;
  spike_ratio: string;
  spike_min_usd: string;
  runaway_session_usd: string;
  reasoning_min_tokens: string;
  cache_hit_min_pct: string;
  model_fit_max_output_tokens: string;
  budget_forecast: boolean;
}

export type DraftField = keyof SettingsDraft;

export function toDraft(s: SpendWatchSettings): SettingsDraft {
  const t = s.thresholds;
  return {
    enabled: s.enabled,
    digest_time: s.digest_time,
    digest_days: normalizeDays(s.digest_days),
    alerts_immediate: s.alerts_immediate,
    narrative: s.narrative,
    investigate: s.investigate,
    share_explanations: s.share_explanations,
    member_label: s.member_label,
    include_project_names: s.include_project_names,
    lookback_days: String(s.lookback_days),
    spike_ratio: String(t.spike_ratio),
    spike_min_usd: String(t.spike_min_usd),
    runaway_session_usd: String(t.runaway_session_usd),
    reasoning_min_tokens: String(t.reasoning_min_tokens),
    // 0.3 -> "30"; rounding hides float noise such as 0.29999999999999999.
    cache_hit_min_pct: String(Math.round(t.cache_hit_min * 1000) / 10),
    model_fit_max_output_tokens: String(t.model_fit_max_output_tokens),
    budget_forecast: t.budget_forecast,
  };
}

function numberIn(
  raw: string, range: { min: number; max: number }, integer: boolean, unit: string,
): { value: number } | { error: string } {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return { error: "Required." };
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return { error: "Enter a number." };
  if (integer && !Number.isInteger(n)) return { error: "Enter a whole number." };
  if (n < range.min || n > range.max) {
    const fmt = (v: number) => v.toLocaleString("en-US");
    return { error: `Between ${fmt(range.min)} and ${fmt(range.max)}${unit}.` };
  }
  return { value: n };
}

/** Validate a draft. Returns per-field messages, or the settings to send. */
export function validateDraft(
  d: SettingsDraft,
): { ok: true; settings: SpendWatchSettings } | { ok: false; errors: Partial<Record<DraftField, string>> } {
  const errors: Partial<Record<DraftField, string>> = {};
  if (!parseDigestTime(d.digest_time)) errors.digest_time = "Use a 24-hour time, e.g. 09:00.";
  if (d.member_label.length > MEMBER_LABEL_MAX) errors.member_label = `At most ${MEMBER_LABEL_MAX} characters.`;

  const read = (field: DraftField, range: { min: number; max: number }, integer: boolean, unit = "") => {
    const r = numberIn(d[field] as string, range, integer, unit);
    if ("error" in r) { errors[field] = r.error; return NaN; }
    return r.value;
  };
  const lookback = read("lookback_days", RANGES.lookback_days, true, " days");
  const spikeRatio = read("spike_ratio", RANGES.spike_ratio, false, "×");
  const spikeMin = read("spike_min_usd", RANGES.spike_min_usd, false);
  const runaway = read("runaway_session_usd", RANGES.runaway_session_usd, false);
  const reasoning = read("reasoning_min_tokens", RANGES.reasoning_min_tokens, true);
  const cachePct = read("cache_hit_min_pct", RANGES.cache_hit_min_pct, false, "%");
  const modelFit = read("model_fit_max_output_tokens", RANGES.model_fit_max_output_tokens, true);

  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    settings: {
      enabled: d.enabled,
      digest_time: d.digest_time,
      digest_days: normalizeDays(d.digest_days),
      alerts_immediate: d.alerts_immediate,
      narrative: d.narrative,
      investigate: d.investigate,
      share_explanations: d.share_explanations,
      member_label: d.member_label.trim(),
      include_project_names: d.include_project_names,
      lookback_days: lookback,
      thresholds: {
        spike_ratio: spikeRatio,
        spike_min_usd: spikeMin,
        runaway_session_usd: runaway,
        reasoning_min_tokens: reasoning,
        cache_hit_min: Math.round(cachePct * 10) / 1000,
        model_fit_max_output_tokens: modelFit,
        budget_forecast: d.budget_forecast,
      },
    },
  };
}

export function draftsEqual(a: SettingsDraft, b: SettingsDraft): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---- Channels -------------------------------------------------------------------

/** The channel list as PUT expects it, with URL and secret left out so the
 *  backend keeps what it has stored. Masked URLs are never sent back. */
export function channelsForSave(channels: ChannelOut[]): ChannelIn[] {
  return channels.map((c) => ({ id: c.id, kind: c.kind, name: c.name, enabled: c.enabled }));
}

export interface ChannelForm {
  kind: ChannelKind;
  name: string;
  url: string;
  secret: string;
  enabled: boolean;
  /** Remove a stored webhook secret (sent as `secret: ""`). */
  clearSecret?: boolean;
}

/** Apply a dialog's form to the list. `editingId` null adds a channel. An empty
 *  URL or secret on an existing channel is omitted, which keeps the stored one. */
export function upsertChannel(
  channels: ChannelOut[], editingId: string | null, form: ChannelForm,
): ChannelIn[] {
  const base = channelsForSave(channels);
  const next: ChannelIn = { kind: form.kind, name: form.name.trim(), enabled: form.enabled };
  const url = form.url.trim();
  const secret = form.secret.trim();
  if (url) next.url = url;
  if (form.kind === "webhook") {
    if (secret) next.secret = secret;
    else if (form.clearSecret && editingId !== null) next.secret = "";
  }
  if (editingId === null) return [...base, next];
  return base.map((c) => (c.id === editingId ? { ...next, id: editingId } : c));
}

export function removeChannel(channels: ChannelOut[], id: string): ChannelIn[] {
  return channelsForSave(channels.filter((c) => c.id !== id));
}

export function setChannelEnabled(channels: ChannelOut[], id: string, enabled: boolean): ChannelIn[] {
  return channelsForSave(channels).map((c) => (c.id === id ? { ...c, enabled } : c));
}

/** localhost, 127.0.0.0/8 and ::1: the hosts the backend accepts over plain http. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

/** Client-side checks before a channel is saved. The backend re-validates. */
export function validateChannelForm(
  form: ChannelForm, isNew: boolean,
): Partial<Record<"name" | "url" | "secret", string>> {
  const errors: Partial<Record<"name" | "url" | "secret", string>> = {};
  const name = form.name.trim();
  if (!name) errors.name = "Give the channel a name.";
  else if (name.length > CHANNEL_NAME_MAX) errors.name = `At most ${CHANNEL_NAME_MAX} characters.`;
  const url = form.url.trim();
  if (!url) {
    if (isNew) errors.url = "Paste the webhook URL.";
  } else if (url.length > CHANNEL_URL_MAX) {
    errors.url = `At most ${CHANNEL_URL_MAX} characters.`;
  } else {
    let parsed: URL | null = null;
    try { parsed = new URL(url); } catch { parsed = null; }
    if (!parsed || /\s/.test(url) || (parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) {
      errors.url = "Enter a full URL starting with https://.";
    } else if (parsed.username || parsed.password) {
      errors.url = "Remove the user name or password from the URL.";
    } else if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
      errors.url = "Use https://. Plain http is allowed only for localhost.";
    }
  }
  if (form.kind === "webhook" && form.secret.trim().length > CHANNEL_SECRET_MAX) {
    errors.secret = `At most ${CHANNEL_SECRET_MAX} characters.`;
  }
  return errors;
}

/** "https://hooks.slack.com/services/T0…/…" shows as-is; an empty mask shows a dash. */
export function maskedUrlDisplay(c: Pick<ChannelOut, "url_masked">): string {
  const v = (c.url_masked ?? "").trim();
  return v || "—";
}

// ---- History --------------------------------------------------------------------

export function deliverySummary(delivered: Delivery[]): { ok: number; failed: number } {
  let ok = 0;
  let failed = 0;
  for (const d of delivered) {
    if (d.ok) ok += 1;
    else failed += 1;
  }
  return { ok, failed };
}
