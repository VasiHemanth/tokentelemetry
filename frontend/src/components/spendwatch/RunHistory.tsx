"use client";

import { History, CircleCheck, CircleX } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import {
  Badge, Card, CardHeader, CardTitle, Skeleton, Table, THead, TBody, TR, TH, TD,
} from "@/components/ui";
import type { ChannelOut, RunRecord, RunTrigger } from "@/lib/spendWatch";

const TRIGGER_LABEL: Record<RunTrigger, string> = {
  schedule: "Schedule",
  manual: "Manual",
  alert: "Alert",
};

export function RunHistory({
  runs, channels, loading, error,
}: {
  runs: RunRecord[];
  channels: ChannelOut[];
  loading: boolean;
  error: Error | undefined;
}) {
  const nameOf = (id: string) => channels.find((c) => c.id === id)?.name ?? "Removed channel";

  return (
    <Card padding="none">
      <CardHeader className="px-5 pt-5 mb-3">
        <div>
          <CardTitle><History size={14} className="text-[var(--tt-brand)]" /> Run history</CardTitle>
          <p className="text-[12px] text-[var(--tt-fg-dim)] mt-0.5">The last 20 runs and what each one delivered.</p>
        </div>
      </CardHeader>
      {loading && runs.length === 0 ? (
        <div className="px-5 pb-5 space-y-2">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-8 w-full" />)}
        </div>
      ) : error ? (
        <p role="alert" className="px-5 pb-5 text-[13px] text-[var(--tt-danger-fg)]">{`Could not load run history: ${error.message}`}</p>
      ) : runs.length === 0 ? (
        <p className="px-5 pb-5 text-[13px] text-[var(--tt-fg-muted)]">No runs yet.</p>
      ) : (
        <Table>
          <caption className="sr-only">Spend Watch run history</caption>
          <THead>
            <TR>
              <TH className="pl-5">Time</TH>
              <TH>Trigger</TH>
              <TH>Window</TH>
              <TH className="text-right">Findings</TH>
              <TH className="pr-5">Delivery</TH>
            </TR>
          </THead>
          <TBody>
            {runs.map((r) => {
              const at = new Date(r.at);
              const valid = !Number.isNaN(at.getTime());
              return (
                <TR key={r.run_id}>
                  <TD className="pl-5 whitespace-nowrap">
                    <div className="tabular text-[13px]">{valid ? at.toLocaleString() : r.at}</div>
                    {valid && (
                      <div className="text-[11px] text-[var(--tt-fg-dim)]">{formatDistanceToNow(at, { addSuffix: true })}</div>
                    )}
                  </TD>
                  <TD>
                    <Badge variant={r.trigger === "alert" ? "warn" : r.trigger === "manual" ? "neutral" : "info"}>
                      {TRIGGER_LABEL[r.trigger] ?? r.trigger}
                    </Badge>
                  </TD>
                  <TD className="tabular text-[var(--tt-fg-muted)]">{r.window}</TD>
                  <TD className="text-right tabular">{r.findings_count}</TD>
                  <TD className="pr-5">
                    {r.delivered.length === 0 ? (
                      <span className="text-[12px] text-[var(--tt-fg-dim)]">Not sent</span>
                    ) : (
                      <ul className="space-y-0.5">
                        {r.delivered.map((d) => (
                          <li key={d.channel_id} className="flex items-start gap-1.5 text-[12px]">
                            {d.ok
                              ? <CircleCheck size={13} aria-label="Delivered" className="mt-px shrink-0 text-[var(--tt-success-fg)]" />
                              : <CircleX size={13} aria-label="Failed" className="mt-px shrink-0 text-[var(--tt-danger-fg)]" />}
                            <span className="min-w-0">
                              <span className="text-[var(--tt-fg)]">{nameOf(d.channel_id)}</span>
                              {!d.ok && d.error && (
                                <span className="block text-[11px] text-[var(--tt-danger-fg)] break-words max-w-[360px]">{d.error}</span>
                              )}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      )}
    </Card>
  );
}
