import type { EventHandler } from "./types.ts";
import { handler as PostInvocation } from "./PostInvocation.ts";
import { handler as PostToolUse } from "./PostToolUse.ts";
import { handler as PreInvocation } from "./PreInvocation.ts";
import { handler as PreToolUse } from "./PreToolUse.ts";
import { handler as SessionStart } from "./SessionStart.ts";
import { handler as Stop } from "./Stop.ts";

export const handlers: ReadonlyMap<string, EventHandler> = new Map([
  [PostInvocation.event, PostInvocation],
  [PostToolUse.event, PostToolUse],
  [PreInvocation.event, PreInvocation],
  [PreToolUse.event, PreToolUse],
  [SessionStart.event, SessionStart],
  [Stop.event, Stop],
]);
