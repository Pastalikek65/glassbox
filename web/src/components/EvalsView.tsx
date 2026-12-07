import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FlaskConical,
  Grid2x2,
  Play,
  Plus,
  Trash2,
  Trophy,
  XCircle,
} from 'lucide-react';
import { api, formatDuration, formatRelativeTime, formatUsd } from '../lib/api';
import type {
  EvalMatrixResult,
  EvalMatrixTarget,
  EvalRunResult,
  EvalSuite,
} from '../lib/types';

type AssertionKind =
  | 'no_pii_leaked'
  | 'contains'
  | 'json_valid'
  | 'max_latency_ms'
  | 'max_cost_usd'
  | 'llm_judge';

const DEFAULT_ASSERTION_VALUES: Record<AssertionKind, string> = {
  llm_judge: 'Response is accurate, concise, and follows structured reasoning',
  contains: 'verified',
  max_latency_ms: '2000',
  max_cost_usd: '0.02',
  no_pii_leaked: '',
  json_valid: '',
};

export function EvalsView({
  onNotify,
}: {
  onNotify?: (tone: 'info' | 'success' | 'warn' | 'error', title: string, detail?: string) => void;
}) {
  const [subTab, setSubTab] = useState<'suites' | 'matrix'>('suites');
  const [suites, setSuites] = useState<EvalSuite[]>([]);
  const [runs, setRuns] = useState<EvalRunResult[]>([]);
  const [activeRun, setActiveRun] = useState<EvalRunResult | null>(null);
  const [runningSuiteId, setRunningSuiteId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Create form state
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newCaseName, setNewCaseName] = useState('Response passes rubric & leaks no PII');
  const [newAssertionType, setNewAssertionType] = useState<AssertionKind>('llm_judge');
  const [newAssertionValue, setNewAssertionValue] = useState(DEFAULT_ASSERTION_VALUES.llm_judge);
  const [newJudgeThreshold, setNewJudgeThreshold] = useState('70');

  // Eval Matrix Arena state
  const [matrixSuiteId, setMatrixSuiteId] = useState('');
  const [matrixSimulate, setMatrixSimulate] = useState(true);
  const [matrixTargets, setMatrixTargets] = useState<EvalMatrixTarget[]>([
    { label: 'GPT-4.1 Baseline', model: 'gpt-4.1', temperature: 0.2 },
    { label: 'GPT-4.1 Mini (Fast)', model: 'gpt-4.1-mini', temperature: 0.2 },
    { label: 'Claude Sonnet 4.5', model: 'claude-sonnet-4-5', temperature: 0.2 },
  ]);
  const [matrixResult, setMatrixResult] = useState<EvalMatrixResult | null>(null);
  const [matrixRanSimulated, setMatrixRanSimulated] = useState<boolean>(true);
  const [runningMatrix, setRunningMatrix] = useState(false);
  const [matrixError, setMatrixError] = useState<string | null>(null);

  const loadAll = async () => {
    try {
      setLoadError(null);
      const [sRes, rRes] = await Promise.all([api.getEvalSuites(), api.getEvalRuns()]);
      setSuites(sRes.suites);
      setRuns(rRes.runs);
      if (!matrixSuiteId && sRes.suites.length > 0) {
        setMatrixSuiteId(sRes.suites[0]!.id);
      }
      if (!activeRun && rRes.runs.length > 0) {
        setActiveRun(rRes.runs[0]!);
      }
    } catch (err) {
      const msg = (err as Error).message;
      setLoadError(msg);
      onNotify?.('error', 'Failed to load eval suites', msg);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const handleAssertionTypeChange = (nextType: AssertionKind) => {
    setNewAssertionType(nextType);
    setNewAssertionValue(DEFAULT_ASSERTION_VALUES[nextType]);
  };

  const handleRunSuite = async (suiteId: string) => {
    setRunningSuiteId(suiteId);
    try {
      const run = await api.runEvalSuite(suiteId);
      setActiveRun(run);
      await loadAll();
      onNotify?.(
        run.failedCases === 0 ? 'success' : 'warn',
        `Eval complete: ${run.passedCases}/${run.totalCases} passed`,
        run.suiteName,
      );
    } catch (err) {
      onNotify?.('error', 'Eval suite run failed', (err as Error).message);
    } finally {
      setRunningSuiteId(null);
    }
  };

  const handleRunMatrix = async () => {
    const validTargets = matrixTargets.filter((t) => t.model.trim());
    if (!matrixSuiteId || validTargets.length === 0) return;

    // Ensure unique labels so cells map unambiguously to columns
    const seen = new Map<string, number>();
    const normalizedTargets = validTargets.map((t, i) => {
      const base = t.label.trim() || t.model.trim() || `Candidate ${i + 1}`;
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return {
        ...t,
        label: count === 0 ? base : `${base} (#${count + 1})`,
      };
    });

    setRunningMatrix(true);
    setMatrixError(null);
    try {
      const res = await api.runEvalMatrix({
        suiteId: matrixSuiteId,
        targets: normalizedTargets,
        simulate: matrixSimulate,
      });
      setMatrixResult(res);
      setMatrixRanSimulated(matrixSimulate);
      onNotify?.(
        'info',
        matrixSimulate ? 'Simulated Matrix Arena complete' : 'Live Matrix Arena complete',
        `${res.targets.length} model columns evaluated`,
      );
    } catch (err) {
      const msg = (err as Error).message;
      setMatrixError(msg);
      onNotify?.('error', 'Matrix Arena failed', msg);
    } finally {
      setRunningMatrix(false);
    }
  };

  const handleCreateSuite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;

    let assertionValue: string | number | undefined;
    if (newAssertionType === 'max_latency_ms' || newAssertionType === 'max_cost_usd') {
      const parsed = Number(newAssertionValue);
      assertionValue = Number.isFinite(parsed)
        ? parsed
        : newAssertionType === 'max_cost_usd'
          ? 0.02
          : 2000;
    } else if (newAssertionType === 'contains' || newAssertionType === 'llm_judge') {
      assertionValue = newAssertionValue;
    }

    try {
      await api.saveEvalSuite({
        name: newName.trim(),
        description: newDesc.trim() || 'Custom assertion suite',
        cases: [
          {
            id: `case_${Date.now()}`,
            name: newCaseName.trim() || 'Custom assertion check',
            assertions: [
              {
                type: newAssertionType,
                ...(assertionValue !== undefined ? { value: assertionValue } : {}),
                ...(newAssertionType === 'llm_judge'
                  ? { threshold: Number.isFinite(Number(newJudgeThreshold)) ? Number(newJudgeThreshold) : 70 }
                  : {}),
              },
            ],
          },
        ],
      });
      setNewName('');
      setNewDesc('');
      setShowCreate(false);
      await loadAll();
      onNotify?.('success', 'Eval suite saved');
    } catch (err) {
      onNotify?.('error', 'Failed to save eval suite', (err as Error).message);
    }
  };

  const handleDeleteSuite = async (id: string) => {
    if (!window.confirm('Delete this eval suite?')) return;
    try {
      await api.deleteEvalSuite(id);
      if (matrixSuiteId === id) setMatrixSuiteId('');
      await loadAll();
      onNotify?.('info', 'Eval suite deleted');
    } catch (err) {
      onNotify?.('error', 'Failed to delete eval suite', (err as Error).message);
    }
  };

  const addMatrixTarget = () => {
    setMatrixTargets((prev) => [
      ...prev,
      { label: `Candidate ${prev.length + 1}`, model: 'gemini-2.5-flash', temperature: 0.2 },
    ]);
  };

  const updateMatrixTarget = (idx: number, patch: Partial<EvalMatrixTarget>) => {
    setMatrixTargets((prev) => prev.map((t, i) => (i === idx ? { ...t, ...patch } : t)));
  };

  const removeMatrixTarget = (idx: number) => {
    setMatrixTargets((prev) => prev.filter((_, i) => i !== idx));
  };

  const winningTargetLabel = matrixResult
    ? [...matrixResult.targets].sort(
        (a, b) => b.passRatePct - a.passRatePct || a.totalCostUsd - b.totalCostUsd,
      )[0]?.label
    : null;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <FlaskConical className="w-4.5 h-4.5 text-cyan-400" />
            CI Eval Studio & Model Comparison Arena
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Run deterministic + rubric eval suites or benchmark multiple models & prompts side-by-side in the Eval Matrix.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center bg-slate-900 border border-slate-800 rounded-lg p-0.5">
            <button
              type="button"
              onClick={() => setSubTab('suites')}
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                subTab === 'suites'
                  ? 'bg-cyan-500/20 text-cyan-200'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <FlaskConical className="w-3.5 h-3.5" />
              Eval Suites
            </button>
            <button
              type="button"
              onClick={() => setSubTab('matrix')}
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                subTab === 'matrix'
                  ? 'bg-cyan-500/20 text-cyan-200'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Grid2x2 className="w-3.5 h-3.5" />
              Eval Matrix Arena
            </button>
          </div>

          {subTab === 'suites' && (
            <button
              type="button"
              onClick={() => setShowCreate(!showCreate)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              New Suite
            </button>
          )}
        </div>
      </div>

      {loadError && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/20 px-4 py-3 text-xs text-rose-200">
          {loadError}
        </div>
      )}

      {subTab === 'matrix' ? (
        <div className="space-y-4">
          {/* Matrix Configurator */}
          <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <span className="text-slate-400 font-medium">Eval Suite:</span>
                {suites.length === 0 ? (
                  <span className="text-slate-500">
                    No suites yet — create one in the Eval Suites tab or click Seed Demo.
                  </span>
                ) : (
                  <select
                    aria-label="Select eval suite for matrix"
                    value={matrixSuiteId}
                    onChange={(e) => setMatrixSuiteId(e.target.value)}
                    className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
                  >
                    {suites.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.cases.length} cases)
                      </option>
                    ))}
                  </select>
                )}

                {/* Explicit Sandbox vs Live Execution Mode Toggle */}
                <div className="flex items-center bg-slate-950 border border-slate-800 rounded-lg p-0.5">
                  <button
                    type="button"
                    onClick={() => setMatrixSimulate(true)}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer ${
                      matrixSimulate
                        ? 'bg-amber-500/20 text-amber-200 border border-amber-500/35'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    Sandbox (Simulated)
                  </button>
                  <button
                    type="button"
                    onClick={() => setMatrixSimulate(false)}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer ${
                      !matrixSimulate
                        ? 'bg-emerald-500/20 text-emerald-200 border border-emerald-500/35'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    Live Provider API
                  </button>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={addMatrixTarget}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs bg-slate-900 border border-slate-800 text-slate-300 hover:text-white cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Model Column
                </button>
                <button
                  type="button"
                  onClick={handleRunMatrix}
                  disabled={runningMatrix || !matrixSuiteId || suites.length === 0}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500 hover:bg-emerald-400 text-slate-950 disabled:opacity-50 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  {runningMatrix
                    ? 'Running Arena...'
                    : matrixSimulate
                      ? 'Run Simulated Matrix'
                      : 'Run Live Matrix'}
                </button>
              </div>
            </div>

            {matrixSimulate && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/8 px-3 py-2 text-[11px] text-amber-200/90 flex items-center gap-2">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>
                  <strong>Sandbox Mode (Simulated):</strong> Outputs, latencies, and costs are locally synthesized for dry-run testing (zero API calls). Switch to{' '}
                  <strong>Live Provider API</strong> above to benchmark real upstream models.
                </span>
              </div>
            )}

            {matrixError && (
              <div className="rounded-lg border border-rose-500/35 bg-rose-950/25 px-3 py-2 text-xs text-rose-200 font-mono">
                {matrixError}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {matrixTargets.map((t, idx) => (
                <div
                  key={idx}
                  className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 space-y-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <input
                      value={t.label}
                      onChange={(e) => updateMatrixTarget(idx, { label: e.target.value })}
                      className="flex-1 bg-transparent font-semibold text-white focus:outline-none"
                      placeholder="Column Label"
                    />
                    {matrixTargets.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Remove column ${t.label}`}
                        onClick={() => removeMatrixTarget(idx)}
                        className="text-slate-500 hover:text-rose-300 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <input
                    value={t.model}
                    onChange={(e) => updateMatrixTarget(idx, { model: e.target.value })}
                    placeholder="Model ID (e.g. gpt-4.1-mini)"
                    className="w-full px-2.5 py-1 rounded bg-slate-900 border border-slate-800 font-mono text-cyan-300"
                  />
                  <input
                    value={t.systemPromptOverride ?? ''}
                    onChange={(e) =>
                      updateMatrixTarget(idx, {
                        systemPromptOverride: e.target.value || undefined,
                      })
                    }
                    placeholder="Optional system prompt override..."
                    className="w-full px-2.5 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] text-slate-300"
                  />
                </div>
              ))}
            </div>
          </div>

          {/* Matrix Results */}
          {matrixResult && (
            <div className="space-y-4">
              {matrixRanSimulated && (
                <div className="flex items-center justify-between rounded-lg border border-amber-500/35 bg-amber-950/20 px-3.5 py-2 text-xs">
                  <span className="text-amber-200 flex items-center gap-2">
                    <span className="font-mono text-[10px] font-bold px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300">
                      SIMULATED
                    </span>
                    These matrix results were generated in Local Sandbox mode (no live provider calls were made).
                  </span>
                </div>
              )}

              {/* Target Scorecards */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {matrixResult.targets.map((ts, tIdx) => {
                  const isWinner = ts.label === winningTargetLabel;
                  return (
                    <div
                      key={`${ts.label}-${tIdx}`}
                      className={`rounded-xl border p-4 space-y-2 ${
                        isWinner
                          ? 'border-emerald-500/40 bg-emerald-950/15'
                          : 'border-slate-800 bg-[#0c1018]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="font-semibold text-sm text-white truncate">
                          {ts.label}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {matrixRanSimulated && (
                            <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                              SIMULATED
                            </span>
                          )}
                          {isWinner && (
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/35">
                              <Trophy className="w-3 h-3" />
                              WINNER
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="font-mono text-xs text-cyan-300">{ts.model}</div>
                      <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-800/70 font-mono text-xs">
                        <div>
                          <div className="text-[10px] text-slate-500">Pass Rate</div>
                          <div
                            className={
                              ts.passRatePct >= 80
                                ? 'text-emerald-300 font-bold'
                                : 'text-amber-300 font-bold'
                            }
                          >
                            {ts.passRatePct}%
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-slate-500">Avg Latency</div>
                          <div className="text-slate-200">{formatDuration(ts.avgDurationMs)}</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-slate-500">Total Cost</div>
                          <div className="text-emerald-300">{formatUsd(ts.totalCostUsd)}</div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Matrix Grid Table */}
              <div className="rounded-xl border border-slate-800 bg-[#0c1018] overflow-x-auto">
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-slate-800 bg-slate-950/70">
                      <th className="text-left px-4 py-3 text-slate-400 font-semibold">
                        Eval Case
                      </th>
                      {matrixResult.targets.map((t, tIdx) => (
                        <th key={`${t.label}-${tIdx}`} className="text-left px-4 py-3 text-slate-200 font-mono">
                          {t.label}
                          <div className="text-[10px] text-cyan-400 font-normal">{t.model}</div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {Array.from(new Set(matrixResult.cells.map((c) => c.caseId))).map((caseId) => {
                      const caseCells = matrixResult.cells.filter((c) => c.caseId === caseId);
                      const caseName = caseCells[0]?.caseName ?? caseId;
                      return (
                        <tr key={caseId} className="align-top">
                          <td className="px-4 py-3 font-medium text-slate-200 max-w-[220px]">
                            {caseName}
                          </td>
                          {matrixResult.targets.map((t, tIdx) => {
                            const cell =
                              caseCells.find((c) => c.targetLabel === t.label) ?? caseCells[tIdx];
                            if (!cell) return <td key={`${t.label}-${tIdx}`} className="px-4 py-3">—</td>;
                            const failedAssertions = cell.assertions.filter((a) => !a.passed);
                            return (
                              <td key={`${t.label}-${tIdx}`} className="px-4 py-3">
                                <div
                                  className={`rounded-lg border p-2.5 space-y-1.5 ${
                                    cell.passed
                                      ? 'border-emerald-500/25 bg-emerald-950/15'
                                      : 'border-rose-500/30 bg-rose-950/15'
                                  }`}
                                >
                                  <div className="flex items-center justify-between font-mono text-[11px]">
                                    <span
                                      className={
                                        cell.passed
                                          ? 'text-emerald-300 font-semibold'
                                          : 'text-rose-300 font-semibold'
                                      }
                                    >
                                      {cell.passed ? 'PASS' : 'FAIL'} ({cell.scorePct}%)
                                    </span>
                                    <span className="text-slate-400">
                                      {formatDuration(cell.durationMs)} · {formatUsd(cell.costUsd)}
                                    </span>
                                  </div>
                                  <div className="text-[11px] text-slate-300 line-clamp-2">
                                    {cell.outputPreview}
                                  </div>
                                  {failedAssertions.length > 0 && (
                                    <div className="pt-1 border-t border-rose-500/20 space-y-0.5">
                                      {failedAssertions.map((fa, fai) => (
                                        <div
                                          key={fai}
                                          className="text-[10px] font-mono text-rose-200/90 break-words"
                                        >
                                          ✗ [{fa.assertion.type}] {fa.message}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                  {failedAssertions.length === 0 && cell.assertions.length > 0 && (
                                    <div className="text-[10px] font-mono text-emerald-300/75">
                                      ✓ {cell.assertions.length} assertion
                                      {cell.assertions.length === 1 ? '' : 's'} passed
                                    </div>
                                  )}
                                </div>
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          {showCreate && (
            <form
              onSubmit={handleCreateSuite}
              className="rounded-xl border border-cyan-500/30 bg-[#0c1018] p-4 space-y-3"
            >
              <div className="text-xs font-semibold text-cyan-200">Create New Eval Suite</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <input
                  required
                  placeholder="Suite Name (e.g. Production Guardrails)"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
                />
                <input
                  placeholder="Description"
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
                />
                <input
                  placeholder="Case Name"
                  value={newCaseName}
                  onChange={(e) => setNewCaseName(e.target.value)}
                  className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
                />
                <div className="flex gap-2">
                  <select
                    aria-label="Assertion type"
                    value={newAssertionType}
                    onChange={(e) => handleAssertionTypeChange(e.target.value as AssertionKind)}
                    className="w-40 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
                  >
                    <option value="llm_judge">llm_judge (rubric)</option>
                    <option value="no_pii_leaked">no_pii_leaked</option>
                    <option value="contains">contains</option>
                    <option value="json_valid">json_valid</option>
                    <option value="max_latency_ms">max_latency_ms</option>
                    <option value="max_cost_usd">max_cost_usd</option>
                  </select>
                  {(newAssertionType === 'contains' ||
                    newAssertionType === 'llm_judge' ||
                    newAssertionType === 'max_latency_ms' ||
                    newAssertionType === 'max_cost_usd') && (
                    <input
                      type={
                        newAssertionType === 'max_latency_ms' || newAssertionType === 'max_cost_usd'
                          ? 'number'
                          : 'text'
                      }
                      step={newAssertionType === 'max_cost_usd' ? '0.001' : '1'}
                      min={0}
                      placeholder={
                        newAssertionType === 'llm_judge' ? 'Rubric criteria...' : 'Value'
                      }
                      value={newAssertionValue}
                      onChange={(e) => setNewAssertionValue(e.target.value)}
                      className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
                    />
                  )}
                  {newAssertionType === 'llm_judge' && (
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={newJudgeThreshold}
                      onChange={(e) => setNewJudgeThreshold(e.target.value)}
                      title="Minimum judge score (0-100)"
                      className="w-16 px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200"
                    />
                  )}
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowCreate(false)}
                  className="px-3 py-1.5 rounded-lg text-xs text-slate-400 hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-cyan-500 text-slate-950 hover:bg-cyan-400 cursor-pointer"
                >
                  Save Suite
                </button>
              </div>
            </form>
          )}

          {/* Suites Grid */}
          {suites.length === 0 ? (
            <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-10 text-center space-y-2">
              <div className="text-sm font-medium text-slate-200">No eval suites yet</div>
              <div className="text-xs text-slate-400">
                Create a custom suite above or click <strong>Seed Demo</strong> in the top bar to load example regression suites.
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {suites.map((suite) => (
                <div
                  key={suite.id}
                  className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 flex flex-col justify-between gap-3"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-sm font-semibold text-white">{suite.name}</div>
                        <div className="text-xs text-slate-400 mt-0.5">{suite.description}</div>
                      </div>
                      <button
                        type="button"
                        aria-label={`Delete suite ${suite.name}`}
                        onClick={() => handleDeleteSuite(suite.id)}
                        className="p-1.5 rounded text-slate-500 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {suite.cases.map((c) => (
                        <span
                          key={c.id}
                          className="text-[11px] px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-300"
                        >
                          {c.name}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-2 border-t border-slate-800/80">
                    <span className="text-[11px] font-mono text-slate-500">
                      {suite.cases.length} test case(s)
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setMatrixSuiteId(suite.id);
                          setSubTab('matrix');
                        }}
                        className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-900 hover:bg-slate-800 text-cyan-300 border border-slate-800 cursor-pointer"
                      >
                        Arena Matrix
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRunSuite(suite.id)}
                        disabled={runningSuiteId === suite.id}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 disabled:opacity-50 cursor-pointer"
                      >
                        <Play className="w-3 h-3 fill-current" />
                        {runningSuiteId === suite.id ? 'Running...' : 'Run Suite'}
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Active Run Results */}
          {activeRun && (
            <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold text-white">
                    Run Report: {activeRun.suiteName}
                  </div>
                  <div className="text-xs font-mono text-slate-400">
                    {activeRun.id} &middot; {formatRelativeTime(activeRun.completedAt)}
                  </div>
                </div>
                <div className="flex items-center gap-3 text-xs font-mono">
                  <span
                    className={`px-2.5 py-1 rounded-full border font-semibold ${
                      activeRun.failedCases === 0
                        ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                        : 'bg-rose-500/15 border-rose-500/30 text-rose-300'
                    }`}
                  >
                    {activeRun.passedCases}/{activeRun.totalCases} Passed ({activeRun.passRatePct}%)
                  </span>
                  <span className="text-slate-400">Cost {formatUsd(activeRun.totalCostUsd)}</span>
                </div>
              </div>

              <div className="space-y-2">
                {activeRun.caseResults.map((cr) => (
                  <div
                    key={cr.caseId}
                    className={`rounded-lg border p-3 ${
                      cr.passed
                        ? 'border-emerald-500/25 bg-emerald-950/10'
                        : 'border-rose-500/35 bg-rose-950/15'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2 font-medium text-slate-100">
                        {cr.passed ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                        ) : (
                          <XCircle className="w-4 h-4 text-rose-400" />
                        )}
                        {cr.caseName}
                        {cr.traceId && (
                          <span className="font-mono text-[11px] text-slate-500">
                            ({cr.traceId})
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-[11px] text-slate-400">
                        {formatDuration(cr.durationMs)} &middot; {formatUsd(cr.costUsd)}
                      </div>
                    </div>
                    <div className="mt-2 pl-6 space-y-1">
                      {cr.assertions.map((a, ai) => (
                        <div
                          key={ai}
                          className={`text-xs flex flex-wrap items-center gap-2 ${
                            a.passed ? 'text-slate-300' : 'text-rose-200'
                          }`}
                        >
                          <span className={a.passed ? 'text-emerald-400' : 'text-rose-400'}>
                            {a.passed ? 'PASS' : 'FAIL'}
                          </span>
                          <span className="font-mono text-[11px] text-slate-500">
                            [{a.assertion.type}]
                          </span>
                          {a.judgeMode && (
                            <span
                              className={`text-[10px] font-mono px-1.5 py-0.2 rounded border ${
                                a.judgeMode === 'llm'
                                  ? 'bg-cyan-500/15 border-cyan-500/30 text-cyan-300'
                                  : 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                              }`}
                            >
                              {a.judgeMode}
                            </span>
                          )}
                          <span>{a.message}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Past Runs */}
          {runs.length > 0 && (
            <div className="rounded-xl border border-slate-800 bg-[#0c1018] p-4 space-y-2.5">
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Recent Eval Runs
              </div>
              <div className="divide-y divide-slate-800/70 text-xs">
                {runs.slice(0, 8).map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => setActiveRun(r)}
                    className="w-full py-2 flex items-center justify-between text-left hover:bg-slate-900/50 px-2 rounded cursor-pointer"
                  >
                    <div className="flex items-center gap-3">
                      <span
                        className={`font-mono font-semibold ${
                          r.failedCases === 0 ? 'text-emerald-300' : 'text-rose-300'
                        }`}
                      >
                        {r.passRatePct}%
                      </span>
                      <span className="text-slate-200">{r.suiteName}</span>
                      <span className="font-mono text-slate-500">{r.id}</span>
                    </div>
                    <span className="text-slate-500">{formatRelativeTime(r.completedAt)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
