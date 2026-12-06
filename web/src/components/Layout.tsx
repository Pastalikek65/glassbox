import React, { useState } from 'react';
import {
  Activity,
  BarChart3,
  Bell,
  BookMarked,
  Bug,
  Check,
  Columns2,
  Command,
  Copy,
  Database,
  Flame,
  FlaskConical,
  GitBranch,
  History,
  RotateCcw,
  Route,
  Settings,
  ShieldAlert,
} from 'lucide-react';
import type { GuardrailAlert, ProxyMode } from '../lib/types';

export type NavTab =
  | 'traces'
  | 'sessions'
  | 'breakpoints'
  | 'gateway'
  | 'compare'
  | 'replay'
  | 'prompts'
  | 'evals'
  | 'guardrails'
  | 'chaos'
  | 'analytics';

interface LayoutProps {
  activeTab: NavTab;
  onTabChange: (tab: NavTab) => void;
  proxyMode: ProxyMode;
  onModeChange: (mode: ProxyMode) => void;
  sseConnected: boolean;
  traceCount: number;
  sessionCount: number;
  warningCount: number;
  unreadAlertsCount: number;
  pendingBreakpointsCount: number;
  routingEnabled?: boolean;
  recentAlerts: GuardrailAlert[];
  onSeedDemo: () => void;
  onOpenSettings: () => void;
  onOpenCommandPalette: () => void;
  seeding: boolean;
  children: React.ReactNode;
}

const MODE_OPTIONS: Array<{ id: ProxyMode; label: string; color: string }> = [
  { id: 'passthrough', label: 'Passthrough', color: 'text-emerald-300' },
  { id: 'record', label: 'Record', color: 'text-cyan-300' },
  { id: 'replay', label: 'Replay Cache', color: 'text-sky-300' },
  { id: 'chaos', label: 'Chaos', color: 'text-orange-300' },
];

export function Layout({
  activeTab,
  onTabChange,
  proxyMode,
  onModeChange,
  sseConnected,
  traceCount,
  sessionCount,
  warningCount,
  unreadAlertsCount,
  pendingBreakpointsCount,
  routingEnabled,
  recentAlerts,
  onSeedDemo,
  onOpenSettings,
  onOpenCommandPalette,
  seeding,
  children,
}: LayoutProps) {
  const [copied, setCopied] = useState(false);
  const [bellOpen, setBellOpen] = useState(false);
  const proxyUrl = `${window.location.origin}/v1`;

  const handleCopy = () => {
    navigator.clipboard?.writeText(proxyUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const navItems: Array<{
    id: NavTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: string | number;
    badgeTone?: string;
  }> = [
    { id: 'traces', label: 'Live Traces', icon: Activity, badge: traceCount },
    { id: 'sessions', label: 'Agent Sessions', icon: GitBranch, badge: sessionCount },
    {
      id: 'breakpoints',
      label: 'Breakpoints',
      icon: Bug,
      badge: pendingBreakpointsCount > 0 ? pendingBreakpointsCount : undefined,
      badgeTone:
        'bg-rose-500/25 text-rose-200 border border-rose-500/40 animate-pulse',
    },
    {
      id: 'gateway',
      label: 'Gateway & Routing',
      icon: Route,
      badge: routingEnabled ? 'ON' : undefined,
      badgeTone: 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/30',
    },
    { id: 'compare', label: 'Compare Diff', icon: Columns2 },
    { id: 'replay', label: 'Time-Travel Replay', icon: History },
    { id: 'prompts', label: 'Prompt Library', icon: BookMarked },
    { id: 'evals', label: 'CI Eval Studio', icon: FlaskConical },
    {
      id: 'guardrails',
      label: 'Guardrails & Alerts',
      icon: ShieldAlert,
      badge: unreadAlertsCount > 0 ? unreadAlertsCount : undefined,
      badgeTone: 'bg-rose-500/20 text-rose-300 border border-rose-500/30',
    },
    {
      id: 'chaos',
      label: 'Chaos & Cassettes',
      icon: proxyMode === 'chaos' ? Flame : Database,
      badge: proxyMode !== 'passthrough' ? proxyMode.toUpperCase() : undefined,
      badgeTone:
        proxyMode === 'chaos'
          ? 'bg-orange-500/20 text-orange-300'
          : 'bg-cyan-500/20 text-cyan-300',
    },
    {
      id: 'analytics',
      label: 'Cost & Analytics',
      icon: BarChart3,
      badge: warningCount > 0 ? `${warningCount}!` : undefined,
      badgeTone: 'bg-amber-500/20 text-amber-300',
    },
  ];

  return (
    <div className="h-screen overflow-hidden flex bg-[#07090e] text-slate-100">
      {/* Sidebar */}
      <aside className="w-60 shrink-0 h-full border-r border-slate-800/80 bg-[#0a0d14] flex flex-col">
        <div className="h-14 px-4 flex items-center gap-2.5 border-b border-slate-800/80">
          <div className="w-8 h-8 rounded-lg bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center shadow-[0_0_20px_rgba(34,211,238,0.12)]">
            <svg viewBox="0 0 24 24" className="w-4.5 h-4.5 text-cyan-400" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 2L21 7V17L12 22L3 17V7L12 2Z" />
              <path d="M12 2V12M12 12L21 7M12 12L3 7M12 12V22" strokeOpacity="0.5" />
            </svg>
          </div>
          <div>
            <div className="font-semibold text-sm tracking-tight text-white flex items-center gap-1.5">
              Glassbox
              <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/25">
                v1.0
              </span>
            </div>
            <div className="text-[11px] text-slate-400">AI Agent X-Ray Proxy</div>
          </div>
        </div>

        <nav className="p-2.5 space-y-1 flex-1 overflow-y-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => onTabChange(item.id)}
                className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-sm transition-colors cursor-pointer ${
                  active
                    ? 'bg-cyan-500/12 text-cyan-200 border border-cyan-500/25 font-medium'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50 border border-transparent'
                }`}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-cyan-400' : 'text-slate-500'}`} />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.badge !== undefined && (
                  <span
                    className={`text-[10px] font-mono px-1.5 py-0.5 rounded-md ${
                      item.badgeTone ?? 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Footer quick status */}
        <div className="p-3 border-t border-slate-800/80 space-y-2.5">
          <div className="rounded-lg bg-slate-900/80 border border-slate-800 p-2.5 text-xs space-y-1.5">
            <div className="flex items-center justify-between text-slate-400">
              <span>Live Stream</span>
              <span className="flex items-center gap-1.5">
                <span
                  className={`w-2 h-2 rounded-full ${
                    sseConnected ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400'
                  }`}
                />
                <span className={sseConnected ? 'text-emerald-300' : 'text-rose-300'}>
                  {sseConnected ? 'Connected' : 'Reconnecting'}
                </span>
              </span>
            </div>
            <div className="text-[11px] text-slate-500 font-mono truncate">
              OpenAI · Anthropic · OTLP · MCP
            </div>
          </div>

          <button
            onClick={onOpenSettings}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-medium bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 transition-colors cursor-pointer"
          >
            <Settings className="w-3.5 h-3.5 text-slate-400" />
            Settings, DB & Security
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        {/* Top Header */}
        <header className="h-14 px-5 border-b border-slate-800/80 bg-[#0a0d14]/85 backdrop-blur flex items-center justify-between gap-3 shrink-0 relative z-20">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              onClick={handleCopy}
              title="Copy OpenAI-compatible proxy base URL"
              className="flex items-center gap-2 px-2.5 py-1 rounded-md bg-slate-900 border border-slate-800 hover:border-cyan-500/40 text-xs font-mono text-slate-300 transition-colors cursor-pointer"
            >
              <span className="text-slate-500">PROXY</span>
              <span className="text-cyan-300 truncate max-w-[210px]">{proxyUrl}</span>
              {copied ? (
                <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              ) : (
                <Copy className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              )}
            </button>

            <button
              onClick={onOpenCommandPalette}
              className="hidden sm:flex items-center gap-2 px-2.5 py-1 rounded-md bg-slate-900/90 border border-slate-800 hover:border-slate-700 text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              <Command className="w-3.5 h-3.5 text-slate-500" />
              <span>Command</span>
              <kbd className="text-[10px] font-mono px-1 py-0.2 rounded bg-slate-800 text-slate-300">
                Ctrl+K
              </kbd>
            </button>
          </div>

          <div className="flex items-center gap-2.5">
            {/* Quick Mode Switcher */}
            <div className="hidden md:flex items-center bg-slate-900 border border-slate-800 rounded-lg p-0.5">
              {MODE_OPTIONS.map((m) => {
                const active = proxyMode === m.id;
                return (
                  <button
                    key={m.id}
                    onClick={() => onModeChange(m.id)}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                      active
                        ? `bg-slate-800 ${m.color} shadow-sm`
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>

            {/* Alerts Bell */}
            <div className="relative">
              <button
                onClick={() => setBellOpen(!bellOpen)}
                title="Guardrail Alerts"
                className="relative p-2 rounded-lg bg-slate-900 border border-slate-800 hover:border-slate-700 text-slate-300 cursor-pointer"
              >
                <Bell className="w-4 h-4" />
                {unreadAlertsCount > 0 && (
                  <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold flex items-center justify-center">
                    {unreadAlertsCount}
                  </span>
                )}
              </button>

              {bellOpen && (
                <div className="absolute right-0 mt-2 w-80 rounded-xl border border-slate-800 bg-[#0b1019] shadow-2xl p-3 space-y-2 z-50">
                  <div className="flex items-center justify-between text-xs font-semibold text-white">
                    <span>Guardrail Alerts ({unreadAlertsCount} unread)</span>
                    <button
                      onClick={() => {
                        setBellOpen(false);
                        onTabChange('guardrails');
                      }}
                      className="text-cyan-400 hover:underline cursor-pointer"
                    >
                      Manage
                    </button>
                  </div>
                  {recentAlerts.length === 0 ? (
                    <div className="text-xs text-slate-500 py-3 text-center">
                      No active alerts.
                    </div>
                  ) : (
                    <div className="space-y-1.5 max-h-56 overflow-y-auto">
                      {recentAlerts.slice(0, 5).map((a) => (
                        <button
                          key={a.id}
                          onClick={() => {
                            setBellOpen(false);
                            onTabChange('guardrails');
                          }}
                          className="w-full text-left rounded-lg bg-slate-900/70 border border-slate-800 p-2 text-xs hover:border-slate-700 cursor-pointer"
                        >
                          <div className="font-medium text-amber-200 truncate">{a.title}</div>
                          <div className="text-[11px] text-slate-400 truncate mt-0.5">
                            {a.message}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <button
              onClick={onSeedDemo}
              disabled={seeding}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 transition-colors disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {seeding ? 'Seeding...' : 'Seed Demo'}
            </button>
          </div>
        </header>

        <main className="flex-1 overflow-auto p-5">{children}</main>
      </div>
    </div>
  );
}
