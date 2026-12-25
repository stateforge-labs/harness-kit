import { Harness } from "@stateforge-labs/harness-hooks";
import { CredentialMode } from "../core/credential-plan.ts";
import { Engine } from "../core/capability.ts";
import { deepFreeze } from "../core/profile.ts";
import type { HarnessDriver } from "../driver/port.ts";
import { CLAUDE_CAPABILITIES } from "./capabilities.ts";
import { CLAUDE_CREDENTIAL_VARS, claudeCredentialPlan, credentialFromClaude } from "./credentials.ts";
import { claudeCli } from "./engines/cli.ts";
import { claudeSdkEngine } from "./engines/sdk.ts";
import { CLAUDE_HARNESS_OPTIONS } from "./harness-options.ts";
import { CLAUDE_HOOK_SUPPORT } from "./hook-support.ts";
import { claudeHookCallbacks } from "./hooks/index.ts";
import { inspectClaude } from "./inspect.ts";
import { claudePlanNotes } from "./plan-notes.ts";
import { claudePolicyNotice } from "./policy-notice.ts";
import { CLAUDE_PROFILE } from "./profile.ts";

const CLAUDE_FROZEN: HarnessDriver<"claude"> = deepFreeze({
  id: Harness.Claude,
  profile: CLAUDE_PROFILE,
  capabilities: CLAUDE_CAPABILITIES,
  credentials: {
    modes: [CredentialMode.ApiKey, CredentialMode.LoginStore, CredentialMode.Token, CredentialMode.Cloud],
    variables: CLAUDE_CREDENTIAL_VARS,
    from: credentialFromClaude,
    plan: claudeCredentialPlan,
    policyNotice: claudePolicyNotice,
    inspect: inspectClaude,
  },
  run: { engines: [Engine.Cli], cli: claudeCli, agent: claudeSdkEngine({ hooks: claudeHookCallbacks }) },
  hooks: CLAUDE_HOOK_SUPPORT,
  planNotes: claudePlanNotes,
});

/** The schema stays unfrozen: zod writes into it on first use. */
export const CLAUDE_DRIVER: HarnessDriver<"claude"> = Object.freeze({ ...CLAUDE_FROZEN, harnessOptions: Object.freeze({ schema: CLAUDE_HARNESS_OPTIONS }) });
