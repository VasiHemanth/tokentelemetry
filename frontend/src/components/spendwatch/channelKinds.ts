import { Hash, MessagesSquare, Webhook } from "lucide-react";
import type { ChannelKind } from "@/lib/spendWatch";

export const CHANNEL_KIND_META: Record<ChannelKind, {
  label: string; icon: typeof Hash; urlPlaceholder: string; urlHint: string;
}> = {
  slack: {
    label: "Slack",
    icon: Hash,
    urlPlaceholder: "https://hooks.slack.com/services/…",
    urlHint: "A Slack incoming webhook URL for the channel.",
  },
  teams: {
    label: "Teams",
    icon: MessagesSquare,
    urlPlaceholder: "https://…webhook.office.com/…",
    urlHint: "A Microsoft Teams incoming webhook or workflow URL.",
  },
  webhook: {
    label: "Webhook",
    icon: Webhook,
    urlPlaceholder: "https://example.com/hooks/spend-watch",
    urlHint: "Receives a JSON POST for each digest and alert.",
  },
};
