import { ClaudeHook } from "@stateforge-labs/harness-hooks";
import { HOOK_BROKEN } from "../../agent/constants.ts";

export const SESSION_START_SOURCE = "startup";

export { HOOK_BROKEN };
export { BROKEN_DENY } from "../../agent/hook-verdict.ts";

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
  ToolCalls: "tool_calls",
} as const;
