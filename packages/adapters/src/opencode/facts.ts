import { HOOK_SUPPORT_UNKNOWN } from "../agent/constants.ts";
import { AccountKind, BrokenHook } from "../core/declared.ts";
import { deepFreeze } from "../core/profile.ts";
import type { DriverFacts } from "../driver/port.ts";
import { OPENCODE_CAPABILITIES } from "./capabilities.ts";
import { OPENCODE_AGENT_WORD, OPENCODE_ID, OPENCODE_KEY_PROVIDER } from "./id.ts";
import { OPENCODE_PROFILE } from "./profile.ts";
import { OPENCODE_SDK_VERSION } from "./sdk-version.ts";
import { OPENCODE_TOOL_NAMING } from "./tool-naming.ts";

const PROTOCOL = "anthropic-messages";

/** Everything the OpenCode driver says about itself without loading what runs it. */
export const OPENCODE_FACTS: DriverFacts<"opencode"> = deepFreeze({
  id: OPENCODE_ID,
  word: OPENCODE_AGENT_WORD,
  also: [],
  profile: OPENCODE_PROFILE,
  capabilities: OPENCODE_CAPABILITIES,
  hooks: HOOK_SUPPORT_UNKNOWN,
  agentFacts: {
    program: OPENCODE_SDK_VERSION,
    accounts: [{ provider: OPENCODE_KEY_PROVIDER, kind: AccountKind.Key }],
    protocols: [PROTOCOL],
    brokenHooks: { before_tool: BrokenHook.Refuses, stop: BrokenHook.RunFails },
    toolNaming: OPENCODE_TOOL_NAMING,
  },
});
