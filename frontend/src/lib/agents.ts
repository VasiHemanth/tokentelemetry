import {
  Terminal, Database, Sparkles, Orbit, Cpu, Zap, MousePointer2,
  GitBranch, Code2, Server, Bot, Boxes, SquareTerminal, Moon, type LucideIcon,
} from "lucide-react";
import HermesIcon from "@/components/icons/HermesIcon";
import GrokIcon from "@/components/icons/GrokIcon";
import PiIcon from "@/components/icons/PiIcon";
import MuseIcon from "@/components/icons/MuseIcon";
import PrimeIcon from "@/components/icons/PrimeIcon";
import DshIcon from "@/components/icons/DshIcon";
import OmpIcon from "@/components/icons/OmpIcon";

export type AgentKey =
  | "claude" | "codex" | "gemini" | "antigravity"
  | "qwen" | "vibe" | "cursor" | "copilot" | "opencode" | "hermes" | "grok"
  | "openai_compat" | "cline" | "smallcode" | "pi" | "muse" | "prime" | "dsh"
  | "qoder" | "qoder-cn" | "zcode" | "kimi" | "omp";

export interface AgentMeta {
  key: AgentKey;
  label: string;
  /** Brand hex, also exposed as `--agent-{key}` CSS variable. */
  hex: string;
  icon: LucideIcon;
}

export const AGENTS: Record<AgentKey, AgentMeta> = {
  claude:      { key: "claude",      label: "Claude Code", hex: "#f97316", icon: Terminal },
  codex:       { key: "codex",       label: "Codex",       hex: "#a855f7", icon: Database },
  gemini:      { key: "gemini",      label: "Gemini CLI",  hex: "#06b6d4", icon: Sparkles },
  antigravity: { key: "antigravity", label: "Antigravity", hex: "#10b981", icon: Orbit },
  qwen:        { key: "qwen",        label: "Qwen CLI",    hex: "#3b82f6", icon: Cpu },
  vibe:        { key: "vibe",        label: "Vibe",        hex: "#f472b6", icon: Zap },
  cursor:      { key: "cursor",      label: "Cursor",      hex: "#60a5fa", icon: MousePointer2 },
  copilot:     { key: "copilot",     label: "Copilot",     hex: "#6366f1", icon: GitBranch },
  opencode:    { key: "opencode",    label: "OpenCode",    hex: "#f59e0b", icon: Code2 },
  hermes:      { key: "hermes",      label: "Hermes Agent", hex: "#eab308", icon: HermesIcon },
  grok:        { key: "grok",        label: "Grok Build",  hex: "#d4d4d8", icon: GrokIcon },
  openai_compat: { key: "openai_compat", label: "OpenAI-compatible server", hex: "#14b8a6", icon: Server },
  cline:       { key: "cline",       label: "Cline",       hex: "#7c3aed", icon: Bot },
  smallcode:   { key: "smallcode",   label: "SmallCode",   hex: "#0d9488", icon: Boxes },
  pi:          { key: "pi",          label: "Pi",          hex: "#fafafa", icon: PiIcon },
  muse:        { key: "muse",        label: "Muse Code",   hex: "#2563eb", icon: MuseIcon },
  prime:       { key: "prime",       label: "Prime Agent", hex: "#D4FF47", icon: PrimeIcon },
  dsh:         { key: "dsh",         label: "DeepSeek Harness", hex: "#4D6BFE", icon: DshIcon },
  // Qoder's mark is white-on-black, so the tint follows the other monochrome
  // brands (grok, pi) rather than inventing a colour it doesn't use.
  qoder:       { key: "qoder",       label: "Qoder",       hex: "#e4e4e7", icon: Boxes },
  // Mainland-China edition of Qoder; same transcript shape, split onto its
  // own tile. A warm accent separates it from the international monochrome mark.
  "qoder-cn":  { key: "qoder-cn",    label: "Qoder CN",    hex: "#e14d2f", icon: Boxes },
  // Z.ai's mark is a white sliced Z on black, so ZCode takes Qoder's neutral
  // treatment: a near-white hex plus a theme-aware `--agent-zcode` override.
  zcode:       { key: "zcode",       label: "ZCode",       hex: "#e4e4e7", icon: SquareTerminal },
  // Kimi's mark is black-on-white (Moonshot AI), the mirror of Qoder's, so it
  // gets the same theme-aware tint treatment with a dark hex rather than a
  // blue that would collide with muse/dsh/qwen.
  kimi:        { key: "kimi",        label: "Kimi Code",   hex: "#18181b", icon: Moon },
  // Oh My Pi's mark is monochrome, so it takes the same theme-aware neutral
  // treatment as qoder/zcode: a near-white hex plus a `--agent-omp` override.
  omp:         { key: "omp",         label: "Oh My Pi",    hex: "#e4e4e7", icon: OmpIcon },
};

const FALLBACK: AgentMeta = {
  key: "claude", label: "Unknown", hex: "#64748b", icon: Terminal,
};

export function getAgent(key: string | undefined | null): AgentMeta {
  if (!key) return FALLBACK;
  return (AGENTS as Record<string, AgentMeta>)[key] ?? { ...FALLBACK, label: key };
}

export const ALL_AGENT_KEYS = Object.keys(AGENTS) as AgentKey[];
