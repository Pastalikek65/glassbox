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

export class BreakpointManager {
  private readonly active = new Map<string, ActiveEntry>();

  matchRule(
    config: BreakpointConfig,
    ctx: {
      provider: Provider;
      model: string;
      agentName: string;
      tools: ToolDefinition[];
    },
  ): BreakpointRule | null {
    if (!config.enabled || !Array.isArray(config.rules) || config.rules.length === 0) {
      return null;
    }

    const modelLower = (ctx.model || '').toLowerCase();
    const agentLower = (ctx.agentName || '').toLowerCase();
    const toolNames = ctx.tools.map((t) => t.name.toLowerCase());

    for (const rule of config.rules) {
      if (!rule.enabled) continue;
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

  pauseRequest(input: {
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
    timeoutSec: number;
  }): { pending: PendingBreakpoint; wait: Promise<BreakpointResolution> } {
    const id = `bp_${randomUUID().slice(0, 12)}`;
    const nowMs = Date.now();
    const safeTimeoutMs = Math.max(5, Math.min(600, input.timeoutSec || 120)) * 1000;

    const pending: PendingBreakpoint = {
      id,
      traceId: input.traceId,
      ruleId: input.rule.id,
      ruleName: input.rule.name,
      sessionId: input.sessionId,
      agentName: input.agentName,
      provider: input.provider,
      model: input.model,
      endpoint: input.endpoint,
      method: input.method,
      headers: input.headers,
      requestBody: input.requestBody,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + safeTimeoutMs).toISOString(),
    };

    const wait = new Promise<BreakpointResolution>((resolve) => {
      const timer = setTimeout(() => {
        if (this.active.has(id)) {
          this.active.delete(id);
          resolve({ action: 'resume' });
        }
      }, safeTimeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      this.active.set(id, { pending, resolve, timer });
    });

    return { pending, wait };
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

  cancelAll(): void {
    for (const [id, entry] of this.active.entries()) {
      clearTimeout(entry.timer);
      this.active.delete(id);
      entry.resolve({ action: 'resume' });
    }
  }
}
