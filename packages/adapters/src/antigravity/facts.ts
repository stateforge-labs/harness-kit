import { CapabilityName } from "../core/capability.ts";
import { AccountKind, BrokenHook } from "../core/declared.ts";
import { measurementOf } from "../core/measurement.ts";
import { deepFreeze } from "../core/profile.ts";
import type { DriverFacts } from "../driver/port.ts";
import { ANTIGRAVITY_CAPABILITIES } from "./capabilities.ts";
import { ANTIGRAVITY_HARNESS_OPTIONS } from "./harness-options.ts";
import { ANTIGRAVITY_HOOK_SUPPORT } from "./hook-support.ts";
import { ANTIGRAVITY_BINARY, ANTIGRAVITY_AGENT_WORD, ANTIGRAVITY_ID, ANTIGRAVITY_VERSION } from "./id.ts";
import { ANTIGRAVITY_MEASUREMENTS } from "./measurements.ts";
import { ANTIGRAVITY_PROFILE } from "./profile.ts";
import { ANTIGRAVITY_TOOL_NAMING } from "./tool-naming.ts";

const PROVIDER = "google";
const PROTOCOL = "google-gemini";

export const ANTIGRAVITY_FACTS: DriverFacts<"antigravity"> = Object.freeze({
  ...deepFreeze({
    id: ANTIGRAVITY_ID,
    word: ANTIGRAVITY_AGENT_WORD,
    also: [ANTIGRAVITY_BINARY],
    profile: ANTIGRAVITY_PROFILE,
    capabilities: ANTIGRAVITY_CAPABILITIES,
    hooks: ANTIGRAVITY_HOOK_SUPPORT,
    agentFacts: {
      program: ANTIGRAVITY_VERSION,
      effort: measurementOf(ANTIGRAVITY_MEASUREMENTS, CapabilityName.Effort)?.words ?? [],
      accounts: [
        { provider: PROVIDER, kind: AccountKind.Key },
        { provider: PROVIDER, kind: AccountKind.Plan },
      ],
      protocols: [PROTOCOL],
      brokenHooks: { before_tool: BrokenHook.Refuses, stop: BrokenHook.RunFails },
      toolNaming: ANTIGRAVITY_TOOL_NAMING,
    },
  }),
  harnessOptions: Object.freeze({ schema: ANTIGRAVITY_HARNESS_OPTIONS }),
});
