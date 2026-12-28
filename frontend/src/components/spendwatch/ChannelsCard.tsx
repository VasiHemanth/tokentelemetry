"use client";

import { useState } from "react";
import {
  CircleCheck, CircleX, KeyRound, Loader2, Pencil, Plus, Radio, Send, ShieldCheck, Trash2,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { Badge, Button, Card, CardHeader, CardTitle } from "@/components/ui";
import {
  MAX_CHANNELS, maskedUrlDisplay, putSpendWatchConfig, removeChannel, setChannelEnabled,
  testSpendWatchChannel,
  type ChannelIn, type ChannelOut, type ChannelTestResult, type SpendWatchConfig,
} from "@/lib/spendWatch";
import { Switch } from "./controls";
import { ChannelDialog } from "./ChannelDialog";
import { CHANNEL_KIND_META } from "./channelKinds";

type TestState = { pending: true } | { pending: false; result: ChannelTestResult };

/** What a message can carry, and what it never carries. */
export function PrivacyNote({ includeProjects, shareExplanations }: {
  includeProjects: boolean; shareExplanations: boolean;
}) {
  return (
    <div className="rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-sunken)] p-3 space-y-2.5">
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--tt-fg-muted)]">
        <ShieldCheck size={13} aria-hidden className="text-[var(--tt-success-fg)]" />
        What a message contains
      </div>
      <ul className="text-[12px] leading-relaxed text-[var(--tt-fg-dim)] space-y-1 pl-4">
        <li className="list-disc">Costs, token counts, rates and the other metrics behind each finding</li>
        <li className="list-disc">Agent and model names, and session costs</li>
        <li className="list-disc">
          {includeProjects
            ? "Project folder names (the last part of the path only), because Include project names is on"
            : "No project names, because Include project names is off"}
        </li>
        <li className="list-disc">
          {shareExplanations
            ? "Investigation explanations, because Share explanations is on. These can quote session content."
            : "No investigation explanations, because Share explanations is off"}
        </li>
      </ul>
      <div className="flex flex-wrap gap-1.5" aria-label="Never sent">
        {["prompts", "code", "file paths", "session titles"].map((n) => (
          <span
            key={n}
            className="inline-flex items-center gap-1 px-2 h-6 rounded-full text-[11px] text-[var(--tt-fg-dim)] border border-[var(--tt-border)] bg-[var(--tt-panel)]"
          >
            <ShieldCheck size={10} aria-hidden className="text-[var(--tt-success-fg)]" />
            {`never ${n}`}
          </span>
        ))}
      </div>
    </div>
  );
}

export function ChannelsCard({
  config, onConfig,
}: {
  config: SpendWatchConfig;
  onConfig: (next: SpendWatchConfig) => void;
}) {
  const channels = config.channels;
  const [dialog, setDialog] = useState<{ editing: ChannelOut | null } | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const atLimit = channels.length >= MAX_CHANNELS;
  // "Send test" works while Spend Watch is off: it is an explicit request for
  // one message to one channel. Digests and alerts stay off until it is on.

  const commit = async (id: string, next: ChannelIn[]) => {
    setBusy(id);
    setError(null);
    try {
      onConfig(await putSpendWatchConfig({ channels: next }));
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const toggle = (c: ChannelOut, enabled: boolean) => commit(c.id, setChannelEnabled(channels, c.id, enabled));

  const remove = async (c: ChannelOut) => {
    if (await commit(c.id, removeChannel(channels, c.id))) {
      setConfirmDelete(null);
      setTests(({ [c.id]: _gone, ...rest }) => { void _gone; return rest; });
    }
  };

  const test = async (c: ChannelOut) => {
    setTests((t) => ({ ...t, [c.id]: { pending: true } }));
    try {
      const result = await testSpendWatchChannel(c.id);
      setTests((t) => ({ ...t, [c.id]: { pending: false, result } }));
    } catch (e) {
      setTests((t) => ({
        ...t,
        [c.id]: { pending: false, result: { ok: false, status: null, error: e instanceof Error ? e.message : String(e) } },
      }));
    }
  };

  return (
    <Card padding="lg" id="spend-watch-channels" className="scroll-mt-24">
      <CardHeader className="flex-wrap">
        <div className="min-w-0">
          <CardTitle><Radio size={14} className="text-[var(--tt-brand)]" /> Channels</CardTitle>
          <p className="text-[12px] text-[var(--tt-fg-dim)] mt-0.5">
            Where the digest and alerts are posted: Slack, Microsoft Teams or any webhook.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] tabular text-[var(--tt-fg-dim)]">{`${channels.length} of ${MAX_CHANNELS}`}</span>
          <Button size="sm" onClick={() => setDialog({ editing: null })} disabled={atLimit} title={atLimit ? "Remove a channel to add another" : undefined}>
            <Plus size={13} /> Add channel
          </Button>
        </div>
      </CardHeader>

      <div className="space-y-4">
        {channels.length === 0 ? (
          <p className="rounded-[var(--tt-radius)] border border-dashed border-[var(--tt-border-strong)] px-4 py-6 text-center text-[13px] text-[var(--tt-fg-muted)]">
            No channels yet. Add one to receive the digest and alerts. Until then nothing leaves this machine.
          </p>
        ) : (
          <ul className="divide-y divide-[var(--tt-border)] rounded-[var(--tt-radius)] border border-[var(--tt-border)]">
            {channels.map((c) => {
              const meta = CHANNEL_KIND_META[c.kind] ?? CHANNEL_KIND_META.webhook;
              const Icon = meta.icon;
              const t = tests[c.id];
              const rowBusy = busy === c.id;
              return (
                <li key={c.id} className="px-3 py-3">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <span
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-[var(--tt-radius)] border border-[var(--tt-border)] tt-tint-2 text-[var(--tt-fg-muted)]"
                      title={meta.label}
                    >
                      <Icon size={15} aria-hidden />
                      <span className="sr-only">{meta.label}</span>
                    </span>
                    <div className="min-w-0 flex-1 basis-[200px]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={cn("truncate text-[13px] font-medium", c.enabled ? "text-[var(--tt-fg)]" : "text-[var(--tt-fg-muted)]")}>
                          {c.name}
                        </span>
                        <Badge variant="outline">{meta.label}</Badge>
                        {c.has_secret && (
                          <Badge variant="neutral" title="Requests are signed with a stored secret">
                            <KeyRound size={10} aria-hidden /> Signed
                          </Badge>
                        )}
                        {!c.enabled && <Badge variant="neutral">Disabled</Badge>}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--tt-fg-dim)]" title={maskedUrlDisplay(c)}>
                        {maskedUrlDisplay(c)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <Switch
                        checked={c.enabled}
                        onChange={(v) => toggle(c, v)}
                        disabled={rowBusy}
                        label={`${c.enabled ? "Disable" : "Enable"} ${c.name}`}
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => test(c)}
                        disabled={t?.pending}
                        aria-label={`Send a test message to ${c.name}`}
                        className="ml-1"
                      >
                        {t?.pending ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                        <span className="hidden sm:inline">Send test</span>
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setDialog({ editing: c })} aria-label={`Edit ${c.name}`}>
                        <Pencil size={13} />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmDelete(c.id)}
                        aria-label={`Delete ${c.name}`}
                        className="hover:text-[var(--tt-danger-fg)]"
                      >
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  </div>

                  {confirmDelete === c.id && (
                    <div role="alertdialog" aria-label={`Delete ${c.name}?`} className="mt-2 flex flex-wrap items-center gap-2 rounded-[var(--tt-radius)] border border-[var(--tt-danger-bd)] bg-[var(--tt-danger-bg)] px-3 py-2">
                      <span className="flex-1 min-w-[180px] text-[12px] text-[var(--tt-danger-fg)]">
                        Delete this channel? Its URL and secret are removed from this machine.
                      </span>
                      <Button size="sm" variant="danger" onClick={() => remove(c)} disabled={rowBusy} autoFocus>
                        {rowBusy && <Loader2 size={13} className="animate-spin" />} Delete
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(null)}>Cancel</Button>
                    </div>
                  )}

                  {t && !t.pending && (
                    <p
                      role="status"
                      className={cn(
                        "mt-2 flex items-start gap-1.5 text-[12px] break-words",
                        t.result.ok ? "text-[var(--tt-success-fg)]" : "text-[var(--tt-danger-fg)]",
                      )}
                    >
                      {t.result.ok ? <CircleCheck size={13} aria-hidden className="mt-px shrink-0" /> : <CircleX size={13} aria-hidden className="mt-px shrink-0" />}
                      <span>
                        {t.result.ok
                          ? `Test message sent${t.result.status ? ` (HTTP ${t.result.status})` : ""}.`
                          : `Test failed${t.result.status ? ` (HTTP ${t.result.status})` : ""}: ${t.result.error || "no detail"}`}
                      </span>
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {atLimit && <p className="text-[11px] text-[var(--tt-fg-dim)]">{`The limit is ${MAX_CHANNELS} channels.`}</p>}
        {error && <p role="alert" className="text-[12px] text-[var(--tt-danger-fg)] break-words">{error}</p>}

        <PrivacyNote
          includeProjects={config.settings.include_project_names}
          shareExplanations={config.settings.share_explanations}
        />
      </div>

      {dialog && (
        <ChannelDialog
          config={config}
          editing={dialog.editing}
          onClose={() => setDialog(null)}
          onSaved={(next) => { onConfig(next); setDialog(null); }}
        />
      )}
    </Card>
  );
}
