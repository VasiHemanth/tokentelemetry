"use client";

import * as React from "react";
import { cn } from "@/lib/cn";

/** Text/number/time input styling shared by the Spend Watch forms (matches Recall's inputs). */
export const INPUT_CLASS =
  "h-9 w-full rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-panel)] px-3 text-[13px] text-[var(--tt-fg)] placeholder:text-[var(--tt-fg-faint)] hover:border-[var(--tt-border-strong)] focus:border-[color:var(--tt-brand)]/40 focus:outline-none focus:ring-1 focus:ring-[color:var(--tt-brand)]/30 transition-colors disabled:opacity-50 aria-[invalid=true]:border-[var(--tt-danger-bd)]";

/** Toggle switch, same look as the Settings page's switches. */
export function Switch({
  checked, onChange, disabled, label, id, describedBy,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  /** Accessible name; omit only when a <label htmlFor={id}> names it. */
  label?: string;
  id?: string;
  describedBy?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors",
        "border-[var(--tt-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--tt-brand)]/40",
        checked ? "tt-tint-1" : "",
        disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "absolute h-3.5 w-3.5 rounded-full transition-transform",
          checked ? "translate-x-[18px] bg-[var(--tt-brand)]" : "translate-x-0.5 bg-[var(--tt-fg-muted)]",
        )}
      />
    </button>
  );
}

/** A switch row: label and hint on the left, switch on the right. */
export function SwitchRow({
  id, label, hint, checked, onChange, disabled, children,
}: {
  id: string;
  label: React.ReactNode;
  hint?: React.ReactNode;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  children?: React.ReactNode;
}) {
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className="flex items-start justify-between gap-4 py-3">
      <div className="min-w-0">
        <label htmlFor={id} className="text-[13px] font-medium text-[var(--tt-fg)] cursor-pointer">{label}</label>
        {hint && <p id={hintId} className="mt-0.5 text-[12px] leading-relaxed text-[var(--tt-fg-dim)] max-w-[560px]">{hint}</p>}
        {children}
      </div>
      <Switch id={id} checked={checked} onChange={onChange} disabled={disabled} describedBy={hintId} />
    </div>
  );
}

/** Labelled field with an optional unit, hint and inline error. */
export function Field({
  id, label, hint, error, unit, children, className,
}: {
  id: string;
  label: React.ReactNode;
  hint?: React.ReactNode;
  error?: string;
  unit?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <label htmlFor={id} className="block text-[12px] font-medium text-[var(--tt-fg-muted)] mb-1.5">{label}</label>
      <div className="flex items-center gap-2">
        <div className="flex-1 min-w-0">{children}</div>
        {unit && <span className="shrink-0 text-[12px] text-[var(--tt-fg-dim)]">{unit}</span>}
      </div>
      {error ? (
        <p id={`${id}-error`} role="alert" className="mt-1 text-[11px] text-[var(--tt-danger-fg)]">{error}</p>
      ) : hint ? (
        <p id={`${id}-hint`} className="mt-1 text-[11px] leading-snug text-[var(--tt-fg-dim)]">{hint}</p>
      ) : null}
    </div>
  );
}

/** aria props for an input inside <Field>, so its hint or error is announced. */
export function fieldAria(id: string, error?: string, hint?: boolean) {
  return {
    id,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": error ? `${id}-error` : hint ? `${id}-hint` : undefined,
  } as const;
}

/** Pill toggle group (aria-pressed), the pattern Recall uses for its filters. */
export function Segmented<T extends string>({
  options, value, onChange, label, size = "md",
}: {
  options: { value: T; label: React.ReactNode; title?: string }[];
  value: T;
  onChange: (v: T) => void;
  label: string;
  size?: "sm" | "md";
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-panel)] p-0.5"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          title={o.title}
          onClick={() => onChange(o.value)}
          className={cn(
            "rounded-[calc(var(--tt-radius)-3px)] font-medium transition-colors",
            size === "sm" ? "h-7 px-2.5 text-[12px]" : "h-8 px-3 text-[12px]",
            value === o.value
              ? "tt-tint-2 text-[var(--tt-fg)]"
              : "text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)]",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
