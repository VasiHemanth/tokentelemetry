"use client";

import { useCallback, useEffect, useState } from "react";
import { fetchRecallCapability, type RecallCapability } from "@/lib/recall";
import { SearchPreferences } from "./SearchPreferences";
import { SemanticControl, useRecallSemantic } from "./SemanticControl";
import { SetupCard } from "./SetupCard";

/**
 * Settings, Recall: the engine side of Recall (meaning search on or off, the
 * embedding provider, search preferences). Which projects are indexed is
 * managed on the Recall page, per project.
 */
export function RecallEngineSettings() {
  const sem = useRecallSemantic();
  const [cap, setCap] = useState<RecallCapability | null>(null);
  const [capLoading, setCapLoading] = useState(true);

  const loadCap = useCallback((sampleProject = false) => {
    setCapLoading(true);
    fetchRecallCapability(null, undefined, sampleProject)
      .then(setCap)
      .catch(() => setCap(null))
      .finally(() => setCapLoading(false));
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount; state is set from the response
  useEffect(() => { loadCap(); }, [loadCap]);

  return (
    <div className="space-y-3">
      <SemanticControl sem={sem} project="" projectName={null} showBuild={false} />
      <p className="text-[12px] text-[var(--tt-fg-muted)]">
        Exact-word search works on every session without setup. Meaning search needs an embedding
        model and a per-project index, which you build from the Recall page.
      </p>
      <SetupCard
        settings={sem.settings}
        capability={cap}
        capabilityLoading={capLoading}
        onChanged={(s) => { if (s) sem.setSettings(s); loadCap(); }}
        onRecheck={(sampleProject = false) => { loadCap(sampleProject); sem.refresh(); }}
      />
      <SearchPreferences onDefaultModeChange={(default_mode) => sem.setSettings((settings) =>
        settings ? { ...settings, semantic: { ...settings.semantic, default_mode } } : settings
      )} />
    </div>
  );
}
