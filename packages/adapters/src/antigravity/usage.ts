import { num, obj, type Row } from "../core/rows.ts";
import { AntigravityJson } from "./constants.ts";
import type { AntigravityRecord } from "./records.ts";

export interface AntigravityTokenUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly totalTokens: number | null;
}

export interface AntigravityTurnUsage {
  readonly turn: number;
  readonly model: string | null;
  readonly input: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly output: number;
}

export interface AntigravityContextUse {
  readonly tokens: number;
  readonly peakTokens: number;
  readonly model: string | null;
}

export function antigravityContextUse(records: readonly AntigravityRecord[]): AntigravityContextUse | null {
  let tokens: number | null = null;
  let peak = 0;
  let model: string | null = null;
  for (const record of records) {
    if (record.kind !== "planner-response") {
      continue;
    }
    if (record.inputTokens === null && record.cacheReadTokens === null && record.outputTokens === null) {
      continue;
    }
    const context = (record.inputTokens ?? 0) + (record.cacheReadTokens ?? 0);
    tokens = context;
    peak = Math.max(peak, context);
    if (record.model !== null) {
      model = record.model;
    }
  }
  return tokens === null ? null : { tokens, peakTokens: peak, model };
}

export function tokenUsageFromAntigravity(raw: unknown): AntigravityTokenUsage {
  const usage: Row = obj(raw);
  const input = num(usage[AntigravityJson.InputTokens]);
  const output = num(usage[AntigravityJson.OutputTokens]);
  const reasoning = num(usage[AntigravityJson.ThinkingTokens]);
  const cacheRead = num(usage[AntigravityJson.CacheReadTokens]);
  const total = num(usage[AntigravityJson.TotalTokens]);
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: null,
    reasoningTokens: reasoning,
    totalTokens: total ?? (input === null || output === null ? null : input + output),
  };
}

export function turnUsageFromAntigravity(raw: unknown, turn: number, model: string | null): AntigravityTurnUsage | null {
  const usage = obj(raw);
  const input = num(usage[AntigravityJson.InputTokens]);
  const output = num(usage[AntigravityJson.OutputTokens]);
  const cacheRead = num(usage[AntigravityJson.CacheReadTokens]);
  if (input === null && output === null && cacheRead === null) {
    return null;
  }
  return {
    turn,
    model,
    input: input ?? 0,
    cacheWrite: 0,
    cacheRead: cacheRead ?? 0,
    output: output ?? 0,
  };
}
