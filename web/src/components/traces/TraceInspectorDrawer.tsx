import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookMarked,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  GitBranch,
  History,
  Layers,
  Plus,
  ShieldAlert,
  Star,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { api, formatDuration, formatTokens, formatUsd } from '../../lib/api';
import { generateTraceSnippet, type SnippetLang } from '../../lib/snippets';
import type { TraceRecord } from '../../lib/types';
import { ProviderBadge, SeverityBadge, StatusBadge } from '../Badges';
import { JsonTreeViewer } from './JsonTreeViewer';
import { MarkdownRenderer } from './MarkdownRenderer';

interface TraceInspectorDrawerProps {
  trace: TraceRecord | null;
  loading: boolean;
  onClose: () => void;
  onUpdated: (trace: TraceRecord) => void;
  onDeleted: () => void;
  onOpenReplay: (traceId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onNotify: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}

type InspectorTab = 'conversation' | 'xray' | 'json' | 'snippets';

const CACHE_CONTROL_SNIPPET = 'cache_control: { "type": "ephemeral" }';

export function TraceInspectorDrawer({
  trace,
  loading,
  onClose,
  onUpdated,
  onDeleted,
  onOpenReplay,
  onOpenSession,
  onNotify,
}: TraceInspectorDrawerProps) {
  const [tab, setTab] = useState<InspectorTab>('conversation');
  const [renderMarkdown, setRenderMarkdown] = useState(true);
  const [showThinking, setShowThinking] = useState(true);
  const [snippetLang, setSnippetLang] = useState<SnippetLang>('curl');
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [copiedCacheControl, setCopiedCacheControl] = useState(false);
  const [expandedToolIdx, setExpandedToolIdx] = useState<number | null>(null);

  const [notesDraft, setNotesDraft] = useState('');
  const [newTag, setNewTag] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);

  useEffect(() => {
    setNotesDraft(trace?.notes ?? '');
    setNewTag('');
    setExpandedToolIdx(null);
  }, [trace?.id, trace?.notes]);

  // Close drawer on Escape
  useEffect(() => {
    if (!trace && !loading) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [trace, loading, onClose]);

  if (!trace && !loading) return null;

  const handleToggleStar = async () => {
    if (!trace) return;
    try {
      const updated = await api.updateTraceMeta(trace.id, { starred: !trace.starred });
      onUpdated(updated);
      onNotify('info', updated.starred ? 'Trace bookmarked' : 'Bookmark removed');
    } catch (err) {
      onNotify('error', 'Failed to update bookmark', (err as Error).message);
    }
  };

  const handleSaveNotes = async () => {
    if (!trace) return;
    setSavingMeta(true);
    try {
      const updated = await api.updateTraceMeta(trace.id, { notes: notesDraft });
      onUpdated(updated);
      onNotify('success', 'Trace notes saved');
    } catch (err) {
      onNotify('error', 'Failed to save notes', (err as Error).message);
    } finally {
      setSavingMeta(false);
    }
  };

  const handleAddTag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trace || !newTag.trim()) return;
    const clean = newTag.trim().toLowerCase();
    if (trace.tags.includes(clean)) {
      setNewTag('');
      return;
    }
    try {
      const updated = await api.updateTraceMeta(trace.id, { tags: [...trace.tags, clean] });
      onUpdated(updated);
      setNewTag('');
    } catch (err) {
      onNotify('error', 'Failed to add tag', (err as Error).message);
    }
  };

  const handleRemoveTag = async (tag: string) => {
    if (!trace) return;
    try {
      const updated = await api.updateTraceMeta(trace.id, {
        tags: trace.tags.filter((t) => t !== tag),
      });
      onUpdated(updated);
    } catch (err) {
      onNotify('error', 'Failed to remove tag', (err as Error).message);
    }
  };

  const handleSavePromptTemplate = async () => {
    if (!trace) return;
    const content = trace.systemPrompt || trace.messages.find((m) => m.role === 'user')?.content || '';
    if (!content.trim()) {
      onNotify('warn', 'No prompt text available on this trace');
      return;
    }
    try {
      await api.createPrompt({
        name: `${trace.agentName} (${trace.model})`,
        description: `Captured from trace ${trace.id}`,
        tags: Array.from(new Set([trace.provider, ...trace.tags.slice(0, 3)])),
        content,
        model: trace.model,
        temperature: trace.temperature,
        commitMessage: `Imported from ${trace.id}`,
      });
      onNotify('success', 'Saved to Prompt Library', `${trace.agentName} (${trace.model})`);
    } catch (err) {
      onNotify('error', 'Failed to save prompt template', (err as Error).message);
    }
  };

  const handleDelete = async () => {
    if (!trace) return;
    if (!window.confirm(`Delete trace ${trace.id}?`)) return;
    try {
      await api.deleteTrace(trace.id);
      onNotify('info', `Deleted trace ${trace.id}`);
      onDeleted();
      onClose();
    } catch (err) {
      onNotify('error', 'Failed to delete trace', (err as Error).message);
    }
  };

  const snippetText = trace ? generateTraceSnippet(trace, snippetLang) : '';
  const handleCopySnippet = () => {
    navigator.clipboard?.writeText(snippetText);
    setCopiedSnippet(true);
    setTimeout(() => setCopiedSnippet(false), 1600);
  };

  const handleCopyCacheControl = () => {
    navigator.clipboard?.writeText(CACHE_CONTROL_SNIPPET);
    setCopiedCacheControl(true);
    onNotify('info', 'Copied cache_control snippet');
    setTimeout(() => setCopiedCacheControl(false), 1600);
  };

  const cacheBreakWarning = trace?.warnings.find((w) => w.code === 'CACHE_PREFIX_BROKEN');
  const cacheControlWarnings =
    trace?.warnings.filter(
      (w) => w.code === 'CACHE_CONTROL_MISSED' || w.code === 'CACHE_CONTROL_INVALID',
    ) ?? [];
  const cacheReadTokens = trace?.cachedTokens ?? 0;
  const cacheWriteTokens = trace?.cacheCreationTokens ?? 0;
  const hasPromptCacheTokens = cacheReadTokens > 0 || cacheWriteTokens > 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={trace ? `Trace inspector for ${trace.id}` : 'Loading trace inspector'}
      className="fixed inset-0 z-40 flex justify-end bg-black/55 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl h-full bg-[#090d15] border-l border-slate-800 shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {loading || !trace ? (
          <div className="p-10 text-center text-sm text-slate-400">
            Loading trace details...
          </div>
        ) : (
          <>
            {/* Header */}
            <div className="px-5 py-3.5 border-b border-slate-800 bg-[#0b1019] flex items-start justify-between gap-3 shrink-0">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ProviderBadge provider={trace.provider} />
                  <span className="font-mono text-sm font-semibold text-white">
                    {trace.model}
                  </span>
                  <StatusBadge status={trace.status} httpStatus={trace.httpStatus} />
                  <span className="font-mono text-[11px] text-slate-500">{trace.id}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2.5 text-[11px] text-slate-400">
                  <span>
                    Agent: <strong className="text-slate-200">{trace.agentName}</strong>
                  </span>
                  <span>&middot;</span>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenSession(trace.sessionId);
                    }}
                    className="inline-flex items-center gap-1 font-mono text-cyan-300 hover:underline cursor-pointer"
                  >
                    <GitBranch className="w-3 h-3" />
                    {trace.sessionId}
                  </button>
                  <span>&middot;</span>
                  <span className="font-mono">{trace.endpoint}</span>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={handleToggleStar}
                  aria-label={trace.starred ? 'Remove bookmark' : 'Bookmark trace'}
                  title={trace.starred ? 'Remove bookmark' : 'Bookmark trace'}
                  className={`p-1.5 rounded-lg border cursor-pointer ${
                    trace.starred
                      ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                      : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-amber-300'
                  }`}
                >
                  <Star className={`w-4 h-4 ${trace.starred ? 'fill-current' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={handleSavePromptTemplate}
                  aria-label="Save System Prompt to Library"
                  title="Save System Prompt to Library"
                  className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-400 hover:text-cyan-300 cursor-pointer"
                >
                  <BookMarked className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenReplay(trace.id);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 cursor-pointer"
                >
                  <History className="w-3.5 h-3.5" />
                  Replay
                </button>
                <button
                  type="button"
                  onClick={handleDelete}
                  aria-label="Delete trace"
                  title="Delete trace"
                  className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-400 hover:text-rose-300 cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close trace inspector"
                  className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Metric Strip */}
            <div className="px-5 py-2.5 border-b border-slate-800/80 bg-slate-950/60 grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs font-mono shrink-0">
              <div>
                <div className="text-[10px] text-slate-500 uppercase">Cost</div>
                <div className="text-emerald-300 font-semibold">{formatUsd(trace.costUsd)}</div>
              </div>
              <div>
                <div className="text-[10px] text-slate-500 uppercase">Tokens</div>
                <div className="text-slate-200">
                  {formatTokens(trace.inputTokens)} / {formatTokens(trace.outputTokens)}
                </div>
                {hasPromptCacheTokens && (
                  <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-[10px]">
                    {cacheReadTokens > 0 && (
                      <span
                        title={`Prompt cache read tokens: ${cacheReadTokens.toLocaleString()}`}
                        className="text-cyan-300"
                      >
                        Read {formatTokens(cacheReadTokens)}
                      </span>
                    )}
                    {cacheWriteTokens > 0 && (
                      <span
                        title={`Prompt cache write tokens (cache_creation_input_tokens): ${cacheWriteTokens.toLocaleString()}`}
                        className="text-amber-300"
                      >
                        Write {formatTokens(cacheWriteTokens)}
                      </span>
                    )}
                  </div>
                )}
              </div>
              <div>
                <div className="text-[10px] text-slate-500 uppercase">Latency</div>
                <div className="text-slate-200">{formatDuration(trace.durationMs)}</div>
              </div>
              <div>
                <div className="text-[10px] text-slate-500 uppercase">TTFT / TPS</div>
                <div className="text-cyan-300">
                  {trace.ttftMs !== null ? `${trace.ttftMs}ms` : '—'}
                  {trace.tps ? ` · ${trace.tps}/s` : ''}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-slate-500 uppercase">Context</div>
                <div className="text-violet-300">{trace.contextBreakdown.utilizationPct}%</div>
              </div>
            </div>

            {/* Sub-Tabs */}
            <div className="px-5 pt-2.5 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-1 overflow-x-auto">
                {(
                  [
                    ['conversation', 'Conversation', Terminal],
                    ['xray', `Context X-Ray (${trace.warnings.length})`, Layers],
                    ['json', 'Interactive JSON', Code2],
                    ['snippets', 'SDK Snippets', Copy],
                  ] as const
                ).map(([id, label, Icon]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTab(id)}
                    className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                      tab === id
                        ? 'border-cyan-400 text-cyan-200'
                        : 'border-transparent text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {label}
                  </button>
                ))}
              </div>

              {tab === 'conversation' && (
                <button
                  type="button"
                  onClick={() => setRenderMarkdown(!renderMarkdown)}
                  className="mb-1.5 px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-[10px] font-mono text-slate-300 hover:border-cyan-500/40 cursor-pointer"
                >
                  {renderMarkdown ? 'Markdown: ON' : 'Raw Text'}
                </button>
              )}
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {cacheBreakWarning && tab === 'conversation' && (
                <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs space-y-1">
                  <div className="font-semibold text-amber-200 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                    {cacheBreakWarning.title}
                  </div>
                  <div className="text-amber-100/85">{cacheBreakWarning.detail}</div>
                  <div className="text-[11px] text-amber-300/80">
                    Fix: {cacheBreakWarning.recommendation}
                  </div>
                </div>
              )}

              {cacheControlWarnings.length > 0 && tab === 'conversation' && (
                <div className="space-y-2">
                  {cacheControlWarnings.map((w, idx) => {
                    const isInvalid = w.code === 'CACHE_CONTROL_INVALID' || w.severity === 'critical';
                    return (
                      <div
                        key={`${w.code}-${idx}`}
                        className={`rounded-xl border p-3 text-xs space-y-2 ${
                          isInvalid
                            ? 'border-rose-500/40 bg-rose-500/10'
                            : 'border-amber-500/35 bg-amber-500/10'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div
                            className={`font-semibold flex items-center gap-1.5 ${
                              isInvalid ? 'text-rose-200' : 'text-amber-200'
                            }`}
                          >
                            <AlertTriangle
                              className={`w-3.5 h-3.5 ${
                                isInvalid ? 'text-rose-400' : 'text-amber-400'
                              }`}
                            />
                            {w.title}
                          </div>
                          <span
                            className={`font-mono text-[10px] px-1.5 py-0.5 rounded border ${
                              isInvalid
                                ? 'bg-rose-500/15 border-rose-500/35 text-rose-200'
                                : 'bg-amber-500/15 border-amber-500/35 text-amber-200'
                            }`}
                          >
                            {w.code}
                          </span>
                        </div>
                        <div className={isInvalid ? 'text-rose-100/90' : 'text-amber-100/85'}>
                          {w.detail}
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-black/35 border border-slate-800/80 px-2.5 py-1.5">
                          <code className="font-mono text-[11px] text-cyan-200">
                            {CACHE_CONTROL_SNIPPET}
                          </code>
                          <button
                            type="button"
                            onClick={handleCopyCacheControl}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-cyan-200 cursor-pointer shrink-0"
                          >
                            {copiedCacheControl ? (
                              <Check className="w-3 h-3 text-emerald-400" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            {copiedCacheControl ? 'Copied' : 'Copy snippet'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {tab === 'conversation' && (
                <>
                  {/* Tags & Notes quick bar */}
                  <div className="rounded-xl border border-slate-800/90 bg-slate-950/60 p-3 space-y-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {trace.tags.map((t) => (
                        <span
                          key={t}
                          className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-full bg-slate-900 border border-slate-700 text-slate-300"
                        >
                          #{t}
                          <button
                            type="button"
                            aria-label={`Remove tag ${t}`}
                            onClick={() => handleRemoveTag(t)}
                            className="text-slate-500 hover:text-rose-300 cursor-pointer"
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      <form onSubmit={handleAddTag} className="inline-flex items-center gap-1">
                        <input
                          value={newTag}
                          onChange={(e) => setNewTag(e.target.value)}
                          aria-label="Add trace tag"
                          placeholder="+ add tag"
                          className="w-24 px-2 py-0.5 rounded-full bg-slate-900 border border-slate-800 text-[10px] font-mono text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500/40"
                        />
                        {newTag.trim() && (
                          <button
                            type="submit"
                            aria-label="Submit tag"
                            className="p-0.5 rounded-full bg-cyan-500/20 text-cyan-300 cursor-pointer"
                          >
                            <Plus className="w-3 h-3" />
                          </button>
                        )}
                      </form>
                    </div>
                    <div className="flex gap-2">
                      <input
                        value={notesDraft}
                        onChange={(e) => setNotesDraft(e.target.value)}
                        aria-label="Engineering investigation note"
                        placeholder="Add engineering investigation note..."
                        className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-900/90 border border-slate-800 text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-cyan-500/40"
                      />
                      <button
                        type="button"
                        onClick={handleSaveNotes}
                        disabled={savingMeta || notesDraft === trace.notes}
                        className="px-3 py-1 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-cyan-200 disabled:opacity-40 cursor-pointer"
                      >
                        Save Note
                      </button>
                    </div>
                  </div>

                  {/* System Prompt */}
                  {trace.systemPrompt && (
                    <div className="rounded-xl border border-violet-500/25 bg-violet-950/10 p-3.5 space-y-1.5">
                      <div className="text-[10px] font-mono font-semibold uppercase tracking-wider text-violet-300">
                        System Prompt ({formatTokens(trace.contextBreakdown.systemTokens)} tok)
                      </div>
                      {renderMarkdown ? (
                        <MarkdownRenderer content={trace.systemPrompt} />
                      ) : (
                        <pre className="text-xs font-mono text-slate-200 whitespace-pre-wrap break-words">
                          {trace.systemPrompt}
                        </pre>
                      )}
                    </div>
                  )}

                  {/* Input Messages */}
                  {trace.messages.map((m, idx) => {
                    const roleStyle =
                      m.role === 'user'
                        ? 'border-cyan-500/25 bg-cyan-950/10 text-cyan-300'
                        : m.role === 'tool'
                          ? 'border-amber-500/25 bg-amber-950/10 text-amber-300'
                          : 'border-slate-800 bg-slate-900/40 text-slate-300';
                    return (
                      <div key={idx} className={`rounded-xl border p-3.5 space-y-1.5 ${roleStyle}`}>
                        <div className="text-[10px] font-mono font-semibold uppercase tracking-wider flex items-center justify-between">
                          <span>
                            {m.role}
                            {m.name ? ` · ${m.name}` : ''}
                          </span>
                          {m.toolCallId && (
                            <span className="text-slate-500">{m.toolCallId}</span>
                          )}
                        </div>
                        {m.content &&
                          (renderMarkdown ? (
                            <MarkdownRenderer content={m.content} />
                          ) : (
                            <pre className="text-xs font-mono text-slate-200 whitespace-pre-wrap break-words">
                              {m.content}
                            </pre>
                          ))}
                        {m.toolCalls && m.toolCalls.length > 0 && (
                          <div className="space-y-1.5 pt-1">
                            {m.toolCalls.map((tc) => (
                              <div
                                key={tc.id}
                                className="rounded-lg border border-amber-500/25 bg-black/30 p-2 font-mono text-[11px]"
                              >
                                <div className="text-amber-300 flex items-center gap-1.5">
                                  <Wrench className="w-3 h-3" />
                                  {tc.name}({tc.id})
                                </div>
                                <pre className="text-slate-300 mt-1 whitespace-pre-wrap break-all">
                                  {tc.arguments}
                                </pre>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Assistant Output / Thinking / Tool Calls / Error */}
                  {trace.outputThinking && (
                    <div className="rounded-xl border border-fuchsia-500/25 bg-fuchsia-950/10 p-3.5 space-y-2">
                      <button
                        type="button"
                        onClick={() => setShowThinking(!showThinking)}
                        className="w-full flex items-center justify-between text-[11px] font-mono font-semibold uppercase text-fuchsia-300 cursor-pointer"
                      >
                        <span className="flex items-center gap-1.5">
                          <Brain className="w-3.5 h-3.5" />
                          Extended Thinking / Reasoning Trace
                        </span>
                        {showThinking ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}
                      </button>
                      {showThinking && (
                        <div className="text-xs text-fuchsia-100/85 whitespace-pre-wrap font-mono bg-black/25 rounded-lg p-2.5">
                          {trace.outputThinking}
                        </div>
                      )}
                    </div>
                  )}

                  {trace.errorMessage && (
                    <div className="rounded-xl border border-rose-500/35 bg-rose-950/20 p-3.5 text-xs text-rose-200 space-y-1">
                      <div className="font-semibold text-rose-300 uppercase font-mono text-[10px]">
                        Error ({trace.httpStatus})
                      </div>
                      <div className="font-mono break-all">{trace.errorMessage}</div>
                    </div>
                  )}

                  {(trace.outputText || trace.outputToolCalls.length > 0) && (
                    <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/10 p-3.5 space-y-2">
                      <div className="text-[10px] font-mono font-semibold uppercase tracking-wider text-emerald-300 flex items-center justify-between">
                        <span>Assistant Response</span>
                        <span className="text-slate-400">
                          {formatTokens(trace.outputTokens)} tok
                        </span>
                      </div>
                      {trace.outputText &&
                        (renderMarkdown ? (
                          <MarkdownRenderer content={trace.outputText} />
                        ) : (
                          <pre className="text-xs font-mono text-slate-100 whitespace-pre-wrap break-words">
                            {trace.outputText}
                          </pre>
                        ))}
                      {trace.outputToolCalls.length > 0 && (
                        <div className="space-y-2 pt-1">
                          {trace.outputToolCalls.map((tc) => (
                            <div
                              key={tc.id}
                              className="rounded-lg border border-amber-500/30 bg-[#070a11] p-2.5 font-mono text-[11px]"
                            >
                              <div className="text-amber-300 font-semibold flex items-center gap-1.5">
                                <Wrench className="w-3.5 h-3.5" />
                                {tc.name}
                                <span className="text-slate-500 font-normal">({tc.id})</span>
                              </div>
                              <pre className="text-slate-200 mt-1 whitespace-pre-wrap break-all">
                                {tc.arguments}
                              </pre>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {tab === 'xray' && (
                <div className="space-y-4">
                  {/* Context Window X-Ray Stacked Bar */}
                  <div className="rounded-xl border border-slate-800 bg-[#0c111b] p-4 space-y-3">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-white">Context Window X-Ray</span>
                      <span className="font-mono text-cyan-300">
                        {trace.contextBreakdown.totalInputTokens.toLocaleString()} /{' '}
                        {trace.contextBreakdown.contextLimit.toLocaleString()} tokens (
                        {trace.contextBreakdown.utilizationPct}%)
                      </span>
                    </div>

                    {(() => {
                      const b = trace.contextBreakdown;
                      const tot = Math.max(1, b.totalInputTokens);
                      const segs = [
                        { label: 'System Prompt', val: b.systemTokens, cls: 'bg-violet-500' },
                        { label: 'Tool Schemas', val: b.toolSchemaTokens, cls: 'bg-amber-500' },
                        { label: 'History', val: b.historyTokens, cls: 'bg-sky-500' },
                        { label: 'Tool Outputs', val: b.toolOutputTokens, cls: 'bg-rose-500' },
                        { label: 'Current User', val: b.currentUserTokens, cls: 'bg-emerald-500' },
                      ];
                      return (
                        <>
                          <div className="h-4 rounded-lg bg-slate-900 overflow-hidden flex border border-slate-800">
                            {segs.map(
                              (s) =>
                                s.val > 0 && (
                                  <div
                                    key={s.label}
                                    style={{ width: `${(s.val / tot) * 100}%` }}
                                    className={s.cls}
                                    title={`${s.label}: ${s.val.toLocaleString()} tokens`}
                                  />
                                ),
                            )}
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px]">
                            {segs.map((s) => (
                              <div
                                key={s.label}
                                className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800/80"
                              >
                                <span className="flex items-center gap-1.5 text-slate-300">
                                  <span className={`w-2 h-2 rounded-full ${s.cls}`} />
                                  {s.label}
                                </span>
                                <span className="font-mono text-slate-200">
                                  {formatTokens(s.val)}
                                </span>
                              </div>
                            ))}
                          </div>
                        </>
                      );
                    })()}

                    {hasPromptCacheTokens && (
                      <div className="pt-2 border-t border-slate-800/80 grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                        <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-cyan-950/25 border border-cyan-500/25">
                          <span className="text-cyan-200">Prompt Cache Read</span>
                          <span className="font-mono font-semibold text-cyan-300">
                            {cacheReadTokens.toLocaleString()} tok
                          </span>
                        </div>
                        <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-amber-950/25 border border-amber-500/25">
                          <span className="text-amber-200">
                            Prompt Cache Write
                            {trace.provider === 'anthropic' ? ' (1.25×)' : ''}
                          </span>
                          <span className="font-mono font-semibold text-amber-300">
                            {cacheWriteTokens.toLocaleString()} tok
                          </span>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Tool Schema Definitions */}
                  {trace.tools.length > 0 && (
                    <div className="rounded-xl border border-slate-800 bg-[#0c111b] p-4 space-y-2.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-white flex items-center gap-1.5">
                          <Wrench className="w-3.5 h-3.5 text-amber-400" />
                          Attached Tool Schemas ({trace.tools.length})
                        </span>
                        <span className="font-mono text-[11px] text-amber-300">
                          {formatTokens(trace.contextBreakdown.toolSchemaTokens)} tok
                        </span>
                      </div>
                      <div className="space-y-1.5">
                        {trace.tools.map((tool, idx) => {
                          const expanded = expandedToolIdx === idx;
                          return (
                            <div
                              key={`${tool.name}-${idx}`}
                              className="rounded-lg border border-slate-800 bg-slate-950/70 overflow-hidden"
                            >
                              <button
                                type="button"
                                onClick={() => setExpandedToolIdx(expanded ? null : idx)}
                                className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-xs hover:bg-slate-900/60 cursor-pointer"
                              >
                                <span className="flex items-center gap-1.5 min-w-0">
                                  {expanded ? (
                                    <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                                  ) : (
                                    <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                                  )}
                                  <span className="font-mono font-semibold text-amber-300">
                                    {tool.name}
                                  </span>
                                  {tool.description && (
                                    <span className="text-slate-400 truncate">
                                      — {tool.description}
                                    </span>
                                  )}
                                </span>
                              </button>
                              {expanded && (
                                <pre className="px-3 pb-2.5 pt-1 text-[11px] font-mono text-slate-300 border-t border-slate-800/80 overflow-x-auto max-h-48">
                                  {JSON.stringify(tool.parameters ?? {}, null, 2)}
                                </pre>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Redaction Summary */}
                  {trace.redactionCount > 0 && (
                    <div className="rounded-xl border border-cyan-500/30 bg-cyan-950/15 p-3.5 text-xs flex items-center justify-between">
                      <div className="flex items-center gap-2 text-cyan-200">
                        <ShieldAlert className="w-4 h-4 text-cyan-400" />
                        Redacted {trace.redactionCount} sensitive token(s) before storage
                      </div>
                      <span className="font-mono text-[11px] text-cyan-300">
                        {trace.redactedCategories.join(', ')}
                      </span>
                    </div>
                  )}

                  {/* Diagnostic Warnings */}
                  <div className="space-y-2.5">
                    <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                      Automated Diagnostics ({trace.warnings.length})
                    </div>
                    {trace.warnings.length === 0 ? (
                      <div className="rounded-xl border border-emerald-500/25 bg-emerald-950/10 p-4 text-xs text-emerald-300">
                        No context bloat, cache-busting, or tool-loop anomalies detected on this turn.
                      </div>
                    ) : (
                      trace.warnings.map((w, idx) => {
                        const isCacheControl =
                          w.code === 'CACHE_CONTROL_MISSED' || w.code === 'CACHE_CONTROL_INVALID';
                        const isCacheInvalid = w.code === 'CACHE_CONTROL_INVALID';
                        return (
                          <div
                            key={idx}
                            className={`rounded-xl border bg-[#0c111b] p-3.5 space-y-2 text-xs ${
                              isCacheInvalid
                                ? 'border-rose-500/35'
                                : w.code === 'CACHE_CONTROL_MISSED'
                                  ? 'border-amber-500/35'
                                  : 'border-slate-800'
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-white">{w.title}</span>
                                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-400">
                                  {w.code}
                                </span>
                              </div>
                              <SeverityBadge severity={w.severity} count={1} />
                            </div>
                            <div className="text-slate-300">{w.detail}</div>
                            <div className="text-[11px] text-cyan-300/90 bg-cyan-500/5 border border-cyan-500/20 rounded-lg px-2.5 py-1.5">
                              Recommendation: {w.recommendation}
                            </div>
                            {isCacheControl && (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-950 border border-slate-800 px-2.5 py-1.5">
                                <code className="font-mono text-[11px] text-cyan-200">
                                  {CACHE_CONTROL_SNIPPET}
                                </code>
                                <button
                                  type="button"
                                  onClick={handleCopyCacheControl}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-cyan-200 cursor-pointer shrink-0"
                                >
                                  {copiedCacheControl ? (
                                    <Check className="w-3 h-3 text-emerald-400" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                  {copiedCacheControl ? 'Copied' : 'Copy snippet'}
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}

              {tab === 'json' && (
                <div className="space-y-4">
                  <JsonTreeViewer title="Request Payload" data={trace.requestBody} />
                  <JsonTreeViewer title="Response Payload" data={trace.responseBody} />
                  <JsonTreeViewer
                    title="Redacted Request Headers"
                    data={trace.requestHeaders}
                    defaultExpandDepth={1}
                  />
                </div>
              )}

              {tab === 'snippets' && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap gap-1.5">
                      {(
                        [
                          { id: 'curl', label: 'cURL' },
                          { id: 'openai_ts', label: 'OpenAI TS' },
                          { id: 'anthropic_ts', label: 'Anthropic TS' },
                          { id: 'python', label: 'Python' },
                        ] as const
                      ).map((lang) => (
                        <button
                          key={lang.id}
                          type="button"
                          onClick={() => setSnippetLang(lang.id)}
                          className={`px-2.5 py-1 rounded-lg text-xs font-mono border cursor-pointer ${
                            snippetLang === lang.id
                              ? 'bg-cyan-500/15 border-cyan-500/35 text-cyan-200'
                              : 'bg-slate-900 border-slate-800 text-slate-400'
                          }`}
                        >
                          {lang.label}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={handleCopySnippet}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs bg-slate-800 hover:bg-slate-700 text-cyan-200 cursor-pointer"
                    >
                      {copiedSnippet ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      {copiedSnippet ? 'Copied' : 'Copy Code'}
                    </button>
                  </div>
                  <pre className="rounded-xl border border-slate-800 bg-[#06090f] p-4 text-xs font-mono text-cyan-100/90 overflow-x-auto leading-relaxed">
                    {snippetText}
                  </pre>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
