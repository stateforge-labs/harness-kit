export const AccountKind = { Key: "key", Plan: "plan" } as const;
export type AccountKind = (typeof AccountKind)[keyof typeof AccountKind];

/** One kind of model account a harness can run on. */
export interface Account {
  readonly provider: string;
  readonly kind: AccountKind;
}

/** Who may use a plan account, and with which program. */
export const PlanTerm = { OwnerOnly: "account-owner-only", UnmodifiedProgramOnly: "unmodified-makers-program-only" } as const;
export type PlanTerm = (typeof PlanTerm)[keyof typeof PlanTerm];

/** The facts of a harness with an agent engine that no capability cell holds. */
export interface AgentFacts {
  readonly program: string | null;
  readonly accounts: readonly Account[];
  readonly planTerms?: readonly PlanTerm[];
  readonly protocols: readonly string[];
}
