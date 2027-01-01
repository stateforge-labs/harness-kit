import { z } from "zod";

export const PreToolDecision = z.enum(["allow", "deny", "ask", "force_ask", "auto_approve", "deny_unless_prior_grant"]);

export const PreInvocationTermination = z.enum(["", "terminate"]);

export const PostInvocationTermination = z.enum(["", "force_continue", "terminate"]);

export const StopDecision = z.enum(["continue"]);

export const TerminationReason = z.enum([
  "NO_TOOL_CALL",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
  "MAX_TOKEN_BUDGET_EXCEEDED",
  "ERROR",
  "USER_CANCELED",
  "TERMINAL_STEP_TYPE",
  "TERMINAL_CUSTOM_HOOK",
  "INJECTED_RESPONSE",
]);
