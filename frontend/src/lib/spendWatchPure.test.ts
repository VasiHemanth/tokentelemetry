import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS, channelsForSave, countBySeverity, deliverySummary, findingSessionHref,
  formatMetric, isLoopbackHost, maskedUrlDisplay, metricLabel, nextDigestAt, normalizeDays, removeChannel, setChannelEnabled,
  sortFindings, toDraft, upsertChannel, validateChannelForm, validateDraft,
  type ChannelOut, type Finding,
} from "./spendWatchPure";

const f = (severity: Finding["severity"], impact_usd: number | null, title: string) =>
  ({ severity, impact_usd, title });

test("findings sort by severity, then impact (unknown last), then title", () => {
  const sorted = sortFindings([
    f("info", 50, "a"),
    f("warn", null, "b"),
    f("critical", 1, "c"),
    f("warn", 20, "d"),
    f("critical", 30, "e"),
    f("warn", 20, "a2"),
  ]);
  assert.deepEqual(sorted.map((x) => x.title), ["e", "c", "a2", "d", "b", "a"]);
});

test("sortFindings does not mutate its input", () => {
  const input = [f("info", 1, "x"), f("critical", 1, "y")];
  sortFindings(input);
  assert.deepEqual(input.map((x) => x.title), ["x", "y"]);
});

test("countBySeverity counts each level", () => {
  assert.deepEqual(
    countBySeverity([{ severity: "warn" }, { severity: "warn" }, { severity: "critical" }]),
    { critical: 1, warn: 2, info: 0 },
  );
});

test("next digest: later today when the time has not passed", () => {
  // Wednesday 2026-12-09 08:00 local.
  const now = new Date(2026, 11, 9, 8, 0);
  const next = nextDigestAt({ digest_time: "09:00", digest_days: ["mon", "wed"] }, now);
  assert.ok(next);
  assert.equal(next!.getDate(), 9);
  assert.equal(next!.getHours(), 9);
  assert.equal(next!.getMinutes(), 0);
});

test("next digest: skips to the next selected day once today's time has passed", () => {
  // Friday 2026-12-11 10:00 local, weekdays only -> Monday 2026-12-14.
  const now = new Date(2026, 11, 11, 10, 0);
  const next = nextDigestAt({ digest_time: "09:30", digest_days: DEFAULT_SETTINGS.digest_days }, now);
  assert.ok(next);
  assert.equal(next!.getFullYear(), 2026);
  assert.equal(next!.getMonth(), 11);
  assert.equal(next!.getDate(), 14);
  assert.equal(next!.getDay(), 1);
  assert.equal(next!.getHours(), 9);
  assert.equal(next!.getMinutes(), 30);
});

test("next digest: exactly at the digest time means next week for a single day", () => {
  const now = new Date(2026, 11, 9, 9, 0, 0, 0); // Wednesday 09:00
  const next = nextDigestAt({ digest_time: "09:00", digest_days: ["wed"] }, now);
  assert.equal(next!.getDate(), 16);
});

test("next digest: crosses a month boundary using local days", () => {
  const now = new Date(2026, 11, 31, 23, 0); // Thursday Dec 31
  const next = nextDigestAt({ digest_time: "09:00", digest_days: ["fri"] }, now);
  assert.equal(next!.getFullYear(), 2027);
  assert.equal(next!.getMonth(), 0);
  assert.equal(next!.getDate(), 1);
});

test("next digest: null with no days or a bad time", () => {
  const now = new Date(2026, 11, 9, 8, 0);
  assert.equal(nextDigestAt({ digest_time: "09:00", digest_days: [] }, now), null);
  assert.equal(nextDigestAt({ digest_time: "9am", digest_days: ["mon"] }, now), null);
  assert.equal(nextDigestAt({ digest_time: "24:00", digest_days: ["mon"] }, now), null);
});

test("normalizeDays orders Monday first and drops duplicates and junk", () => {
  assert.deepEqual(normalizeDays(["sun", "mon", "mon", "xyz", "wed"]), ["mon", "wed", "sun"]);
});

test("draft round-trips the defaults, cache hit shown as a percentage", () => {
  const draft = toDraft(DEFAULT_SETTINGS);
  assert.equal(draft.cache_hit_min_pct, "30");
  const r = validateDraft(draft);
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.settings, DEFAULT_SETTINGS);
});

test("validateDraft mirrors the backend ranges", () => {
  const draft = {
    ...toDraft(DEFAULT_SETTINGS),
    lookback_days: "6",
    spike_ratio: "abc",
    reasoning_min_tokens: "5000.5",
    cache_hit_min_pct: "101",
    digest_time: "7:00",
    member_label: "x".repeat(81),
  };
  const r = validateDraft(draft);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.deepEqual(Object.keys(r.errors).sort(), [
      "cache_hit_min_pct", "digest_time", "lookback_days", "member_label", "reasoning_min_tokens", "spike_ratio",
    ]);
    assert.match(r.errors.lookback_days!, /7 and 60/);
  }
  const edge = validateDraft({ ...toDraft(DEFAULT_SETTINGS), lookback_days: "60", cache_hit_min_pct: "12.5" });
  assert.equal(edge.ok, true);
  if (edge.ok) {
    assert.equal(edge.settings.lookback_days, 60);
    assert.equal(edge.settings.thresholds.cache_hit_min, 0.125);
  }
});

const channels: ChannelOut[] = [
  { id: "a", kind: "slack", name: "Team", url_masked: "https://hooks.slack.com/…/abcd", has_secret: false, enabled: true },
  { id: "b", kind: "webhook", name: "Hook", url_masked: "https://example.test/…", has_secret: true, enabled: false },
];

test("channelsForSave never sends masked URLs or secrets back", () => {
  const out = channelsForSave(channels);
  assert.deepEqual(out, [
    { id: "a", kind: "slack", name: "Team", enabled: true },
    { id: "b", kind: "webhook", name: "Hook", enabled: false },
  ]);
  for (const c of out) {
    assert.equal("url" in c, false);
    assert.equal("secret" in c, false);
  }
});

test("editing a channel with empty URL and secret keeps the stored values", () => {
  const out = upsertChannel(channels, "b", { kind: "webhook", name: " Hook 2 ", url: "", secret: "", enabled: true });
  assert.deepEqual(out[1], { id: "b", kind: "webhook", name: "Hook 2", enabled: true });
});

test("clearing a stored secret sends an empty secret; a typed one wins", () => {
  const base = { kind: "webhook" as const, name: "Hook", url: "", secret: "", enabled: false };
  assert.equal(upsertChannel(channels, "b", { ...base, clearSecret: true })[1].secret, "");
  assert.equal(upsertChannel(channels, "b", { ...base, secret: "new", clearSecret: true })[1].secret, "new");
  assert.equal("secret" in upsertChannel(channels, "b", base)[1], false);
});

test("adding a channel sends its URL; a secret only for generic webhooks", () => {
  const added = upsertChannel(channels, null, {
    kind: "teams", name: "Ops", url: "https://example.webhook.office.com/x", secret: "s3", enabled: true,
  });
  assert.equal(added.length, 3);
  assert.deepEqual(added[2], { kind: "teams", name: "Ops", url: "https://example.webhook.office.com/x", enabled: true });
  const hook = upsertChannel([], null, { kind: "webhook", name: "H", url: "https://x.test/h", secret: "s3", enabled: true });
  assert.equal(hook[0].secret, "s3");
});

test("remove and toggle keep the other channels untouched", () => {
  assert.deepEqual(removeChannel(channels, "a").map((c) => c.id), ["b"]);
  const toggled = setChannelEnabled(channels, "b", true);
  assert.equal(toggled[1].enabled, true);
  assert.equal(toggled[0].enabled, true);
});

test("validateChannelForm", () => {
  const base = { kind: "slack" as const, name: "Team", url: "", secret: "", enabled: true };
  assert.deepEqual(validateChannelForm(base, false), {});
  assert.ok(validateChannelForm(base, true).url);
  assert.ok(validateChannelForm({ ...base, name: " " }, false).name);
  assert.ok(validateChannelForm({ ...base, url: "hooks.slack.com/x" }, true).url);
  assert.ok(validateChannelForm({ ...base, url: "http://hooks.slack.com/x" }, true).url);
  assert.deepEqual(validateChannelForm({ ...base, kind: "webhook", url: "http://127.0.0.1:9000/hook" }, true), {});
  assert.deepEqual(validateChannelForm({ ...base, kind: "webhook", url: "http://localhost/hook" }, true), {});
  assert.ok(validateChannelForm({ ...base, kind: "webhook", url: "http://example.test/hook" }, true).url);
  assert.ok(validateChannelForm({ ...base, url: "https://user:pw@hooks.slack.com/x" }, true).url);
  assert.ok(validateChannelForm({ ...base, kind: "webhook", url: "https://x.test/h", secret: "s".repeat(257) }, true).secret);
});

test("isLoopbackHost", () => {
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("10.0.0.1"), false);
  assert.equal(isLoopbackHost("localhost.example.test"), false);
});

test("maskedUrlDisplay shows a dash for an empty mask", () => {
  assert.equal(maskedUrlDisplay({ url_masked: "" }), "—");
  assert.equal(maskedUrlDisplay({ url_masked: "https://hooks.slack.com/…/abcd" }), "https://hooks.slack.com/…/abcd");
});

test("findingSessionHref keeps links in-app and adds a back target", () => {
  assert.equal(
    findingSessionHref("/sessions/abc?agent=claude", "/spend-watch"),
    "/sessions/abc?agent=claude&from=%2Fspend-watch",
  );
  assert.equal(findingSessionHref("/sessions/abc", "/spend-watch"), "/sessions/abc?from=%2Fspend-watch");
  assert.equal(findingSessionHref("/sessions/abc?from=/x", "/spend-watch"), "/sessions/abc?from=/x");
  assert.equal(findingSessionHref("https://evil.test/x", "/spend-watch"), null);
  assert.equal(findingSessionHref("//evil.test/x", "/spend-watch"), null);
});

test("formatMetric picks a unit from the key", () => {
  assert.equal(formatMetric("spend_usd", 12.5), "$12.50");
  assert.equal(formatMetric("cache_hit_rate", 0.123), "12.3%");
  assert.equal(formatMetric("spike_ratio", 2.456), "2.46×");
  assert.equal(formatMetric("reasoning_tokens", 12000), "12,000");
  assert.equal(formatMetric("x", Number.NaN), "—");
  // Keys the backend detectors emit.
  assert.equal(formatMetric("baseline_cache_hit", 0.5), "50%");
  assert.equal(formatMetric("fraction_used", 0.82), "82%");
  assert.equal(formatMetric("ratio", 3), "3×");
  assert.equal(formatMetric("ratio_to_median", 5.25), "5.25×");
  assert.equal(formatMetric("days_left", 3.25), "3.3 d");
  assert.equal(formatMetric("cost_usd", 0.004), "$0.0040");
  assert.equal(formatMetric("sessions", 1234), "1,234");
});

test("metricLabel drops the unit suffix the value already shows", () => {
  assert.equal(metricLabel("window_spend_usd"), "Window spend");
  assert.equal(metricLabel("cache_hit"), "Cache hit");
  assert.equal(metricLabel("usd"), "Usd");
});

test("deliverySummary", () => {
  assert.deepEqual(
    deliverySummary([{ channel_id: "a", ok: true, error: null }, { channel_id: "b", ok: false, error: "x" }]),
    { ok: 1, failed: 1 },
  );
});
