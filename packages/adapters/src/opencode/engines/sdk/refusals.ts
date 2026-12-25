import type { AgentRunInput } from "../../../agent/engine.ts";
import { AgentMessage } from "../../../agent/constants.ts";
import { CapabilityName, Engine, UnsupportedReason } from "../../../core/capability.ts";
import { EngineMessage } from "../../../core/engine-constants.ts";
import type { RunFailure } from "../../../core/failure.ts";
import { ToolSetting } from "../../../core/policy.ts";
import { EnvVar } from "../../../env.ts";
import { PlanFacts, RunField, RunMessage } from "./parent-constants.ts";

const invalid = (message: string, field: string): RunFailure => ({ kind: "invalid-config", message, field });

const notYet = (capability: string): RunFailure => ({ kind: "unsupported", message: EngineMessage.Unsupported, capability, engine: Engine.Sdk, why: UnsupportedReason.NotImplemented });

function missingCapability(input: AgentRunInput): string | null {
  const { effort, outputSchema, resume, store, limits, hooks } = input.start;
  const asked: readonly (readonly [unknown, string])[] = [
    [effort, CapabilityName.Effort],
    [outputSchema, CapabilityName.StructuredOutput],
    [resume, CapabilityName.Resume],
    [store, CapabilityName.SessionStore],
    [limits?.maxBudgetUsd, CapabilityName.MaxBudget],
    [hooks, PlanFacts.Hooks],
  ];
  return asked.find(([value]) => value !== undefined)?.[1] ?? null;
}

/** What a run of this engine may not ask for. Nothing that was asked is left out silently. */
export function refusedRun(input: AgentRunInput): RunFailure | null {
  if ((input.start.model ?? "") === "") {
    return invalid(RunMessage.NeedsModel, RunField.Model);
  }
  if ((input.env[EnvVar.AnthropicApiKey] ?? "") === "") {
    return invalid(RunMessage.NeedsKey, RunField.Key);
  }
  if (input.options.tools.builtins !== ToolSetting.Off) {
    return invalid(RunMessage.NoBuiltins, RunField.Builtins);
  }
  if (input.start.harnessOptions !== undefined) {
    return invalid(AgentMessage.NoHarnessOptions, RunField.HarnessOptions);
  }
  const missing = missingCapability(input);
  return missing === null ? null : notYet(missing);
}
