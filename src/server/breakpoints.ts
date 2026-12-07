import { randomUUID } from 'node:crypto';
import type {
  BreakpointConfig,
  BreakpointResolution,
  BreakpointRule,
  PendingBreakpoint,
  Provider,
  ToolDefinition,
} from '../core/types.js';

interface ActiveEntry {
  pending: PendingBreakpoint;
  resolve: (resolution: BreakpointResolution) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class BreakpointQueueFullError extends Error {
  public readonly statusCode = 503;
  constructor(maxActive: number) {
    super(`Glassbox breakpoint queue is full (max ${maxActive} pending requests).`);
    this.name = 'BreakpointQueueFullError';
  }
}

export class BreakpointManager {
  private readonly active = new Map<string, ActiveEntry>();
  private readonly maxActive: number;

  constructor(maxActive = 100) {
    this.maxActive = Math.max(1, maxActive);
  }

  matchRule(
    config: BreakpointConfig,
    ctx: {
      provider: Provider;
      model: string;
      agentName: string;
      tools: ToolDefinition[];
      phase?: 'request' | 'response';
    },
  ): BreakpointRule | null {
    if (!config.enabled || !Array.isArray(config.rules) || config.rules.length === 0) {
      return null;
    }

    const targetPhase = ctx.phase ?? 'request';
    const modelLower = (ctx.model || '').toLowerCase();
    const agentLower = (ctx.agentName || '').toLowerCase();
    const toolNames = ctx.tools.map((t) => t.name.toLowerCase());

    for (const rule of config.rules) {
      if (!rule.enabled) continue;
      const rulePhase = rule.phase ?? 'request';
      if (targetPhase === 'request' && rulePhase !== 'request' && rulePhase !== 'both') {
        continue;
      }
      if (targetPhase === 'response' && rulePhase !== 'response' && rulePhase !== 'both') {
        continue;
      }
      if (rule.provider && rule.provider !== 'all' && rule.provider !== ctx.provider) {
        continue;
      }
      if (
        rule.modelContains &&
        rule.modelContains.trim() &&
        !modelLower.includes(rule.modelContains.trim().toLowerCase())
      ) {
        continue;
      }
      if (
        rule.agentContains &&
        rule.agentContains.trim() &&
        !agentLower.includes(rule.agentContains.trim().toLowerCase())
      ) {
        continue;
      }
      if (rule.toolNameContains && rule.toolNameContains.trim()) {
        const needle = rule.toolNameContains.trim().toLowerCase();
        if (!toolNames.some((n) => n.includes(needle))) {
          continue;
        }
      }
      return rule;
    }

    return null;
  }

  private createPausedEntry(input: {
    traceId: string;
    rule: BreakpointRule;
    phase: 'request' | 'response';
    sessionId: string;
    agentName: string;
    provider: Provider;
    model: string;
    endpoint: string;
    method: string;
    headers: Record<string, string>;
    requestBody: unknown;
    responseStatusCode?: number;
    responseBody?: unknown;
    timeoutSec: number;
  }): { pending: PendingBreakpoint; wait: Promise<BreakpointResolution> } {
    if (this.active.size >= this.maxActive) {
      throw new BreakpointQueueFullError(this.maxActive);
    }

    const id = `bp_${randomUUID().slice(0, 12)}`;
    const nowMs = Date.now();
    const safeTimeoutMs = Math.max(5, Math.min(600, input.timeoutSec || 120)) * 1000;

    const pending: PendingBreakpoint = {
      id,
      traceId: input.traceId,
      ruleId: input.rule.id,
      ruleName: input.rule.name,
      phase: input.phase,
      sessionId: input.sessionId,
      agentName: input.agentName,
      provider: input.provider,
      model: input.model,
      endpoint: input.endpoint,
      method: input.method,
      headers: input.headers,
      requestBody: input.requestBody,
      ...(input.responseStatusCode !== undefined
        ? { responseStatusCode: input.responseStatusCode }
        : {}),
      ...(input.responseBody !== undefined ? { responseBody: input.responseBody } : {}),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + safeTimeoutMs).toISOString(),
    };

    const wait = new Promise<BreakpointResolution>((resolve) => {
      const timer = setTimeout(() => {
        if (this.active.has(id)) {
          this.active.delete(id);
          // Default to abort on timeout so abandoned/timed-out requests never spend upstream API budget
          resolve({
            action: 'abort',
            abortStatusCode: 408,
            abortMessage: 'Glassbox breakpoint timed out waiting for developer action.',
          });
        }
      }, safeTimeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      this.active.set(id, { pending, resolve, timer });
    });

    return { pending, wait };
  }

  pauseRequest(input: {
    traceId: string;
    rule: BreakpointRule;
    phase?: 'request' | 'response';
    sessionId: string;
    agentName: string;
    provider: Provider;
    model: string;
    endpoint: string;
    method: string;
    headers: Record<string, string>;
    requestBody: unknown;
    responseStatusCode?: number;
    responseBody?: unknown;
    timeoutSec: number;
  }): { pending: PendingBreakpoint; wait: Promise<BreakpointResolution> } {
    return this.createPausedEntry({
      ...input,
      phase: input.phase ?? 'request',
    });
  }

  pauseResponse(input: {
    traceId: string;
    rule: BreakpointRule;
    sessionId: string;
    agentName: string;
    provider: Provider;
    model: string;
    endpoint: string;
    method: string;
    headers: Record<string, string>;
    requestBody: unknown;
    responseStatusCode: number;
    responseBody: unknown;
    timeoutSec: number;
  }): { pending: PendingBreakpoint; wait: Promise<BreakpointResolution> } {
    return this.createPausedEntry({
      ...input,
      phase: 'response',
    });
  }

  listPending(): PendingBreakpoint[] {
    return Array.from(this.active.values())
      .map((e) => e.pending)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  getPending(id: string): PendingBreakpoint | null {
    return this.active.get(id)?.pending ?? null;
  }

  resolve(id: string, resolution: BreakpointResolution): PendingBreakpoint | null {
    const entry = this.active.get(id);
    if (!entry) return null;
    clearTimeout(entry.timer);
    this.active.delete(id);
    entry.resolve(resolution);
    return entry.pending;
  }

  /**
   * Cancels a pending breakpoint when the caller disconnects before resolution,
   * freeing memory and timers immediately.
   */
  abortIfPending(
    id: string,
    abortMessage = 'Client disconnected while paused at Glassbox Breakpoint.',
  ): boolean {
    const entry = this.active.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.active.delete(id);
    entry.resolve({ action: 'abort', abortStatusCode: 499, abortMessage });
    return true;
  }

  cancelAll(): void {
    for (const [id, entry] of this.active.entries()) {
      clearTimeout(entry.timer);
      this.active.delete(id);
      entry.resolve({
        action: 'abort',
        abortStatusCode: 503,
        abortMessage: 'Glassbox server shutting down.',
      });
    }
  }
}
