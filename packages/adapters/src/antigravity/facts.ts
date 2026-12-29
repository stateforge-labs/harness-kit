import { HOOK_SUPPORT_UNKNOWN } from "../agent/constants.ts";
import { AccountKind } from "../core/declared.ts";
import { measuredValue } from "../core/evidence.ts";
import { deepFreeze } from "../core/profile.ts";
import type { DriverFacts } from "../driver/port.ts";
import { ANTIGRAVITY_CAPABILITIES } from "./capabilities.ts";
import { ANTIGRAVITY_AGENT_WORD, ANTIGRAVITY_ID } from "./id.ts";
import { ANTIGRAVITY_PROFILE } from "./profile.ts";

const PROVIDER = "google";

export const ANTIGRAVITY_FACTS: DriverFacts<"antigravity"> = deepFreeze({
  id: ANTIGRAVITY_ID,
  word: ANTIGRAVITY_AGENT_WORD,
  also: [],
  profile: ANTIGRAVITY_PROFILE,
  capabilities: ANTIGRAVITY_CAPABILITIES,
  hooks: HOOK_SUPPORT_UNKNOWN,
  agentFacts: {
    program: null,
    effort: measuredValue(ANTIGRAVITY_PROFILE.effort.accepted) ?? [],
    accounts: [
      { provider: PROVIDER, kind: AccountKind.Key },
      { provider: PROVIDER, kind: AccountKind.Plan },
    ],
    protocols: [],
  },
});
