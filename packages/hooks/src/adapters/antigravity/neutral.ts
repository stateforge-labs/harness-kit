import { Kind, type NeutralKind } from "../../core/event.ts";
import { AntigravityHook } from "./names.ts";

const KINDS: ReadonlyMap<string, NeutralKind> = new Map<string, NeutralKind>([
  [AntigravityHook.SessionStart, Kind.SessionStart],
  [AntigravityHook.PreToolUse, Kind.PreTool],
  [AntigravityHook.PostToolUse, Kind.PostTool],
  [AntigravityHook.PreInvocation, Kind.PromptSubmit],
  [AntigravityHook.PostInvocation, Kind.Other],
  [AntigravityHook.Stop, Kind.Stop],
]);

export const kindOf = (native: string): NeutralKind => KINDS.get(native) ?? Kind.Other;
