"use client";

import { api, apiFetch } from "./api";
import type {
  ChannelTestResult, FindingsResponse, HistoryResponse, RunResult, SettingsPatch,
  SpendWatchConfig, SpendWatchWindow,
} from "./spendWatchPure";

export * from "./spendWatchPure";

// Spend Watch API client. Every request goes through api()/apiFetch(), so the
// remote-access token is attached and a 401 opens the token prompt.

const JSON_HEADERS = { "Content-Type": "application/json" };

/** An error whose message is the backend's `detail`, for showing inline. */
export class SpendWatchError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "SpendWatchError";
    this.status = status;
  }
}

async function errorDetail(res: Response): Promise<string> {
  try {
    const body = await res.json();
    const d = body?.detail ?? body?.message;
    if (typeof d === "string") return d;
    // FastAPI's own request validation sends a list of {loc, msg}.
    if (Array.isArray(d)) {
      const parts = d
        .map((e) => {
          if (!e || typeof e.msg !== "string") return null;
          const loc = Array.isArray(e.loc) ? e.loc.filter((x: unknown) => x !== "body").join(".") : "";
          return loc ? `${loc}: ${e.msg}` : e.msg;
        })
        .filter(Boolean);
      if (parts.length) return parts.join("; ");
    }
    if (d && typeof d.message === "string") return d.message;
  } catch { /* not json */ }
  return `${res.status} ${res.statusText}`.trim();
}

async function send<T>(path: string, method: "PUT" | "POST", body?: unknown): Promise<T> {
  const res = await apiFetch(path, {
    method,
    headers: JSON_HEADERS,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new SpendWatchError(await errorDetail(res), res.status);
  return res.json() as Promise<T>;
}

export const SPEND_WATCH_SETTINGS_PATH = "/spend-watch/settings";
export const spendWatchFindingsPath = (window: SpendWatchWindow) =>
  `/spend-watch/findings?window=${encodeURIComponent(window)}`;
export const spendWatchHistoryPath = (limit = 20) => `/spend-watch/history?limit=${limit}`;

export function getSpendWatchConfig(): Promise<SpendWatchConfig> {
  return api<SpendWatchConfig>(SPEND_WATCH_SETTINGS_PATH);
}

/** PUT settings and/or the full channel list. Throws SpendWatchError with the
 *  backend's 422 detail on invalid input. */
export function putSpendWatchConfig(patch: SettingsPatch): Promise<SpendWatchConfig> {
  return send<SpendWatchConfig>(SPEND_WATCH_SETTINGS_PATH, "PUT", patch);
}

export function testSpendWatchChannel(id: string): Promise<ChannelTestResult> {
  return send<ChannelTestResult>(`/spend-watch/channels/${encodeURIComponent(id)}/test`, "POST");
}

/** Run the watch now. `deliver: false` only previews: nothing is posted. */
export function runSpendWatch(window: SpendWatchWindow, deliver = false): Promise<RunResult> {
  return send<RunResult>("/spend-watch/run", "POST", { window, deliver });
}

export function getSpendWatchFindings(window: SpendWatchWindow): Promise<FindingsResponse> {
  return api<FindingsResponse>(spendWatchFindingsPath(window));
}

export function getSpendWatchHistory(limit = 20): Promise<HistoryResponse> {
  return api<HistoryResponse>(spendWatchHistoryPath(limit));
}
