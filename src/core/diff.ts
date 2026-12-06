import type { DiffLine } from './types.js';

export interface DiffComputation {
  lines: DiffLine[];
  addedLines: number;
  removedLines: number;
  unchangedLines: number;
  similarityPct: number;
}

/**
 * Line-level LCS diff algorithm. Handles typical LLM response lengths cleanly.
 */
export function computeLineDiff(beforeText: string, afterText: string): DiffComputation {
  const a = beforeText ? beforeText.split(/\r?\n/) : [];
  const b = afterText ? afterText.split(/\r?\n/) : [];

  if (a.length === 0 && b.length === 0) {
    return {
      lines: [],
      addedLines: 0,
      removedLines: 0,
      unchangedLines: 0,
      similarityPct: 100,
    };
  }

  // Guard against huge responses (> 1200 lines) by falling back to prefix/suffix line match
  if (a.length * b.length > 1_000_000) {
    return fastLargeDiff(a, b);
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        const down = dp[i + 1]![j]!;
        const right = dp[i]![j + 1]!;
        dp[i]![j] = down >= right ? down : right;
      }
    }
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  let leftLine = 1;
  let rightLine = 1;
  let addedLines = 0;
  let removedLines = 0;
  let unchangedLines = 0;

  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({
        type: 'equal',
        text: a[i]!,
        leftLine: leftLine++,
        rightLine: rightLine++,
      });
      unchangedLines++;
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push({
        type: 'removed',
        text: a[i]!,
        leftLine: leftLine++,
        rightLine: null,
      });
      removedLines++;
      i++;
    } else {
      lines.push({
        type: 'added',
        text: b[j]!,
        leftLine: null,
        rightLine: rightLine++,
      });
      addedLines++;
      j++;
    }
  }

  while (i < m) {
    lines.push({
      type: 'removed',
      text: a[i]!,
      leftLine: leftLine++,
      rightLine: null,
    });
    removedLines++;
    i++;
  }

  while (j < n) {
    lines.push({
      type: 'added',
      text: b[j]!,
      leftLine: null,
      rightLine: rightLine++,
    });
    addedLines++;
    j++;
  }

  const maxTotal = Math.max(1, unchangedLines + Math.max(addedLines, removedLines));
  const similarityPct = Math.round((unchangedLines / maxTotal) * 1000) / 10;

  return {
    lines,
    addedLines,
    removedLines,
    unchangedLines,
    similarityPct,
  };
}

function fastLargeDiff(a: string[], b: string[]): DiffComputation {
  const lines: DiffLine[] = [];
  let leftLine = 1;
  let rightLine = 1;
  let addedLines = 0;
  let removedLines = 0;
  let unchangedLines = 0;

  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i++) {
    const la = a[i];
    const lb = b[i];
    if (la !== undefined && lb !== undefined && la === lb) {
      lines.push({ type: 'equal', text: la, leftLine: leftLine++, rightLine: rightLine++ });
      unchangedLines++;
    } else {
      if (la !== undefined) {
        lines.push({ type: 'removed', text: la, leftLine: leftLine++, rightLine: null });
        removedLines++;
      }
      if (lb !== undefined) {
        lines.push({ type: 'added', text: lb, leftLine: null, rightLine: rightLine++ });
        addedLines++;
      }
    }
  }

  const maxTotal = Math.max(1, unchangedLines + Math.max(addedLines, removedLines));
  return {
    lines,
    addedLines,
    removedLines,
    unchangedLines,
    similarityPct: Math.round((unchangedLines / maxTotal) * 1000) / 10,
  };
}
