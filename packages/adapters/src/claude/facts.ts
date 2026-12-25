import { CapabilityName } from "../core/capability.ts";
import { AccountKind, BrokenHook, PlanTerm } from "../core/declared.ts";
import { measurementOf } from "../core/measurement.ts";
import { deepFreeze } from "../core/profile.ts";
import type { DriverFacts } from "../driver/port.ts";
import { CLAUDE_CAPABILITIES } from "./capabilities.ts";
import { CLAUDE_HARNESS_OPTIONS } from "./harness-options.ts";
import { CLAUDE_HOOK_SUPPORT } from "./hook-support.ts";
import { CLAUDE_AGENT_WORD, CLAUDE_ID } from "./id.ts";
import { CLAUDE_MEASUREMENTS } from "./measurements.ts";
import { CLAUDE_PROFILE } from "./profile.ts";
import { CLAUDE_SDK_VERSION } from "./sdk-version.ts";
import { CLAUDE_TOOL_NAMING } from "./tool-naming.ts";

const PROVIDER = "anthropic";
const PROTOCOL = "anthropic-messages";

/** Everything the Claude driver says about itself without loading what runs it. The schema stays unfrozen: zod writes into it. */
export const CLAUDE_FACTS: DriverFacts<"claude"> = Object.freeze({
  ...deepFreeze({
    id: CLAUDE_ID,
    word: CLAUDE_AGENT_WORD,
    also: [CLAUDE_ID],
    profile: CLAUDE_PROFILE,
    capabilities: CLAUDE_CAPABILITIES,
    hooks: CLAUDE_HOOK_SUPPORT,
    agentFacts: {
      program: CLAUDE_SDK_VERSION,
      effort: measurementOf(CLAUDE_MEASUREMENTS, CapabilityName.Effort)?.words ?? [],
      accounts: [
        { provider: PROVIDER, kind: AccountKind.Key },
        { provider: PROVIDER, kind: AccountKind.Plan },
      ],
      planTerms: [PlanTerm.OwnerOnly, PlanTerm.UnmodifiedProgramOnly],
      protocols: [PROTOCOL],
      brokenHooks: { before_tool: BrokenHook.Refuses, stop: BrokenHook.RunFails },
      toolNaming: CLAUDE_TOOL_NAMING,
    },
  }),
  harnessOptions: Object.freeze({ schema: CLAUDE_HARNESS_OPTIONS }),
});
