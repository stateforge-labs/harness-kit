import { Engine } from "../core/capability.ts";
import { CredentialMode } from "../core/credential-plan.ts";
import { deepFreeze } from "../core/profile.ts";
import type { HarnessDriver } from "../driver/port.ts";
import { credentialFromOpencode, OPENCODE_CREDENTIAL_VARS, openCodeCredentialPlan } from "./credentials.ts";
import { opencodeCli } from "./engines/cli.ts";
import { OPENCODE_FACTS } from "./facts.ts";
import { inspectOpencode } from "./inspect.ts";
import { opencodePlanNotes } from "./plan-notes.ts";

export const OPENCODE_DRIVER: HarnessDriver<"opencode"> = deepFreeze({
  ...OPENCODE_FACTS,
  credentials: {
    modes: [CredentialMode.ApiKey, CredentialMode.LoginStore],
    variables: OPENCODE_CREDENTIAL_VARS,
    from: credentialFromOpencode,
    plan: openCodeCredentialPlan,
    policyNotice: () => null,
    inspect: inspectOpencode,
  },
  run: { engines: [Engine.Cli], cli: opencodeCli },
  planNotes: opencodePlanNotes,
});
