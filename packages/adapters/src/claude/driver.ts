import { CLAUDE_TOOLS } from "./tools.ts";
import { CLAUDE_COMMANDS } from "./commands.ts";
import { CredentialMode } from "../core/credential-plan.ts";
import { Engine } from "../core/capability.ts";
import { deepFreeze } from "../core/profile.ts";
import type { HarnessDriver } from "../driver/port.ts";
import { CLAUDE_CREDENTIAL_VARS, claudeCredentialPlan, credentialFromClaude } from "./credentials.ts";
import { claudeCli } from "./engines/cli.ts";
import { claudeSdkEngine } from "./engines/sdk.ts";
import { CLAUDE_FACTS } from "./facts.ts";
import { claudeHookCallbacks } from "./hooks/index.ts";
import { inspectClaude } from "./inspect.ts";
import { claudePlanNotes } from "./plan-notes.ts";
import { claudePolicyNotice } from "./policy-notice.ts";

export const CLAUDE_DRIVER: HarnessDriver<"claude"> = Object.freeze({
  ...CLAUDE_FACTS,
  ...deepFreeze({
    toolFacts: CLAUDE_TOOLS,
    commands: CLAUDE_COMMANDS,
    credentials: {
      modes: [CredentialMode.ApiKey, CredentialMode.LoginStore, CredentialMode.Token, CredentialMode.Cloud],
      variables: CLAUDE_CREDENTIAL_VARS,
      from: credentialFromClaude,
      plan: claudeCredentialPlan,
      policyNotice: claudePolicyNotice,
      inspect: inspectClaude,
    },
    run: { engines: [Engine.Cli], cli: claudeCli, agent: claudeSdkEngine({ hooks: claudeHookCallbacks }) },
    planNotes: claudePlanNotes,
  }),
});
