import React, { useMemo, useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface MarkdownRendererProps {
  content: string;
  className?: string;
}

type Block =
  | { type: 'code'; lang: string; code: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'hr' }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'paragraph'; text: string };

const HASH_COMMENT_LANGS = new Set([
  'py',
  'python',
  'sh',
  'bash',
  'zsh',
  'shell',
  'yaml',
  'yml',
  'toml',
  'rb',
  'ruby',
  'perl',
  'r',
  'dockerfile',
  'makefile',
  'ini',
  'conf',
  'env',
]);

const SLASH_COMMENT_LANGS = new Set([
  'js',
  'jsx',
  'ts',
  'tsx',
  'javascript',
  'typescript',
  'c',
  'cpp',
  'cc',
  'h',
  'hpp',
  'cs',
  'csharp',
  'java',
  'go',
  'rust',
  'rs',
  'swift',
  'kotlin',
  'kt',
  'php',
  'jsonc',
  'css',
  'scss',
]);

const DASH_COMMENT_LANGS = new Set(['sql', 'lua', 'haskell', 'hs', 'ada']);

function parseMarkdownBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const startIndex = i;
    const line = lines[i]!;

    // Fenced code block (accepts info strings with spaces/attributes, e.g. ```ts title="foo.ts")
    const fence = line.match(/^```([^\n]*)$/);
    if (fence) {
      const info = (fence[1] || '').trim();
      const lang = info.split(/\s+/)[0] || 'text';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) {
        i++; // skip closing ```
      }
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Heading (H1-H6)
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading && heading[2]!.trim().length > 0) {
      blocks.push({ type: 'heading', level: heading[1]!.length, text: heading[2]!.trim() });
      i++;
      continue;
    }

    // Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!)
    ) {
      const splitRow = (r: string) =>
        r
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) {
        rows.push(splitRow(lines[i]!));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Blockquote
    if (/^\s*>/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'blockquote', lines: qLines });
      continue;
    }

    // Unordered or Ordered List
    const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/);
    const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    if ((ulMatch && ulMatch[1]!.trim()) || (olMatch && olMatch[1]!.trim())) {
      const ordered = Boolean(olMatch && olMatch[1]!.trim());
      const items: string[] = [];
      const itemRe = ordered ? /^\s*\d+\.\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/;
      while (i < lines.length) {
        const m = lines[i]!.match(itemRe);
        if (!m || !m[1]!.trim()) break;
        items.push(m[1]!);
        i++;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // Paragraph (always consumes at least the current line so `i` strictly advances)
    const pLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^```/.test(lines[i]!) &&
      !/^\s*(?:[-*_]\s*){3,}$/.test(lines[i]!) &&
      !/^#{1,6}\s+\S/.test(lines[i]!) &&
      !/^\s*[-*+]\s+\S/.test(lines[i]!) &&
      !/^\s*\d+\.\s+\S/.test(lines[i]!) &&
      !/^\s*>/.test(lines[i]!) &&
      !(
        lines[i]!.includes('|') &&
        i + 1 < lines.length &&
        /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!)
      )
    ) {
      pLines.push(lines[i]!);
      i++;
    }
    blocks.push({ type: 'paragraph', text: pLines.join('\n') });

    // Defensive safety invariant: guarantee strict forward progress
    if (i === startIndex) {
      i++;
    }
  }

  return blocks;
}

function renderInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe =
    /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/(?:[^\s()]+|\([^\s()]*\))+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push(
        <code
          key={keyIdx++}
          className="px-1.5 py-0.5 rounded bg-slate-800/90 text-cyan-200 font-mono text-[11px]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**')) {
      nodes.push(
        <strong key={keyIdx++} className="font-semibold text-white">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('*')) {
      nodes.push(
        <em key={keyIdx++} className="italic text-slate-200">
          {token.slice(1, -1)}
        </em>,
      );
    } else if (match[2] && match[3]) {
      nodes.push(
        <a
          key={keyIdx++}
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          className="text-cyan-400 underline hover:text-cyan-300"
        >
          {match[2]}
        </a>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function highlightCodeLine(line: string, lang: string): React.ReactNode {
  const lowerLang = lang.toLowerCase();
  const trimmed = line.trim();
  const isCommentLine =
    (trimmed.startsWith('//') && (SLASH_COMMENT_LANGS.has(lowerLang) || lowerLang === 'text')) ||
    (trimmed.startsWith('#') && HASH_COMMENT_LANGS.has(lowerLang)) ||
    (trimmed.startsWith('--') && DASH_COMMENT_LANGS.has(lowerLang));

  if (isCommentLine) {
    return <span className="text-slate-500 italic">{line}</span>;
  }

  const isJson = lowerLang === 'json' || lowerLang === 'jsonc';
  const tokenRe = isJson
    ? /("(?:\\.|[^"\\])*"\s*:)|("(?:\\.|[^"\\])*")|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?\b)/g
    : /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b(?:const|let|var|function|async|await|return|import|export|from|if|else|for|while|class|interface|type|def|try|catch|except|with|as|new|true|false|null|None|True|False|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE)\b)|(\b\d+(?:\.\d+)?\b)/g;

  const parts: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let idx = 0;

  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > last) {
      parts.push(line.slice(last, m.index));
    }
    if (isJson) {
      if (m[1]) {
        parts.push(
          <span key={idx++} className="text-sky-300">
            {m[1]}
          </span>,
        );
      } else if (m[2]) {
        parts.push(
          <span key={idx++} className="text-emerald-300">
            {m[2]}
          </span>,
        );
      } else if (m[3]) {
        parts.push(
          <span key={idx++} className="text-violet-300">
            {m[3]}
          </span>,
        );
      } else if (m[4]) {
        parts.push(
          <span key={idx++} className="text-amber-300">
            {m[4]}
          </span>,
        );
      }
    } else {
      if (m[1]) {
        parts.push(
          <span key={idx++} className="text-emerald-300">
            {m[1]}
          </span>,
        );
      } else if (m[2]) {
        parts.push(
          <span key={idx++} className="text-violet-300 font-medium">
            {m[2]}
          </span>,
        );
      } else if (m[3]) {
        parts.push(
          <span key={idx++} className="text-amber-300">
            {m[3]}
          </span>,
        );
      }
    }
    last = m.index + m[0].length;
  }

  if (last < line.length) {
    parts.push(line.slice(last));
  }
  return parts.length > 0 ? parts : line;
}

const CodeBlockCard = React.memo(function CodeBlockCard({
  lang,
  code,
}: {
  lang: string;
  code: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard?.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const lines = useMemo(() => code.split('\n'), [code]);

  return (
    <div className="rounded-lg border border-slate-800 bg-[#06090f] overflow-hidden my-2">
      <div className="px-3 py-1.5 border-b border-slate-800/80 bg-slate-900/70 flex items-center justify-between text-[10px] font-mono text-slate-400">
        <span className="uppercase tracking-wider">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={`Copy ${lang || 'code'} block`}
          className="inline-flex items-center gap-1 text-slate-400 hover:text-cyan-300 cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="p-3 overflow-x-auto text-[11px] leading-relaxed font-mono text-slate-200">
        {lines.map((ln, idx) => (
          <div key={idx} className="whitespace-pre">
            {highlightCodeLine(ln, lang)}
          </div>
        ))}
      </pre>
    </div>
  );
});

export const MarkdownRenderer = React.memo(function MarkdownRenderer({
  content,
  className = '',
}: MarkdownRendererProps) {
  const parsed = useMemo(() => {
    if (!content) return null;
    const trimmed = content.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const pretty = JSON.stringify(JSON.parse(trimmed), null, 2);
        return { kind: 'json' as const, pretty };
      } catch {
        // fall through to Markdown parsing
      }
    }
    return { kind: 'blocks' as const, blocks: parseMarkdownBlocks(content) };
  }, [content]);

  if (!parsed) return null;

  if (parsed.kind === 'json') {
    return <CodeBlockCard lang="json" code={parsed.pretty} />;
  }

  return (
    <div className={`space-y-2 text-xs leading-relaxed text-slate-200 ${className}`}>
      {parsed.blocks.map((block, idx) => {
        switch (block.type) {
          case 'code':
            return <CodeBlockCard key={idx} lang={block.lang} code={block.code} />;

          case 'hr':
            return <hr key={idx} className="border-slate-800 my-2" />;

          case 'heading': {
            const size =
              block.level === 1
                ? 'text-sm font-bold text-white pt-1'
                : block.level === 2
                  ? 'text-[13px] font-semibold text-white pt-1'
                  : block.level === 3
                    ? 'text-xs font-semibold text-cyan-200 pt-0.5'
                    : 'text-xs font-medium text-slate-300 pt-0.5';
            return (
              <div key={idx} className={size}>
                {renderInline(block.text)}
              </div>
            );
          }

          case 'blockquote':
            return (
              <blockquote
                key={idx}
                className="border-l-2 border-cyan-500/50 pl-3 py-0.5 text-slate-300 italic bg-cyan-500/5 rounded-r"
              >
                {block.lines.map((l, li) => (
                  <div key={li}>{renderInline(l)}</div>
                ))}
              </blockquote>
            );

          case 'list':
            return block.ordered ? (
              <ol key={idx} className="list-decimal list-inside space-y-1 pl-1">
                {block.items.map((item, ii) => (
                  <li key={ii}>{renderInline(item)}</li>
                ))}
              </ol>
            ) : (
              <ul key={idx} className="list-disc list-inside space-y-1 pl-1">
                {block.items.map((item, ii) => (
                  <li key={ii}>{renderInline(item)}</li>
                ))}
              </ul>
            );

          case 'table':
            return (
              <div key={idx} className="overflow-x-auto rounded-lg border border-slate-800 my-1.5">
                <table className="w-full text-[11px] border-collapse">
                  <thead className="bg-slate-900/90 text-slate-300">
                    <tr>
                      {block.headers.map((h, hi) => (
                        <th
                          key={hi}
                          className="text-left px-2.5 py-1.5 font-semibold border-b border-slate-800"
                        >
                          {renderInline(h)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {block.rows.map((row, ri) => (
                      <tr key={ri} className="hover:bg-slate-900/40">
                        {row.map((cell, ci) => (
                          <td key={ci} className="px-2.5 py-1.5 text-slate-300">
                            {renderInline(cell)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );

          case 'paragraph':
            return (
              <p key={idx} className="whitespace-pre-wrap break-words">
                {renderInline(block.text)}
              </p>
            );
        }
      })}
    </div>
  );
});
