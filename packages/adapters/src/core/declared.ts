import { HookPoint } from "../agent/constants.ts";
import { isUsable, type Support } from "./capability.ts";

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

/** What a harness does at a hook point when the consumer's hook breaks. */
export const BrokenHook = { Refuses: "refuses", RunFails: "run-fails" } as const;

/** What a driver states about broken hooks. A point it does not name makes no claim. */
export interface BrokenHooks {
  readonly before_tool?: typeof BrokenHook.Refuses;
  readonly stop?: typeof BrokenHook.RunFails;
}

/** How a harness names the tools that are not its built-ins: the finishing tool of a structured output, and the tools of a server. */
export interface ToolNaming {
  readonly toolWord: (name: string) => string;
  readonly finishingTool: string;
  readonly serverPrefix: string;
  readonly serverSeparator: string;
}

/** The facts of a harness with an agent engine that no capability cell holds. */
export interface AgentFacts {
  readonly program: string | null;
  readonly effort?: readonly string[];
  readonly accounts: readonly Account[];
  readonly planTerms?: readonly PlanTerm[];
  readonly protocols: readonly string[];
  readonly brokenHooks?: BrokenHooks;
  readonly toolNaming?: ToolNaming;
}

const usableHook = (support: Support | undefined): boolean => support !== undefined && isUsable(support);

/** What the driver states about broken hooks, for the points whose hook support is usable. */
export function statedBrokenHooks(hooks: Readonly<Record<HookPoint, Support>> | undefined, stated: BrokenHooks = {}): BrokenHooks {
  const beforeTool = usableHook(hooks?.[HookPoint.PreTool]) ? stated.before_tool : undefined;
  const stop = usableHook(hooks?.[HookPoint.Stop]) ? stated.stop : undefined;
  return {
    ...(beforeTool === undefined ? {} : { before_tool: beforeTool }),
    ...(stop === undefined ? {} : { stop }),
  };
}
