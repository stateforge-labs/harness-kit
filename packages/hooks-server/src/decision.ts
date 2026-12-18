export const DecisionKind = { Allow: "allow", Deny: "deny", Ask: "ask" } as const;

export type DecisionKindName = (typeof DecisionKind)[keyof typeof DecisionKind];

export interface Decision {
  kind: DecisionKindName;
  ruleId: string | null;
  policySha256: string | null;
  role: string | null;
  requestedModel: string | null;
  effort: string | null;
  promptChars: number | null;
  promptSha256: string | null;
}

export class DecisionLog {
  readonly #decisions = new WeakMap<object, Decision>();

  record(raw: object, decision: Decision): void {
    this.#decisions.set(raw, decision);
  }

  take(raw: object): Decision | undefined {
    const decision = this.#decisions.get(raw);
    this.#decisions.delete(raw);
    return decision;
  }
}
