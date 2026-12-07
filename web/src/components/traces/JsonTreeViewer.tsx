import React, { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Search, X } from 'lucide-react';

interface JsonTreeViewerProps {
  title: string;
  data: unknown;
  defaultExpandDepth?: number;
}

interface ExpandCommand {
  expanded: boolean;
  seq: number;
}

const PAGE_CHUNK_SIZE = 50;
const STRING_PREVIEW_LIMIT = 500;
const MAX_SEARCH_NODES = 15_000;

/**
 * Single-pass search over the JSON tree producing the set of node paths that
 * either match directly or contain a matching descendant. Avoids O(depth * N)
 * recursive rescans inside TreeNode renders.
 */
function buildMatchedPathSet(root: unknown, query: string): {
  paths: Set<string>;
  truncated: boolean;
} {
  const q = query.trim().toLowerCase();
  const paths = new Set<string>();
  if (!q) return { paths, truncated: false };

  let visited = 0;
  let truncated = false;

  const visit = (val: unknown, path: string, keyName?: string): boolean => {
    if (visited >= MAX_SEARCH_NODES) {
      truncated = true;
      return false;
    }
    visited++;

    const keyMatched = keyName !== undefined && keyName.toLowerCase().includes(q);

    if (val === null || val === undefined || typeof val !== 'object') {
      const valMatched = String(val).toLowerCase().includes(q);
      if (keyMatched || valMatched) {
        paths.add(path);
        return true;
      }
      return false;
    }

    let childMatched = false;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        if (visit(val[i], `${path}[${i}]`, `[${i}]`)) {
          childMatched = true;
        }
      }
    } else {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (visit(v, `${path}.${k}`, k)) {
          childMatched = true;
        }
      }
    }

    if (keyMatched || childMatched) {
      paths.add(path);
      return true;
    }
    return false;
  };

  visit(root, '$');
  return { paths, truncated };
}

interface TreeNodeProps {
  name?: string;
  value: unknown;
  depth: number;
  defaultExpandDepth: number;
  expandCommand: ExpandCommand | null;
  searchActive: boolean;
  matchedPaths: Set<string>;
  path: string;
}

const TreeNode = React.memo(function TreeNode({
  name,
  value,
  depth,
  defaultExpandDepth,
  expandCommand,
  searchActive,
  matchedPaths,
  path,
}: TreeNodeProps) {
  const [localExpanded, setLocalExpanded] = useState(depth < defaultExpandDepth);
  const [copiedPath, setCopiedPath] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_CHUNK_SIZE);
  const [showFullString, setShowFullString] = useState(false);

  // Sync Expand/Collapse All commands into local state so subsequent per-node clicks still work
  useEffect(() => {
    if (expandCommand) {
      setLocalExpanded(expandCommand.expanded);
    }
  }, [expandCommand?.seq]);

  // Reset pagination when data path changes
  useEffect(() => {
    setVisibleCount(PAGE_CHUNK_SIZE);
    setShowFullString(false);
  }, [value]);

  const isObj = value !== null && typeof value === 'object';
  const isArr = Array.isArray(value);

  if (searchActive && !matchedPaths.has(path)) {
    return null;
  }

  const isExpanded = searchActive ? true : localExpanded;

  const handleCopyNode = (e: React.MouseEvent) => {
    e.stopPropagation();
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    navigator.clipboard?.writeText(text);
    setCopiedPath(true);
    setTimeout(() => setCopiedPath(false), 1200);
  };

  if (!isObj) {
    let valEl: React.ReactNode;
    if (typeof value === 'string') {
      const isLong = value.length > STRING_PREVIEW_LIMIT;
      const displayed = isLong && !showFullString ? `${value.slice(0, STRING_PREVIEW_LIMIT)}…` : value;
      valEl = (
        <span className="text-emerald-300 break-all">
          "{displayed}"
          {isLong && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setShowFullString((prev) => !prev);
              }}
              className="ml-1.5 px-1.5 py-0.5 rounded bg-slate-800/90 hover:bg-slate-700 text-[10px] text-cyan-300 cursor-pointer"
            >
              {showFullString
                ? 'Show less'
                : `Show full (${value.length.toLocaleString()} chars)`}
            </button>
          )}
        </span>
      );
    } else if (typeof value === 'number') {
      valEl = <span className="text-amber-300">{value}</span>;
    } else if (typeof value === 'boolean') {
      valEl = <span className="text-violet-300">{String(value)}</span>;
    } else {
      valEl = <span className="text-slate-500 italic">{String(value)}</span>;
    }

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
          type="button"
          onClick={handleCopyNode}
          aria-label={`Copy value at ${path}`}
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

  const filteredEntries = searchActive
    ? entries.filter(([k]) => matchedPaths.has(isArr ? `${path}[${k}]` : `${path}.${k}`))
    : entries;

  const visibleEntries = filteredEntries.slice(0, visibleCount);
  const remainingCount = filteredEntries.length - visibleEntries.length;

  const previewLabel = isArr
    ? `[${entries.length} item${entries.length === 1 ? '' : 's'}]`
    : `{${entries.length} key${entries.length === 1 ? '' : 's'}}`;

  return (
    <div className="select-text">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={isExpanded}
        onClick={() => setLocalExpanded((prev) => !prev)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setLocalExpanded((prev) => !prev);
          }
        }}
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
          type="button"
          onClick={handleCopyNode}
          aria-label={`Copy JSON at ${path}`}
          title={`Copy JSON at ${path}`}
          className="ml-auto opacity-0 group-hover:opacity-100 text-slate-500 hover:text-cyan-300 p-0.5 cursor-pointer"
        >
          {copiedPath ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
        </button>
      </div>
      {isExpanded && visibleEntries.length > 0 && (
        <div className="pl-3.5 ml-1.5 border-l border-slate-800/80">
          {visibleEntries.map(([k, v]) => (
            <TreeNode
              key={k}
              name={isArr ? `[${k}]` : k}
              value={v}
              depth={depth + 1}
              defaultExpandDepth={defaultExpandDepth}
              expandCommand={expandCommand}
              searchActive={searchActive}
              matchedPaths={matchedPaths}
              path={isArr ? `${path}[${k}]` : `${path}.${k}`}
            />
          ))}
          {remainingCount > 0 && (
            <div className="py-1 pl-4 flex items-center gap-2 text-[10px]">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setVisibleCount((c) => c + PAGE_CHUNK_SIZE);
                }}
                className="px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-cyan-300 cursor-pointer"
              >
                Show {Math.min(PAGE_CHUNK_SIZE, remainingCount)} more ({remainingCount.toLocaleString()}{' '}
                remaining)
              </button>
              {remainingCount <= 500 && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setVisibleCount(filteredEntries.length);
                  }}
                  className="px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-400 hover:text-slate-200 cursor-pointer"
                >
                  Show all
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

export function JsonTreeViewer({
  title,
  data,
  defaultExpandDepth = 2,
}: JsonTreeViewerProps) {
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [expandCommand, setExpandCommand] = useState<ExpandCommand | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchInput), 200);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const rootData = data ?? {};
  const searchActive = debouncedSearch.trim().length > 0;

  const { paths: matchedPaths, truncated: searchTruncated } = useMemo(
    () => buildMatchedPathSet(rootData, debouncedSearch),
    [rootData, debouncedSearch],
  );

  const handleCopyAll = () => {
    let rawJson: string;
    try {
      rawJson = JSON.stringify(rootData, null, 2);
    } catch {
      rawJson = String(rootData);
    }
    navigator.clipboard?.writeText(rawJson);
    setCopiedAll(true);
    setTimeout(() => setCopiedAll(false), 1600);
  };

  const triggerExpandAll = (expanded: boolean) => {
    setExpandCommand((prev) => ({ expanded, seq: (prev?.seq ?? 0) + 1 }));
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
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Filter keys/values..."
              aria-label={`Filter ${title}`}
              className="pl-6 pr-6 py-1 w-40 rounded bg-slate-950 border border-slate-800 text-[11px] text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-cyan-500/40"
            />
            {searchInput && (
              <button
                type="button"
                aria-label="Clear JSON filter"
                onClick={() => {
                  setSearchInput('');
                  setDebouncedSearch('');
                }}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => triggerExpandAll(true)}
            className="px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[10px] text-slate-400 hover:text-white cursor-pointer"
          >
            Expand
          </button>
          <button
            type="button"
            onClick={() => triggerExpandAll(false)}
            className="px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[10px] text-slate-400 hover:text-white cursor-pointer"
          >
            Collapse
          </button>
          <button
            type="button"
            onClick={handleCopyAll}
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[10px] text-cyan-300 cursor-pointer"
          >
            {copiedAll ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
            {copiedAll ? 'Copied' : 'Copy JSON'}
          </button>
        </div>
      </div>
      <div className="p-3 font-mono text-[11px] max-h-80 overflow-auto">
        {searchActive && matchedPaths.size === 0 ? (
          <div className="text-slate-500 text-center py-4">
            No keys or values match "{debouncedSearch.trim()}".
          </div>
        ) : (
          <>
            {searchTruncated && (
              <div className="mb-2 text-[10px] text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded px-2 py-1">
                Payload exceeds {MAX_SEARCH_NODES.toLocaleString()} nodes — showing first matching branches.
              </div>
            )}
            <TreeNode
              value={rootData}
              depth={0}
              defaultExpandDepth={defaultExpandDepth}
              expandCommand={expandCommand}
              searchActive={searchActive}
              matchedPaths={matchedPaths}
              path="$"
            />
          </>
        )}
      </div>
    </div>
  );
}
