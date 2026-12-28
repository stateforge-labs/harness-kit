import { Kind, type Deny, type NeutralKind } from "@stateforge-labs/harness-hooks";
import { ToolOutcome } from "../core/run.ts";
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

/** The points after a tool ran, and how its call ended there. A deny at one of them comes too late to refuse the call. */
export const RAN_OUTCOMES: Readonly<Partial<Record<NeutralKind, ToolOutcome>>> = {
  [Kind.PostTool]: ToolOutcome.Done,
  [Kind.PostToolFailure]: ToolOutcome.Failed,
};
