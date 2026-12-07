import React, { useEffect, useMemo, useState } from 'react';
import {
  BookMarked,
  Check,
  Copy,
  GitCommit,
  GitCompare,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { api, formatRelativeTime } from '../lib/api';
import type { DiffLine, PromptTemplate } from '../lib/types';

export function PromptsView({
  onNotify,
}: {
  onNotify: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}) {
  const [prompts, setPrompts] = useState<PromptTemplate[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  // Editor state
  const [content, setContent] = useState('');
  const [model, setModel] = useState('gpt-4.1');
  const [temperature, setTemperature] = useState(0.2);
  const [commitMessage, setCommitMessage] = useState('');
  const [committing, setCommitting] = useState(false);
  const [vars, setVars] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);

  // Version Diff state
  const [showDiff, setShowDiff] = useState(false);
  const [fromVer, setFromVer] = useState(1);
  const [toVer, setToVer] = useState(1);
  const [diffLines, setDiffLines] = useState<DiffLine[]>([]);

  // New prompt modal/inline state
  const [creating, setCreating] = useState(false);
  const [savingNew, setSavingNew] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newTags, setNewTags] = useState('agent, production');
  const [newContent, setNewContent] = useState(
    'You are a concise engineering assistant working on {{service}}.\nTask: {{task}}',
  );

  const loadPrompts = async () => {
    try {
      const res = await api.getPrompts();
      setPrompts(res.prompts);
      if (!selectedId && res.prompts.length > 0) {
        setSelectedId(res.prompts[0]!.id);
      }
    } catch (err) {
      onNotify('error', 'Failed to load prompt library', (err as Error).message);
    }
  };

  useEffect(() => {
    void loadPrompts();
  }, []);

  const selected = useMemo(
    () => prompts.find((p) => p.id === selectedId) ?? null,
    [prompts, selectedId],
  );

  // Reset diff panel & variables when switching to another prompt
  useEffect(() => {
    setShowDiff(false);
    setVars({});
    setDiffLines([]);
  }, [selected?.id]);

  useEffect(() => {
    if (!selected) return;
    const latest = selected.versions[selected.versions.length - 1];
    if (latest) {
      setContent(latest.content);
      setModel(latest.model);
      setTemperature(latest.temperature ?? 0.2);
      setCommitMessage('');
      setFromVer(Math.max(1, latest.version - 1));
      setToVer(latest.version);
    }
    if (selected.versions.length <= 1) {
      setShowDiff(false);
    }
  }, [selected?.id, selected?.currentVersion]);

  useEffect(() => {
    if (!showDiff || !selected || selected.versions.length <= 1) return;
    api
      .getPromptDiff(selected.id, fromVer, toVer)
      .then((res) => setDiffLines(res.lines))
      .catch(() => setDiffLines([]));
  }, [showDiff, selected?.id, selected?.versions.length, fromVer, toVer]);

  const detectedVars = useMemo(() => {
    const matches = new Set<string>();
    const re = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      if (m[1]) matches.add(m[1]);
    }
    return Array.from(matches);
  }, [content]);

  const renderedPreview = useMemo(() => {
    return content.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (full, key: string) => {
      const val = vars[key];
      return val && val.trim() ? val : full;
    });
  }, [content, vars]);

  const filteredPrompts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return prompts;
    return prompts.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [prompts, search]);

  const handleCommitVersion = async () => {
    if (!selected || !content.trim() || committing) return;
    setCommitting(true);
    try {
      const updated = await api.addPromptVersion(selected.id, {
        content,
        model,
        temperature,
        commitMessage: commitMessage.trim() || `Commit v${selected.currentVersion + 1}`,
      });
      onNotify('success', `Committed ${updated.name} v${updated.currentVersion}`);
      await loadPrompts();
    } catch (err) {
      onNotify('error', 'Failed to commit prompt version', (err as Error).message);
    } finally {
      setCommitting(false);
    }
  };

  const handleCreatePrompt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !newContent.trim() || savingNew) return;
    setSavingNew(true);
    try {
      const created = await api.createPrompt({
        name: newName.trim(),
        description: newDesc.trim(),
        tags: newTags
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        content: newContent,
        model: 'gpt-4.1',
        temperature: 0.2,
      });
      setCreating(false);
      setNewName('');
      setNewDesc('');
      setSelectedId(created.id);
      onNotify('success', 'Prompt template created', created.name);
      await loadPrompts();
    } catch (err) {
      onNotify('error', 'Failed to create prompt', (err as Error).message);
    } finally {
      setSavingNew(false);
    }
  };

  const handleDelete = async (id: string, name: string) => {
    if (!window.confirm(`Delete prompt template "${name}" and all its versions?`)) return;
    try {
      await api.deletePrompt(id);
      if (selectedId === id) setSelectedId(null);
      onNotify('info', 'Prompt deleted');
      await loadPrompts();
    } catch (err) {
      onNotify('error', 'Failed to delete prompt', (err as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <BookMarked className="w-4.5 h-4.5 text-cyan-400" />
            Versioned Prompt Library & Playground
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Track system prompt versions, diff changes over time, and test{' '}
            <code className="text-cyan-300">{'{{variable}}'}</code> interpolation locally.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setCreating(!creating)}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          New Prompt Template
        </button>
      </div>

      {creating && (
        <form
          onSubmit={handleCreatePrompt}
          className="rounded-xl border border-cyan-500/35 bg-[#0c1018] p-4 space-y-3"
        >
          <div className="text-xs font-semibold text-cyan-200">Create Prompt Template</div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <input
              required
              placeholder="Template Name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
            />
            <input
              placeholder="Short description"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
            />
            <input
              placeholder="Comma tags (e.g. coding, rag)"
              value={newTags}
              onChange={(e) => setNewTags(e.target.value)}
              className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
            />
          </div>
          <textarea
            rows={4}
            value={newContent}
            onChange={(e) => setNewContent(e.target.value)}
            className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="px-3 py-1.5 text-xs text-slate-400 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingNew}
              className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-cyan-500 text-slate-950 hover:bg-cyan-400 disabled:opacity-50 cursor-pointer"
            >
              {savingNew ? 'Saving...' : 'Save v1'}
            </button>
          </div>
        </form>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left List */}
        <div className="lg:col-span-4 space-y-2.5">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Filter prompt templates"
              placeholder="Filter prompt templates..."
              className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-[#0c1018] border border-slate-800 text-xs text-slate-200"
            />
          </div>

          {filteredPrompts.length === 0 ? (
            <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-6 text-xs text-slate-500 text-center">
              {prompts.length === 0
                ? 'No prompt templates yet.'
                : `No prompts match "${search.trim()}".`}
            </div>
          ) : (
            filteredPrompts.map((p) => {
              const active = p.id === selected?.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setSelectedId(p.id)}
                  className={`w-full text-left rounded-xl border p-3.5 cursor-pointer transition-colors ${
                    active
                      ? 'bg-cyan-500/10 border-cyan-500/35'
                      : 'bg-[#0c1018] border-slate-800/90 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="font-semibold text-xs text-white">{p.name}</div>
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/25">
                      v{p.currentVersion}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 mt-1 line-clamp-2">
                    {p.description}
                  </div>
                  <div className="flex items-center justify-between mt-2.5">
                    <div className="flex flex-wrap gap-1">
                      {p.tags.map((tag) => (
                        <span
                          key={tag}
                          className="text-[10px] px-1.5 py-0.5 rounded bg-slate-900 text-slate-400 border border-slate-800"
                        >
                          #{tag}
                        </span>
                      ))}
                    </div>
                    <span className="text-[10px] text-slate-500">
                      {formatRelativeTime(p.updatedAt)}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Right Editor & Version History */}
        <div className="lg:col-span-8">
          {!selected ? (
            <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-12 text-center text-xs text-slate-400">
              Select a prompt template on the left or create a new one.
            </div>
          ) : (
            <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
                <div>
                  <div className="text-sm font-semibold text-white flex items-center gap-2">
                    {selected.name}
                    <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-slate-900 text-cyan-300 border border-slate-800">
                      v{selected.currentVersion}
                    </span>
                  </div>
                  <div className="text-xs text-slate-400 mt-0.5">{selected.description}</div>
                </div>

                <div className="flex items-center gap-2">
                  {selected.versions.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setShowDiff(!showDiff)}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border cursor-pointer ${
                        showDiff
                          ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-200'
                          : 'bg-slate-900 border-slate-800 text-slate-300'
                      }`}
                    >
                      <GitCompare className="w-3.5 h-3.5" />
                      {showDiff ? 'Hide Version Diff' : 'Diff Versions'}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`Delete prompt ${selected.name}`}
                    onClick={() => handleDelete(selected.id, selected.name)}
                    className="p-1.5 rounded-lg text-slate-500 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {showDiff && selected.versions.length > 1 && (
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2.5">
                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <span className="text-slate-400">Compare</span>
                    <select
                      aria-label="Compare from version"
                      value={fromVer}
                      onChange={(e) => setFromVer(Number(e.target.value))}
                      className="px-2 py-1 rounded bg-slate-900 border border-slate-800 font-mono text-slate-200"
                    >
                      {selected.versions.map((v) => (
                        <option key={v.version} value={v.version}>
                          v{v.version} — {v.commitMessage}
                        </option>
                      ))}
                    </select>
                    <span className="text-slate-500">&rarr;</span>
                    <select
                      aria-label="Compare to version"
                      value={toVer}
                      onChange={(e) => setToVer(Number(e.target.value))}
                      className="px-2 py-1 rounded bg-slate-900 border border-slate-800 font-mono text-slate-200"
                    >
                      {selected.versions.map((v) => (
                        <option key={v.version} value={v.version}>
                          v{v.version} — {v.commitMessage}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="rounded border border-slate-800 overflow-hidden font-mono text-xs">
                    {diffLines.map((line, i) => (
                      <div
                        key={i}
                        className={`px-3 py-0.5 whitespace-pre-wrap ${
                          line.type === 'added'
                            ? 'bg-emerald-500/12 text-emerald-200'
                            : line.type === 'removed'
                              ? 'bg-rose-500/12 text-rose-200'
                              : 'text-slate-400'
                        }`}
                      >
                        <span className="inline-block w-4 font-bold">
                          {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
                        </span>
                        {line.text}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Editor Fields */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-slate-400 mb-1">Recommended Model</label>
                  <input
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-slate-200"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">
                    Temperature (<span className="font-mono text-cyan-300">{temperature}</span>)
                  </label>
                  <input
                    type="range"
                    min={0}
                    max={1.5}
                    step={0.1}
                    value={temperature}
                    onChange={(e) => setTemperature(Number(e.target.value))}
                    className="w-full accent-cyan-400 mt-2"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">Prompt Content</label>
                <textarea
                  rows={6}
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 font-mono text-xs text-slate-100 focus:outline-none focus:border-cyan-500/50"
                />
              </div>

              {/* Variables Sandbox */}
              {detectedVars.length > 0 && (
                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 space-y-2.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Template Variables ({detectedVars.length}) & Live Preview
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {detectedVars.map((v) => (
                      <div key={v} className="flex items-center gap-2 text-xs">
                        <span className="font-mono text-cyan-300 shrink-0">{`{{${v}}}`}</span>
                        <input
                          value={vars[v] ?? ''}
                          onChange={(e) => setVars({ ...vars, [v]: e.target.value })}
                          placeholder={`Value for ${v}`}
                          className="flex-1 px-2 py-1 rounded bg-slate-900 border border-slate-800 text-slate-200"
                        />
                      </div>
                    ))}
                  </div>
                  <div className="relative rounded bg-black/40 border border-slate-800 p-2.5">
                    <pre className="text-xs text-emerald-200 whitespace-pre-wrap font-mono pr-8">
                      {renderedPreview}
                    </pre>
                    <button
                      type="button"
                      aria-label="Copy rendered prompt"
                      onClick={() => {
                        navigator.clipboard?.writeText(renderedPreview);
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      }}
                      className="absolute top-2 right-2 p-1 rounded bg-slate-800 text-slate-300 hover:text-white cursor-pointer"
                    >
                      {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>
              )}

              {/* Commit Footer */}
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <input
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  placeholder={`Commit message for v${selected.currentVersion + 1}...`}
                  className="flex-1 min-w-[200px] px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
                />
                <button
                  type="button"
                  disabled={committing || !content.trim()}
                  onClick={handleCommitVersion}
                  className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-cyan-500 hover:bg-cyan-400 text-slate-950 disabled:opacity-50 cursor-pointer"
                >
                  <GitCommit className="w-3.5 h-3.5" />
                  {committing ? 'Committing...' : `Commit v${selected.currentVersion + 1}`}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
