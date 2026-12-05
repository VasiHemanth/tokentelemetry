import type { SVGProps } from "react";
import {
  Antigravity, ClaudeCode, Cline, Codex, Copilot, Cursor, GeminiCLI, Grok,
  HermesAgent, Kimi, OpenCode, Qoder, Qwen, ZAI,
} from "@lobehub/icons";
import { getAgent, type AgentKey } from "@/lib/agents";
import OmpIcon from "@/components/icons/OmpIcon";

type LogoProps = Pick<SVGProps<SVGSVGElement>, "className" | "aria-hidden"> & {
  agent: string;
  size?: number;
  decorative?: boolean;
  /** Draw the brand's own colours instead of inheriting the current text colour. */
  color?: boolean;
};

/**
 * Brand marks for connected coding agents. Lobe Icons supplies MIT-licensed
 * local SVG components for the public brands; proprietary/local integrations
 * retain their original TokenTelemetry marks as an explicit fallback.
 */
/**
 * Brands whose Lobe mark ships a full-colour variant. The rest — Cursor, Grok,
 * OpenCode, Cline, Hermes, ZCode — are monochrome marks by design; for those, `color`
 * tints the mark with the brand's own hex rather than inventing a palette, so
 * the prop means "the brand's colours" for every agent either way.
 */
const COLOR_MARKS = {
  claude: ClaudeCode.Color,
  codex: Codex.Color,
  gemini: GeminiCLI.Color,
  antigravity: Antigravity.Color,
  qwen: Qwen.Color,
  copilot: Copilot.Color,
  qoder: Qoder.Color,
  "qoder-cn": Qoder.Color,
  kimi: Kimi.Color,
} as const;

export function AgentLogo({ agent, size = 16, decorative = true, className, color = false }: LogoProps) {
  const meta = getAgent(agent);
  // Monochrome brand marks (near-white Grok, Pi, Qoder, ZCode; near-black Kimi)
  // are stored in globals.css as theme-aware `--agent-<key>` variables so a
  // light-mode build re-tints them to something visible instead of a white glyph
  // on a white surface (or Kimi's black glyph on a black one). These brands are
  // always tinted — even when `color` is false — because inheriting
  // `currentColor` from a container that uses the brand hex would leave them
  // invisible against a background of their own tone.
  const isLightBrand = agent === "grok" || agent === "pi" || agent === "qoder"
    || agent === "qoder-cn"
    || agent === "zcode" || agent === "kimi" || agent === "omp";
  const brandColor = isLightBrand ? `var(--agent-${agent})` : meta.hex;
  const applyTint = color || isLightBrand;
  const props = {
    "aria-hidden": decorative ? true : undefined,
    className,
    size,
    title: decorative ? undefined : meta.label,
    // Lobe's monochrome marks fill with currentColor, so the brand hex reaches
    // them through `style`. A full-colour mark ignores it, which is correct.
    ...(applyTint ? { style: { color: brandColor } } : {}),
  };

  const ColorMark = color ? COLOR_MARKS[agent as keyof typeof COLOR_MARKS] : undefined;
  if (ColorMark) return <ColorMark {...props} />;

  switch (agent as AgentKey) {
    case "claude": return <ClaudeCode {...props} />;
    case "codex": return <Codex {...props} />;
    case "gemini": return <GeminiCLI {...props} />;
    case "antigravity": return <Antigravity {...props} />;
    case "qwen": return <Qwen {...props} />;
    case "cursor": return <Cursor {...props} />;
    case "copilot": return <Copilot {...props} />;
    case "opencode": return <OpenCode {...props} />;
    case "hermes": return <HermesAgent {...props} />;
    case "grok": return <Grok {...props} />;
    case "cline": return <Cline {...props} />;
    case "qoder":
    case "qoder-cn": return <Qoder {...props} />;
    case "zcode": return <ZAI {...props} />;
    case "kimi": return <Kimi {...props} />;
    // OMP has no Lobe mark. Its real brand mark is a filled monochrome glyph
    // that inherits `currentColor`, so the theme-aware `--agent-omp` tint from
    // `isLightBrand` applies (and the default branch's literal `meta.hex` cannot
    // force a colour that is invisible on the light theme).
    case "omp": return <OmpIcon {...props} />;
    default: {
      const Fallback = meta.icon;
      return <Fallback {...props} color={meta.hex} />;
    }
  }
}
