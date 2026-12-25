import { CapabilityName, Engine, isUsable } from "../core/capability.ts";
import { statedBrokenHooks, type Account, type BrokenHooks } from "../core/declared.ts";
import { measuredValue } from "../core/evidence.ts";
import { harnessOptionsSchema } from "../core/harness-options-schema.ts";
import type { JsonObject } from "../core/json.ts";
import type { DriverFacts } from "../driver/port.ts";

export const DECLARATION_VERSION = 1;

/** What one harness with an agent engine can do, as plain data for a wire. */
export interface HarnessDeclaration {
  readonly version: typeof DECLARATION_VERSION;
  readonly harness: { readonly word: string; readonly also: readonly string[]; readonly program: string | null };
  readonly options: { readonly effort: readonly string[]; readonly max_turns: boolean; readonly output_schema: boolean; readonly resume: boolean; readonly max_budget: boolean };
  readonly harness_options: JsonObject;
  readonly accounts: readonly Account[];
  readonly protocols: readonly string[];
  readonly abilities: {
    readonly hooks: BrokenHooks;
    readonly resume: boolean;
    readonly usage: boolean;
    readonly structured_output: boolean;
  };
}

const EVERY_RUN_IS_TURN_LIMITED = true;

function has(facts: DriverFacts<string>, capability: CapabilityName): boolean {
  return isUsable(facts.capabilities[capability][Engine.Sdk]);
}

/** The declaration of one driver, or null when it has no agent engine. */
export function declarationFrom(facts: DriverFacts<string>): HarnessDeclaration | null {
  const agent = facts.agentFacts;
  if (agent === undefined) {
    return null;
  }
  const resume = has(facts, CapabilityName.Resume);
  const structured = has(facts, CapabilityName.StructuredOutput);
  return {
    version: DECLARATION_VERSION,
    harness: { word: facts.word ?? facts.id, also: [...(facts.also ?? [])], program: agent.program },
    options: {
      effort: [...(measuredValue(facts.profile.effort.accepted) ?? [])],
      max_turns: EVERY_RUN_IS_TURN_LIMITED,
      output_schema: structured,
      resume,
      max_budget: has(facts, CapabilityName.MaxBudget),
    },
    harness_options: harnessOptionsSchema(facts.harnessOptions?.schema),
    accounts: agent.accounts.map((account) => ({ ...account })),
    protocols: [...agent.protocols],
    abilities: { hooks: statedBrokenHooks(facts.hooks, agent.brokenHooks), resume, usage: has(facts, CapabilityName.PerTurnUsage), structured_output: structured },
  };
}
