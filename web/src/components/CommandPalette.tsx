import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  LayoutDashboard,
  BarChart3,
  BookMarked,
  Bug,
  Columns2,
  Database,
  Download,
  Flame,
  FlaskConical,
  GitBranch,
  History,
  Route,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { downloadAuthorizedFile } from '../lib/api';
import type { ProxyMode, SessionSummary, TraceSummary } from '../lib/types';
import type { NavTab } from './Layout';

interface CommandAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: React.ComponentType<{ className?: string }>;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  traces: TraceSummary[];
  sessions: SessionSummary[];
  onNavigate: (tab: NavTab) => void;
  onSelectTraceReplay: (traceId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onSwitchMode: (mode: ProxyMode) => void;
  onSeedDemo: () => void;
  onOpenSettings: () => void;
  onNotify?: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}

export function CommandPalette({
  open,
  onClose,
  traces,
  sessions,
  onNavigate,
  onSelectTraceReplay,
  onSelectSession,
  onSwitchMode,
  onSeedDemo,
  onOpenSettings,
  onNotify,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setCursor(0);
    }
  }, [open]);

  const actions = useMemo<CommandAction[]>(() => {
    const triggerExport = (format: 'otlp' | 'html' | 'har' | 'markdown', filename: string) => {
      void downloadAuthorizedFile(`/api/export?format=${format}`, filename)
        .then(() => {
          onNotify?.('success', `Exported ${filename}`);
        })
        .catch((err) => {
          onNotify?.('error', 'Export failed', (err as Error).message);
        });
    };

    const base: CommandAction[] = [
      { id: 'nav_dashboard', group: 'Views', label: 'Go to Dashboard', icon: LayoutDashboard, run: () => onNavigate('dashboard') },
      { id: 'nav_traces', group: 'Views', label: 'Go to Live Traces', icon: Activity, run: () => onNavigate('traces') },
      { id: 'nav_sessions', group: 'Views', label: 'Go to Agent Sessions Waterfall & DAG', icon: GitBranch, run: () => onNavigate('sessions') },
      { id: 'nav_breakpoints', group: 'Views', label: 'Go to Interactive Breakpoints', icon: Bug, run: () => onNavigate('breakpoints') },
      { id: 'nav_gateway', group: 'Views', label: 'Go to Gateway Routing, Failover & Pricing', icon: Route, run: () => onNavigate('gateway') },
      { id: 'nav_compare', group: 'Views', label: 'Go to Side-by-Side Trace Diff', icon: Columns2, run: () => onNavigate('compare') },
      { id: 'nav_replay', group: 'Views', label: 'Go to Time-Travel Prompt Debugger', icon: History, run: () => onNavigate('replay') },
      { id: 'nav_prompts', group: 'Views', label: 'Go to Versioned Prompt Library', icon: BookMarked, run: () => onNavigate('prompts') },
      { id: 'nav_evals', group: 'Views', label: 'Go to CI Eval Studio', icon: FlaskConical, run: () => onNavigate('evals') },
      { id: 'nav_guardrails', group: 'Views', label: 'Go to Guardrails & Alerts', icon: ShieldAlert, run: () => onNavigate('guardrails') },
      { id: 'nav_chaos', group: 'Views', label: 'Go to Chaos & Cassette Cache', icon: Database, run: () => onNavigate('chaos') },
      { id: 'nav_analytics', group: 'Views', label: 'Go to Cost & Telemetry Analytics', icon: BarChart3, run: () => onNavigate('analytics') },
      { id: 'mode_pass', group: 'Proxy Mode', label: 'Switch Mode: Passthrough', icon: Activity, run: () => onSwitchMode('passthrough') },
      { id: 'mode_rec', group: 'Proxy Mode', label: 'Switch Mode: Record Cassettes', icon: Database, run: () => onSwitchMode('record') },
      { id: 'mode_rep', group: 'Proxy Mode', label: 'Switch Mode: Deterministic Replay', icon: History, run: () => onSwitchMode('replay') },
      { id: 'mode_chaos', group: 'Proxy Mode', label: 'Switch Mode: Chaos Fault Injection', icon: Flame, run: () => onSwitchMode('chaos') },
      { id: 'act_seed', group: 'Actions', label: 'Seed Rich Multi-Agent Demo Data', icon: Sparkles, run: onSeedDemo },
      { id: 'act_settings', group: 'Actions', label: 'Open Settings, DB Retention & Security', icon: Settings, run: onOpenSettings },
      {
        id: 'act_otlp',
        group: 'Export',
        label: 'Download OpenTelemetry OTLP JSON',
        icon: Download,
        run: () => triggerExport('otlp', 'glassbox-traces-otlp.json'),
      },
      {
        id: 'act_html',
        group: 'Export',
        label: 'Download Standalone HTML Report',
        icon: Download,
        run: () => triggerExport('html', 'glassbox-report.html'),
      },
      {
        id: 'act_har',
        group: 'Export',
        label: 'Export HAR 1.2 (.har)',
        hint: 'HTTP Archive network trace bundle',
        icon: Download,
        run: () => triggerExport('har', 'glassbox-traces.har'),
      },
      {
        id: 'act_markdown',
        group: 'Export',
        label: 'Export Markdown (.md)',
        hint: 'Readable trace & session transcript',
        icon: Download,
        run: () => triggerExport('markdown', 'glassbox-traces.md'),
      },
    ];

    for (const s of sessions.slice(0, 8)) {
      base.push({
        id: `sess_${s.sessionId}`,
        group: 'Sessions',
        label: `Inspect Session: ${s.sessionId}`,
        hint: `${s.agentNames.join(', ')} (${s.traceCount} turns)`,
        icon: GitBranch,
        run: () => onSelectSession(s.sessionId),
      });
    }

    for (const t of traces.slice(0, 12)) {
      base.push({
        id: `tr_${t.id}`,
        group: 'Recent Traces',
        label: `Time-Travel Replay: ${t.id}`,
        hint: `${t.model} · ${t.previewInput.slice(0, 42)}`,
        icon: History,
        run: () => onSelectTraceReplay(t.id),
      });
    }

    return base;
  }, [
    traces,
    sessions,
    onNavigate,
    onSelectTraceReplay,
    onSelectSession,
    onSwitchMode,
    onSeedDemo,
    onOpenSettings,
    onNotify,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions.slice(0, 14);
    return actions
      .filter(
        (a) =>
          a.label.toLowerCase().includes(q) ||
          a.group.toLowerCase().includes(q) ||
          (a.hint && a.hint.toLowerCase().includes(q)),
      )
      .slice(0, 16);
  }, [actions, query]);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  useEffect(() => {
    itemRefs.current[cursor]?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => Math.min(Math.max(0, filtered.length - 1), c + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(0, c - 1));
    } else if (e.key === 'Enter' && filtered[cursor]) {
      e.preventDefault();
      filtered[cursor]!.run();
      onClose();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      className="fixed inset-0 z-[70] flex items-start justify-center pt-[12vh] bg-black/75 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-2xl border border-slate-700/80 bg-[#0b0f18] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-3 px-4 py-3 border-b border-slate-800">
          <Search className="w-4 h-4 text-cyan-400 shrink-0" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search commands, views, sessions, or traces"
            placeholder="Jump to view, trace, session, mode, or export..."
            className="flex-1 bg-transparent text-sm text-white placeholder:text-slate-500 focus:outline-none"
          />
          <kbd className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">
            ESC
          </kbd>
        </div>

        <div role="listbox" className="max-h-80 overflow-y-auto py-1.5">
          {filtered.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-slate-500">
              No matching commands or traces.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const selected = idx === cursor;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onMouseEnter={() => setCursor(idx)}
                  onClick={() => {
                    item.run();
                    onClose();
                  }}
                  className={`w-full px-4 py-2 flex items-center justify-between gap-3 text-left text-xs transition-colors cursor-pointer ${
                    selected
                      ? 'bg-cyan-500/15 text-cyan-100'
                      : 'text-slate-300 hover:bg-slate-800/40'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Icon
                      className={`w-4 h-4 shrink-0 ${
                        selected ? 'text-cyan-400' : 'text-slate-500'
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="font-medium truncate">{item.label}</div>
                      {item.hint && (
                        <div className="text-[11px] text-slate-500 font-mono truncate">
                          {item.hint}
                        </div>
                      )}
                    </div>
                  </div>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-900 text-slate-400 shrink-0">
                    {item.group}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="px-4 py-2 border-t border-slate-800 bg-slate-950/60 flex items-center justify-between text-[11px] text-slate-500 font-mono">
          <span>↑↓ Navigate · ↵ Execute</span>
          <span>Glassbox Command Palette</span>
        </div>
      </div>
    </div>
  );
}
