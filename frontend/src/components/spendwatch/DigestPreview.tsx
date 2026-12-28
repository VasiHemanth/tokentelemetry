"use client";

import { useState } from "react";
import { Check, Copy, FileText, Sparkles } from "lucide-react";
import { Card, CardHeader, CardTitle, Badge } from "@/components/ui";
import type { Digest } from "@/lib/spendWatch";

/** The digest exactly as a run would post it. Only a run produces one, so
 *  before the first "Run now" this explains how to get a preview. */
export function DigestPreview({
  digest, summarizerName, generatedAt,
}: {
  digest: Digest | null;
  summarizerName: string | null;
  generatedAt: string | null;
}) {
  const [copied, setCopied] = useState(false);
  const fromSummarizer = digest?.narrative_source === "summarizer";
  const narrativeBy = digest?.narrative_model || summarizerName;

  const copy = async () => {
    if (!digest) return;
    try {
      await navigator.clipboard.writeText(digest.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Card>
      <CardHeader className="flex-wrap">
        <div className="min-w-0">
          <CardTitle><FileText size={14} className="text-[var(--tt-brand)]" /> Digest preview</CardTitle>
          <p className="text-[12px] text-[var(--tt-fg-dim)] mt-0.5">
            Exactly what the daily digest would post to your channels. Previewing never sends anything.
          </p>
        </div>
        {digest && (
          <button
            type="button"
            onClick={copy}
            aria-label="Copy digest text"
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-[12px] text-[var(--tt-fg-muted)] hover:tt-tint-2 hover:text-[var(--tt-fg)]"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? "Copied" : "Copy"}
          </button>
        )}
      </CardHeader>

      {!digest ? (
        <p className="text-[13px] text-[var(--tt-fg-muted)]">
          Press Run now to build a preview of the digest from the current findings.
        </p>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[14px] font-semibold text-[var(--tt-fg)]">{digest.title}</h3>
            {fromSummarizer ? (
              <Badge variant="brand">
                <Sparkles size={10} aria-hidden />
                {narrativeBy ? `Narrative from ${narrativeBy} summarizer` : "Narrative from your summarizer"}
              </Badge>
            ) : (
              <Badge variant="neutral">Narrative from the built-in template</Badge>
            )}
            {generatedAt && (
              <span className="text-[11px] tabular text-[var(--tt-fg-dim)]">
                {`Built ${new Date(generatedAt).toLocaleString()}`}
              </span>
            )}
          </div>
          {digest.narrative && (
            <p className="whitespace-pre-line text-[13px] leading-relaxed text-[var(--tt-fg-muted)] max-w-[760px]">
              {digest.narrative}
            </p>
          )}
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--tt-fg-dim)] mb-1.5">
              Message text
            </div>
            <pre className="max-h-[360px] overflow-auto whitespace-pre-wrap break-words rounded-[var(--tt-radius)] border border-[var(--tt-border)] bg-[var(--tt-sunken)] p-3 font-mono text-[12px] leading-relaxed text-[var(--tt-fg)]">
              {digest.text}
            </pre>
          </div>
        </div>
      )}
    </Card>
  );
}
