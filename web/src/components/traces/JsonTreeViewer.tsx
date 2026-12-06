import React, { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Search } from 'lucide-react';

interface JsonTreeViewerProps {
  title: string;
  data: unknown;
  defaultExpandDepth?: number;
}

function matchesSearch(val: unknown, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  if (val === null || val === undefined) return String(val).includes(q);
  if (typeof val !== 'object') return String(val).toLowerCase().includes(q);
  if (Array.isArray(val)) return val.some((item) => matchesSearch(item, q));
  return Object.entries(val as Record<string, unknown>).some(
    ([k, v]) => k.toLowerCase().includes(q) || matchesSearch(v, q),
  );
}

interface TreeNodeProps {
  name?: string;
  value: unknown;
  depth: number;
  defaultExpandDepth: number;
  forceExpand: boolean | null;
  search: string;
  path: string;
}

function TreeNode({
  name,
  value,
  depth,
  defaultExpandDepth,
  forceExpand,
  search,
  path,
}: TreeNodeProps) {
  const [localExpanded, setLocalExpanded] = useState(depth < defaultExpandDepth);
  const [copiedPath, setCopiedPath] = useState(false);

  const isExpanded =
    search.trim().length > 0
      ? true
      : forceExpand !== null
        ? forceExpand
        : localExpanded;

  const isObj = value !== null && typeof value === 'object';
  const isArr = Array.isArray(value);

  const handleCopyNode = (e: React.MouseEvent) => {
    e.stopPropagation();
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    navigator.clipboard?.writeText(text);
    setCopiedPath(true);
    setTimeout(() => setCopiedPath(false), 1200);
  };

  if (search.trim()) {
    const keyHit = name ? name.toLowerCase().includes(search.toLowerCase()) : false;
    if (!keyHit && !matchesSearch(value, search)) {
      return null;
    }
  }

  if (!isObj) {
    const valEl =
      typeof value === 'string' ? (
        <span className="text-emerald-300 break-all">"{value}"</span>
      ) : typeof value === 'number' ? (
        <span className="text-amber-300">{value}</span>
      ) : typeof value === 'boolean' ? (
        <span className="text-violet-300">{String(value)}</span>
      ) : (
        <span className="text-slate-500 italic">{String(value)}</span>
      );

    return (
      <div className="group flex items-start gap-1.5 py-0.5 pl-4 hover:bg-slate-800/35 rounded">
        {name !== undefined && (
          <span className="text-sky-300 shrink-0">
            {name}
            <span className="text-slate-500">:</span>
          </span>
        )}
        <span className="flex-1 min-w-0">{valEl}</span>
        <button
          onClick={handleCopyNode}
          title={`Copy value (${path})`}
          className="opacity-0 group-hover:opacity-100 text-slate-500 hover:text-cyan-300 p-0.5 cursor-pointer shrink-0"
        >
          {copiedPath ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
        </button>
      </div>
    );
  }

  const entries = isArr
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);

  const previewLabel = isArr
    ? `[${entries.length} item${entries.length === 1 ? '' : 's'}]`
    : `{${entries.length} key${entries.length === 1 ? '' : 's'}}`;

  return (
    <div className="select-text">
      <div
        onClick={() => setLocalExpanded(!isExpanded)}
        className="group flex items-center gap-1 py-0.5 hover:bg-slate-800/40 rounded cursor-pointer"
      >
        {isExpanded ? (
          <ChevronDown className="w-3 h-3 text-slate-500 shrink-0" />
        ) : (
          <ChevronRight className="w-3 h-3 text-slate-500 shrink-0" />
        )}
        {name !== undefined && (
          <span className="text-sky-300">
            {name}
            <span className="text-slate-500">:</span>
          </span>
        )}
        <span className="text-slate-500 text-[10px]">{previewLabel}</span>
        <button
          onClick={handleCopyNode}
          title={`Copy JSON at ${path}`}
          className="ml-auto opacity-0 group-hover:opacity-100 text-slate-500 hover:text-cyan-300 p-0.5 cursor-pointer"
        >
          {copiedPath ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
        </button>
      </div>
      {isExpanded && entries.length > 0 && (
        <div className="pl-3.5 ml-1.5 border-l border-slate-800/80">
          {entries.map(([k, v]) => (
            <TreeNode
              key={k}
              name={isArr ? `[${k}]` : k}
              value={v}
              depth={depth + 1}
              defaultExpandDepth={defaultExpandDepth}
              forceExpand={forceExpand}
              search={search}
              path={isArr ? `${path}[${k}]` : `${path}.${k}`}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function JsonTreeViewer({
  title,
  data,
  defaultExpandDepth = 2,
}: JsonTreeViewerProps) {
  const [search, setSearch] = useState('');
  const [forceExpand, setForceExpand] = useState<boolean | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);

  const rawJson = useMemo(() => {
    try {
      return JSON.stringify(data ?? {}, null, 2);
    } catch {
      return String(data ?? '');
    }
  }, [data]);

  const handleCopyAll = () => {
    navigator.clipboard?.writeText(rawJson);
    setCopiedAll(true);
    setTimeout(() => setCopiedAll(false), 1600);
  };

  return (
    <div className="rounded-xl border border-slate-800 bg-[#070b12] overflow-hidden">
      <div className="px-3 py-2 border-b border-slate-800 bg-slate-900/60 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">
          {title}
        </span>
        <div className="flex items-center gap-1.5">
          <div className="relative">
            <Search className="w-3 h-3 text-slate-500 absolute left-2 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter keys/values..."
              className="pl-6 pr-2 py-1 w-36 rounded bg-slate-950 border border-slate-800 text-[11px] text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-cyan-500/40"
            />
          </div>
          <button
            onClick={() => setForceExpand(true)}
            className="px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[10px] text-slate-400 hover:text-white cursor-pointer"
          >
            Expand
          </button>
          <button
            onClick={() => setForceExpand(false)}
            className="px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[10px] text-slate-400 hover:text-white cursor-pointer"
          >
            Collapse
          </button>
          <button
            onClick={handleCopyAll}
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[10px] text-cyan-300 cursor-pointer"
          >
            {copiedAll ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
            {copiedAll ? 'Copied' : 'Copy JSON'}
          </button>
        </div>
      </div>
      <div className="p-3 font-mono text-[11px] max-h-80 overflow-auto">
        <TreeNode
          value={data ?? {}}
          depth={0}
          defaultExpandDepth={defaultExpandDepth}
          forceExpand={forceExpand}
          search={search}
          path="$"
        />
      </div>
    </div>
  );
}
