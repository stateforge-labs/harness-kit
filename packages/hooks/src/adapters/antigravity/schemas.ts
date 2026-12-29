import type { z } from "zod";
import { AntigravityHook } from "./names.ts";
import { schema as PostInvocation } from "./events/PostInvocation.ts";
import { schema as PostToolUse } from "./events/PostToolUse.ts";
import { schema as PreInvocation } from "./events/PreInvocation.ts";
import { schema as PreToolUse } from "./events/PreToolUse.ts";
import { schema as SessionStart } from "./events/SessionStart.ts";
import { schema as Stop } from "./events/Stop.ts";

export const schemas: ReadonlyMap<string, z.ZodType> = new Map<string, z.ZodType>([
  [AntigravityHook.PostInvocation, PostInvocation],
  [AntigravityHook.PostToolUse, PostToolUse],
  [AntigravityHook.PreInvocation, PreInvocation],
  [AntigravityHook.PreToolUse, PreToolUse],
  [AntigravityHook.SessionStart, SessionStart],
  [AntigravityHook.Stop, Stop],
]);
