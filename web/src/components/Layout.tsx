import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  LayoutDashboard,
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
  Menu,
  Sun,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCcw,
  Route,
  Settings,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { GuardrailAlert, ProxyMode } from '../lib/types';

export type NavTab =
  | 'dashboard'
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
  serverVersion?: string;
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
  serverVersion = '1.0.0',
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
  const [light, setLight] = useState(() => document.documentElement.classList.contains('light'));
  const toggleTheme = () => {
    document.documentElement.classList.toggle('light', !light);
    document.documentElement.classList.toggle('dark', light);
    setLight(!light);
    try { localStorage.setItem('glassbox.theme', light ? 'dark' : 'light'); } catch { /* Session only */ }
  };
  const [copied, setCopied] = useState(false);
  const [bellOpen, setBellOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const bellRef = useRef<HTMLDivElement | null>(null);

  const proxyUrl = `${window.location.origin}/v1`;
  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

  // Close Alerts Bell popover on outside click or Escape
  useEffect(() => {
    if (!bellOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (bellRef.current && !bellRef.current.contains(e.target as Node)) {
        setBellOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setBellOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [bellOpen]);

  // Close mobile nav on Escape
  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileNavOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen]);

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
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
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

  const handleNavClick = (tab: NavTab) => {
    onTabChange(tab);
    setMobileNavOpen(false);
  };

  const renderSidebarContent = (compact: boolean) => (
    <>
      <div className="h-14 px-3.5 flex items-center justify-between gap-2 border-b border-slate-800/80 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center shadow-[0_0_20px_rgba(34,211,238,0.12)] shrink-0">
            <svg
              viewBox="0 0 24 24"
              className="w-4.5 h-4.5 text-cyan-400"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <path d="M12 2L21 7V17L12 22L3 17V7L12 2Z" />
              <path d="M12 2V12M12 12L21 7M12 12L3 7M12 12V22" strokeOpacity="0.5" />
            </svg>
          </div>
          {!compact && (
            <div className="min-w-0">
              <div className="font-semibold text-sm tracking-tight text-white flex items-center gap-1.5">
                Glassbox
                <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/25">
                  v{serverVersion.replace(/^v/, '')}
                </span>
              </div>
              <div className="text-[11px] text-slate-400 truncate">AI Agent X-Ray Proxy</div>
            </div>
          )}
        </div>

        {/* Mobile close or Desktop collapse */}
        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          aria-label="Close navigation menu"
          className="md:hidden p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
        {!compact && (
          <button
            type="button"
            onClick={() => setSidebarCollapsed(true)}
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
            className="hidden md:inline-flex p-1.5 rounded-lg text-slate-500 hover:text-slate-200 hover:bg-slate-800/70 cursor-pointer"
          >
            <PanelLeftClose className="w-4 h-4" />
          </button>
        )}
      </div>

      <nav aria-label="Primary navigation" className="p-2 space-y-1 flex-1 overflow-y-auto">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNavClick(item.id)}
              title={compact ? item.label : undefined}
              aria-current={active ? 'page' : undefined}
              aria-label={compact ? item.label : undefined}
              className={`w-full flex items-center ${
                compact ? 'justify-center px-2' : 'justify-between px-3'
              } py-2 rounded-lg text-sm transition-colors cursor-pointer relative ${
                active
                  ? 'bg-cyan-500/12 text-cyan-200 border border-cyan-500/25 font-medium'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50 border border-transparent'
              }`}
            >
              <span className="flex items-center gap-2.5 truncate">
                <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-cyan-400' : 'text-slate-500'}`} />
                {!compact && <span className="truncate">{item.label}</span>}
              </span>
              {!compact && item.badge !== undefined && (
                <span
                  className={`text-[10px] font-mono px-1.5 py-0.5 rounded-md ${
                    item.badgeTone ?? 'bg-slate-800 text-slate-300'
                  }`}
                >
                  {item.badge}
                </span>
              )}
              {compact && item.badge !== undefined && item.id === 'breakpoints' && (
                <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-rose-400 animate-pulse" />
              )}
            </button>
          );
        })}
      </nav>

      {/* Footer quick status */}
      <div className="p-2.5 border-t border-slate-800/80 space-y-2 shrink-0">
        {compact ? (
          <div className="flex flex-col items-center gap-2">
            <span
              title={sseConnected ? 'Live Stream: Connected' : 'Live Stream: Reconnecting'}
              className={`w-2.5 h-2.5 rounded-full ${
                sseConnected ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400'
              }`}
            />
            <button
              type="button"
              onClick={() => setSidebarCollapsed(false)}
              aria-label="Expand sidebar"
              title="Expand sidebar"
              className="p-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 cursor-pointer"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onOpenSettings}
              aria-label="Open Settings, DB and Security"
              title="Settings, DB & Security"
              className="p-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 cursor-pointer"
            >
              <Settings className="w-4 h-4 text-slate-400" />
            </button>
          </div>
        ) : (
          <>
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
              type="button"
              onClick={() => {
                setMobileNavOpen(false);
                onOpenSettings();
              }}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-medium bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 transition-colors cursor-pointer"
            >
              <Settings className="w-3.5 h-3.5 text-slate-400" />
              Settings, DB & Security
            </button>
          </>
        )}
      </div>
    </>
  );

  return (
    <div className="h-dvh overflow-hidden flex bg-[#07090e] text-slate-100">
      {/* Desktop Sidebar */}
      <aside
        className={`hidden md:flex shrink-0 h-full border-r border-slate-800/80 bg-[#0a0d14] flex-col transition-all ${
          sidebarCollapsed ? 'w-16' : 'w-60'
        }`}
      >
        {renderSidebarContent(sidebarCollapsed)}
      </aside>

      {/* Mobile Drawer Sidebar */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-50 md:hidden flex bg-black/70 backdrop-blur-xs"
          onClick={() => setMobileNavOpen(false)}
        >
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Navigation menu"
            onClick={(e) => e.stopPropagation()}
            className="w-64 max-w-[80vw] h-full border-r border-slate-800 bg-[#0a0d14] flex flex-col shadow-2xl"
          >
            {renderSidebarContent(false)}
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        {/* Top Header */}
        <header className="h-14 px-3 sm:px-5 border-b border-slate-800/80 bg-[#0a0d14]/85 backdrop-blur flex items-center justify-between gap-2.5 shrink-0 relative z-20">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="md:hidden p-2 rounded-lg bg-slate-900 border border-slate-800 text-slate-300 hover:text-white cursor-pointer shrink-0"
            >
              <Menu className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={handleCopy}
              aria-label="Copy OpenAI-compatible proxy base URL"
              title="Copy OpenAI-compatible proxy base URL"
              className="flex items-center gap-2 px-2.5 py-1 rounded-md bg-slate-900 border border-slate-800 hover:border-cyan-500/40 text-xs font-mono text-slate-300 transition-colors cursor-pointer min-w-0"
            >
              <span className="text-slate-500 hidden sm:inline">PROXY</span>
              <span className="text-cyan-300 truncate max-w-[140px] sm:max-w-[210px]">{proxyUrl}</span>
              {copied ? (
                <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              ) : (
                <Copy className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              )}
            </button>

            <button
              type="button"
              onClick={onOpenCommandPalette}
              aria-label="Open Command Palette"
              className="hidden sm:flex items-center gap-2 px-2.5 py-1 rounded-md bg-slate-900/90 border border-slate-800 hover:border-slate-700 text-xs text-slate-400 hover:text-slate-200 cursor-pointer shrink-0"
            >
              <Command className="w-3.5 h-3.5 text-slate-500" />
              <span>Command</span>
              <kbd className="text-[10px] font-mono px-1 py-0.2 rounded bg-slate-800 text-slate-300">
                {isMac ? '⌘K' : 'Ctrl+K'}
              </kbd>
            </button>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button className="theme-toggle" onClick={toggleTheme}
              aria-label={light ? 'Switch to dark theme' : 'Switch to light theme'}
              title={light ? 'Dark theme' : 'Light theme'}>
              {light ? <Moon size={16}/> : <Sun size={16}/>}
            </button>
            {/* Quick Mode Switcher */}
            <div className="hidden lg:flex items-center bg-slate-900 border border-slate-800 rounded-lg p-0.5">
              {MODE_OPTIONS.map((m) => {
                const active = proxyMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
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
            <div className="relative" ref={bellRef}>
              <button
                type="button"
                onClick={() => setBellOpen((o) => !o)}
                aria-label={`Guardrail Alerts (${unreadAlertsCount} unread)`}
                aria-expanded={bellOpen}
                aria-haspopup="menu"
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
                <div
                  role="menu"
                  aria-label="Recent guardrail alerts"
                  className="absolute right-0 mt-2 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-slate-800 bg-[#0b1019] shadow-2xl p-3 space-y-2 z-50"
                >
                  <div className="flex items-center justify-between text-xs font-semibold text-white">
                    <span>Guardrail Alerts ({unreadAlertsCount} unread)</span>
                    <button
                      type="button"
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
                          type="button"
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
              type="button"
              onClick={onSeedDemo}
              disabled={seeding}
              className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 transition-colors disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{seeding ? 'Seeding...' : 'Seed Demo'}</span>
            </button>
          </div>
        </header>

        <main key={activeTab} className="flex-1 overflow-auto p-3 sm:p-5">{children}</main>
      </div>
    </div>
  );
}
