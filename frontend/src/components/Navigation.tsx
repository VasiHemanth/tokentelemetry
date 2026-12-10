"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useSyncExternalStore } from "react";
import {
  LayoutDashboard, Folder, History, BarChart3, Activity, Settings2,
  PanelLeftOpen, PanelLeftClose, Zap, ChevronDown, Radar,
} from "lucide-react";
import { useResource } from "@/lib/api";
import { ALL_AGENT_KEYS, getAgent } from "@/lib/agents";
import { AgentLogo } from "@/components/icons/AgentLogo";
import { cn } from "@/lib/cn";
import { clearPageState } from "@/lib/pageState";
import { ThemeToggle } from "./ThemeToggle";
import NotificationBell from "./notifications/NotificationBell";
import QuotaIndicator from "./QuotaIndicator";
import HermesIcon from "./icons/HermesIcon";

interface NavigationProps {
  isCollapsed: boolean;
  setIsCollapsed: (collapsed: boolean) => void;
}

const LINKS = [
  { name: "Dashboard", href: "/",         icon: LayoutDashboard },
  { name: "Projects",  href: "/projects", icon: Folder },
  { name: "Recall",    href: "/recall",   icon: History },
  { name: "Analytics", href: "/analytics", icon: BarChart3 },
  { name: "Spend watch", href: "/spend-watch", icon: Radar },
  { name: "Local Models", href: "/local-models", icon: Zap },
];

const subscribeViewport = (notify: () => void) => {
  const media = window.matchMedia("(max-width: 767px)");
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
};
const narrowViewport = () => window.matchMedia("(max-width: 767px)").matches;

export default function Navigation({ isCollapsed: preferredCollapsed, setIsCollapsed }: NavigationProps) {
  const narrow = useSyncExternalStore(subscribeViewport, narrowViewport, () => false);
  const isCollapsed = preferredCollapsed || narrow;
  const pathname = usePathname();
  const { data: availableAgents = [] } = useResource<string[]>("/agents", { initial: [] });

  return (
    <nav
      className={cn(
        "sticky top-0 z-[100] h-screen shrink-0 flex flex-col p-3 transition-[width] duration-300 ease-out",
        "bg-[var(--tt-panel)] border-r border-[var(--tt-border)]",
        isCollapsed ? "w-[72px]" : "w-64",
      )}
    >
      {/* Brand */}
      <div className={cn("shrink-0 flex items-center gap-3 px-2 py-3 mb-3", isCollapsed && "justify-center px-0")}>
        <div className="relative h-8 w-8 grid place-items-center rounded-[var(--tt-radius)] bg-gradient-to-br from-[var(--tt-brand)] to-[var(--tt-brand-deep)] shadow-[0_0_20px_-4px_var(--tt-brand-glow)]">
          <Activity className="text-white" size={16} strokeWidth={2.5} />
        </div>
        {!isCollapsed && (
          <div className="min-w-0">
            <div className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--tt-fg)] leading-tight">
              TokenTelemetry
            </div>
            <div className="text-[10px] tracking-[0.18em] uppercase text-[var(--tt-fg-dim)] leading-tight">
              Agent observability
            </div>
          </div>
        )}
      </div>

      {/* Scrolls, so a long agent list can never push the controls below the
          fold. The collapse button in particular has to stay reachable — with
          19 agents connected it was pushed off-screen entirely. */}
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col -mx-1 px-1">
        {/* Links */}
        <div className="space-y-0.5">
          {[
            ...LINKS,
            ...(availableAgents.includes("hermes")
              ? [{ name: "Hermes Agent", href: "/hermes", icon: HermesIcon as typeof LayoutDashboard }]
              : []),
          ].map((link) => (
            <NavLink key={link.name} link={link} pathname={pathname} isCollapsed={isCollapsed} />
          ))}
        </div>

        {/* Connected agents */}
        <div className="mt-auto pt-3">
          {!isCollapsed && availableAgents.length > 0 && (
            <details className="group rounded-[var(--tt-radius-lg)] border border-[var(--tt-border)] bg-[var(--tt-sunken)] p-3">
              <summary className="cursor-pointer text-[12px] font-medium text-[var(--tt-fg-muted)] flex items-center justify-between">
                <span>Connected</span>
                <span className="flex items-center gap-2 tabular text-[var(--tt-fg-muted)]">{availableAgents.length}<ChevronDown size={14} className="transition-transform group-open:rotate-180" /></span>
              </summary>
              <div className="mt-3 grid grid-cols-1 gap-2 max-h-[34vh] overflow-y-auto">
                {availableAgents.map((k) => {
                  if (!ALL_AGENT_KEYS.includes(k as never)) return null;
                  const meta = getAgent(k);
                  return (
                    <div key={k} className="flex items-center gap-2 text-[12px] text-[var(--tt-fg-muted)]">
                      <AgentLogo agent={k} size={13} />
                      <span className="truncate">{meta.label}</span>
                    </div>
                  );
                })}
              </div>
            </details>
          )}
        </div>
      </div>

      {/* Always reachable, whatever the roster does above. */}
      <div className="shrink-0 space-y-3 pt-3">
        <QuotaIndicator collapsed={isCollapsed} />
        <NotificationBell collapsed={isCollapsed} />

        <NavLink
          link={{ name: "Settings", href: "/settings", icon: Settings2 }}
          pathname={pathname}
          isCollapsed={isCollapsed}
        />

        <ThemeToggle collapsed={isCollapsed} />

        <button
          onClick={() => setIsCollapsed(!isCollapsed)}
          disabled={narrow}
          aria-label={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          className={cn(
            "w-full flex items-center justify-center gap-2 rounded-[var(--tt-radius)] py-2 text-[var(--tt-fg-dim)] hover:text-[var(--tt-fg)] hover:tt-tint-1 transition-colors border border-transparent hover:border-[var(--tt-border)]",
          )}
        >
          {isCollapsed
            ? <PanelLeftOpen size={16} />
            : (<><PanelLeftClose size={14} /><span className="text-[10px] uppercase tracking-[0.18em]">Collapse</span></>)}
        </button>
      </div>
    </nav>
  );
}

type NavLinkItem = { name: string; href: string; icon: typeof LayoutDashboard };

function NavLink({ link, pathname, isCollapsed }: {
  link: NavLinkItem; pathname: string; isCollapsed: boolean;
}) {
  const Icon = link.icon;
  const isActive = pathname === link.href || (link.href !== "/" && pathname.startsWith(link.href));
  return (
    <Link
      href={link.href}
      title={isCollapsed ? link.name : undefined}
      onClick={() => {clearPageState()}}
      className={cn(
        "relative flex items-center gap-3 rounded-[var(--tt-radius)] px-2.5 py-2 text-[13px] font-medium transition-colors",
        isActive
          ? "tt-tint-1 text-[var(--tt-fg)]"
          : "text-[var(--tt-fg-muted)] hover:text-[var(--tt-fg)] hover:tt-tint-1",
        isCollapsed && "justify-center",
      )}
    >
      {isActive && (
        <span
          aria-hidden
          className="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-r-full bg-[var(--tt-brand)] shadow-[0_0_10px_var(--tt-brand-glow)]"
        />
      )}
      <Icon size={16} strokeWidth={isActive ? 2.25 : 1.75} className={isActive ? "text-[var(--tt-brand)]" : ""} />
      {!isCollapsed && <span>{link.name}</span>}
    </Link>
  );
}
