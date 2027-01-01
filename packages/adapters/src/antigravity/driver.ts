import { ANTIGRAVITY_TOOLS } from "./tools.ts";
import { ANTIGRAVITY_COMMANDS } from "./commands.ts";
import { Engine } from "../core/capability.ts";
import { CredentialMode } from "../core/credential-plan.ts";
import { deepFreeze } from "../core/profile.ts";
import type { HarnessDriver } from "../driver/port.ts";
import { ANTIGRAVITY_CREDENTIAL_VARS, antigravityCredentialPlan, credentialFromAntigravity } from "./credentials.ts";
import { antigravityAgentEngine } from "./engines/agent.ts";
import { antigravityCli } from "./engines/cli.ts";
import { ANTIGRAVITY_FACTS } from "./facts.ts";
import { inspectAntigravity } from "./inspect.ts";
import { antigravityPlanNotes } from "./plan-notes.ts";
import { antigravityPolicyNotice } from "./policy.ts";

export const ANTIGRAVITY_DRIVER: HarnessDriver<"antigravity"> = Object.freeze({
  ...ANTIGRAVITY_FACTS,
  ...deepFreeze({
    toolFacts: ANTIGRAVITY_TOOLS,
    commands: ANTIGRAVITY_COMMANDS,
    credentials: {
      modes: [CredentialMode.ApiKey, CredentialMode.LoginStore, CredentialMode.Cloud],
      variables: ANTIGRAVITY_CREDENTIAL_VARS,
      from: credentialFromAntigravity,
      plan: antigravityCredentialPlan,
      policyNotice: antigravityPolicyNotice,
      inspect: inspectAntigravity,
    },
    run: {
      engines: [Engine.Cli],
      cli: antigravityCli,
      agent: antigravityAgentEngine(),
    },
    planNotes: antigravityPlanNotes,
  }),
});
