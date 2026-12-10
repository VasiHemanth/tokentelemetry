"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";
import { Button } from "@/components/ui";
import {
  CHANNEL_NAME_MAX, CHANNEL_SECRET_MAX, CHANNEL_URL_MAX,
  putSpendWatchConfig, upsertChannel, validateChannelForm,
  type ChannelForm, type ChannelKind, type ChannelOut, type SpendWatchConfig,
} from "@/lib/spendWatch";
import { Field, INPUT_CLASS, Segmented, SwitchRow, fieldAria } from "./controls";
import { CHANNEL_KIND_META } from "./channelKinds";

/**
 * Add or edit one channel in a native modal <dialog>: focus stays inside,
 * Escape closes, and focus returns to the button that opened it. A stored URL
 * or secret is never shown; leaving the field empty keeps it.
 */
export function ChannelDialog({
  config, editing, onClose, onSaved,
}: {
  config: SpendWatchConfig;
  /** null adds a new channel. */
  editing: ChannelOut | null;
  onClose: () => void;
  onSaved: (next: SpendWatchConfig) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const isNew = editing === null;
  const [form, setForm] = useState<ChannelForm>(() => ({
    kind: editing?.kind ?? "slack",
    name: editing?.name ?? "",
    url: "",
    secret: "",
    enabled: editing?.enabled ?? true,
  }));
  const [errors, setErrors] = useState<Partial<Record<"name" | "url" | "secret", string>>>({});
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    // showModal() focuses the first control (Close); start on the Name field.
    nameRef.current?.focus();
    return () => { if (dialog.open) dialog.close(); };
  }, []);

  const kindChanged = !isNew && editing.kind !== form.kind;
  const set = <K extends keyof ChannelForm>(key: K, value: ChannelForm[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    if (key === "name" || key === "url" || key === "secret") {
      setErrors((e) => (e[key as "name"] ? { ...e, [key]: undefined } : e));
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setServerError(null);
    // A channel switched to another kind needs that kind's URL.
    const errs = validateChannelForm(form, isNew || kindChanged);
    if (Object.keys(errs).length) { setErrors(errs); return; }
    setSaving(true);
    try {
      const next = await putSpendWatchConfig({
        channels: upsertChannel(config.channels, editing?.id ?? null, form),
      });
      onSaved(next);
    } catch (err) {
      setServerError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const meta = CHANNEL_KIND_META[form.kind];
  const urlHint = isNew || kindChanged
    ? meta.urlHint
    : `Stored: ${editing.url_masked || "—"}. Leave empty to keep it.`;
  const secretHint = !isNew && editing.has_secret
    ? "A secret is stored. Leave empty to keep it."
    : "Optional. Signs each request so your endpoint can verify it came from TokenTelemetry.";

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      // The close event is async: after StrictMode's effect re-run the dialog is
      // open again, so only a dialog that is still closed means "dismissed".
      onClose={(event) => { if (event.target === event.currentTarget && !event.currentTarget.open) onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      className="fixed inset-0 m-auto h-fit max-h-[90dvh] w-[calc(100vw-2rem)] max-w-lg overflow-y-auto rounded-xl border border-[var(--tt-border-strong)] bg-[var(--tt-panel)] p-0 text-[var(--tt-fg)] shadow-xl backdrop:bg-black/60"
    >
      <form onSubmit={submit} noValidate>
        <div className="flex items-center justify-between gap-3 border-b border-[var(--tt-border)] px-5 py-3">
          <h2 id={titleId} className="text-base font-semibold">{isNew ? "Add channel" : "Edit channel"}</h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="rounded-md p-2 text-[var(--tt-fg-muted)] hover:bg-[var(--tt-raised)] hover:text-[var(--tt-fg)]"
          >
            <X size={16} />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          <div>
            <div aria-hidden className="text-[12px] font-medium text-[var(--tt-fg-muted)] mb-1.5">Kind</div>
            <Segmented<ChannelKind>
              label="Channel kind"
              value={form.kind}
              onChange={(v) => set("kind", v)}
              options={(Object.keys(CHANNEL_KIND_META) as ChannelKind[]).map((k) => {
                const Icon = CHANNEL_KIND_META[k].icon;
                return {
                  value: k,
                  label: <span className="inline-flex items-center gap-1.5"><Icon size={13} aria-hidden />{CHANNEL_KIND_META[k].label}</span>,
                };
              })}
            />
          </div>

          <Field id="swc-name" label="Name" error={errors.name} hint="Shown only here, e.g. #ai-spend.">
            <input
              {...fieldAria("swc-name", errors.name, true)}
              ref={nameRef}
              type="text"
              required
              maxLength={CHANNEL_NAME_MAX}
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder="#ai-spend"
              className={INPUT_CLASS}
            />
          </Field>

          <Field id="swc-url" label="Webhook URL" error={errors.url} hint={urlHint}>
            <input
              {...fieldAria("swc-url", errors.url, true)}
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              required={isNew}
              maxLength={CHANNEL_URL_MAX}
              value={form.url}
              onChange={(e) => set("url", e.target.value)}
              placeholder={isNew || kindChanged ? meta.urlPlaceholder : "Leave empty to keep the stored URL"}
              className={`${INPUT_CLASS} font-mono text-[12px]`}
            />
          </Field>

          {form.kind === "webhook" && (
            <Field id="swc-secret" label="Signing secret" error={errors.secret} hint={secretHint}>
              <input
                {...fieldAria("swc-secret", errors.secret, true)}
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                maxLength={CHANNEL_SECRET_MAX}
                value={form.secret}
                onChange={(e) => set("secret", e.target.value)}
                placeholder={!isNew && editing.has_secret ? "Leave empty to keep the stored secret" : ""}
                className={`${INPUT_CLASS} font-mono text-[12px]`}
              />
            </Field>
          )}
          {form.kind === "webhook" && !isNew && editing.has_secret && !kindChanged && (
            <label className="-mt-2 flex items-center gap-2 text-[12px] text-[var(--tt-fg-muted)] cursor-pointer">
              <input
                type="checkbox"
                checked={!!form.clearSecret}
                disabled={form.secret.trim() !== ""}
                onChange={(e) => set("clearSecret", e.target.checked)}
                className="accent-[var(--tt-brand)]"
              />
              Remove the stored secret
            </label>
          )}

          <SwitchRow
            id="swc-enabled"
            label="Enabled"
            hint="Disabled channels keep their settings but receive nothing."
            checked={form.enabled}
            onChange={(v) => set("enabled", v)}
          />

          {serverError && (
            <p role="alert" className="rounded-[var(--tt-radius)] border border-[var(--tt-danger-bd)] bg-[var(--tt-danger-bg)] px-3 py-2 text-[12px] text-[var(--tt-danger-fg)] break-words">
              {serverError}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--tt-border)] px-5 py-3">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" size="sm" disabled={saving}>
            {saving && <Loader2 size={13} className="animate-spin" />}
            {isNew ? "Add channel" : "Save channel"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
