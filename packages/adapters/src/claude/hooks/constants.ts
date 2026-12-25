import { ClaudeHook, Kind, type Deny, type NeutralKind } from "@stateforge-labs/harness-hooks";
import { HookPoint } from "../../agent/constants.ts";

export const SESSION_START_SOURCE = "startup";

/** The reason of every refusal made because the hooks broke. It never carries the text of the error. */
export const HOOK_BROKEN = "hook-broken";

/** The deny a gate event gets when the pipeline has no sound answer. */
export const BROKEN_DENY: Deny = Object.freeze({ reason: HOOK_BROKEN });

export const HookBrokenName = "HookBrokenError";

/** The matcher switch of the SDK: a callback that throws blocks the action. */
export const HookFailureMode = { Block: "block" } as const;

/** The events that ask before a tool runs: with no answer their callback throws. */
export const GATE_EVENTS: readonly string[] = [ClaudeHook.PreToolUse, ClaudeHook.PermissionRequest];

/** The events whose action the SDK can block. It ignores the switch on Stop. */
export const BLOCKING_EVENTS: readonly string[] = [...GATE_EVENTS, ClaudeHook.UserPromptSubmit];

export const HookField = {
  SessionId: "session_id",
  TranscriptPath: "transcript_path",
  Cwd: "cwd",
  EventName: "hook_event_name",
  Source: "source",
  ToolName: "tool_name",
  ToolUseId: "tool_use_id",
} as const;

export const CONTEXT_POINTS: Readonly<Partial<Record<NeutralKind, HookPoint>>> = {
  [Kind.SessionStart]: HookPoint.SessionStart,
  [Kind.PromptSubmit]: HookPoint.PromptSubmit,
  [Kind.PreTool]: HookPoint.PreTool,
  [Kind.PostTool]: HookPoint.PostTool,
  [Kind.Stop]: HookPoint.Stop,
};
