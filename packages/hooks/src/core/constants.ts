export const StockFailure = {
  StopGuardLimit: "stopGuard(): limit must be a non-negative integer",
} as const;

export const PermissionDecision = { Deny: "deny", Ask: "ask" } as const;

export const HandleFailure = {
  BudgetExhausted: (budgetMs: number, harness: string) => `hook budget of ${budgetMs} ms exhausted (${harness})`,
} as const;
