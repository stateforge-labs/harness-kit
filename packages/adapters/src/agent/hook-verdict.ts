import { Kind, type Deny, type NeutralKind } from "@stateforge-labs/harness-hooks";
import { HOOK_BROKEN, HookPoint } from "./constants.ts";

/** The deny a gate event gets when the pipeline has no sound answer. */
export const BROKEN_DENY: Deny = Object.freeze({ reason: HOOK_BROKEN });

export const CONTEXT_POINTS: Readonly<Partial<Record<NeutralKind, HookPoint>>> = {
  [Kind.SessionStart]: HookPoint.SessionStart,
  [Kind.PromptSubmit]: HookPoint.PromptSubmit,
  [Kind.PreTool]: HookPoint.PreTool,
  [Kind.PostTool]: HookPoint.PostTool,
  [Kind.Stop]: HookPoint.Stop,
};
