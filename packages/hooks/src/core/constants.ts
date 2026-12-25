import { Kind, type NeutralKind } from "./event.ts";

export const StockFailure = {
  StopGuardLimit: "stopGuard(): limit must be a non-negative integer",
} as const;

export const PermissionDecision = { Deny: "deny", Ask: "ask" } as const;

export const HandleFailure = {
  BudgetExhausted: (budgetMs: number, harness: string) => `hook budget of ${budgetMs} ms exhausted (${harness})`,
  UnmarkedPipeline: (harness: string) => `pipeline cannot report layer faults, so it was not run (${harness})`,
} as const;

/** The event kinds that ask before a tool runs: a strict `handle()` answers these with a deny when it has no sound answer. */
export const GATE_KINDS: readonly NeutralKind[] = [Kind.PreTool, Kind.PermissionRequest];

/** Why a strict `handle()` has no answer the caller may act on. */
export const UnansweredReason = {
  NotDecoded: "event-not-decoded",
  NotEncoded: "reply-not-encoded",
  PipelineFailed: "pipeline-failed",
  BudgetExhausted: "budget-exhausted",
  LayerFault: "layer-fault",
} as const;
export type UnansweredReason = (typeof UnansweredReason)[keyof typeof UnansweredReason];
