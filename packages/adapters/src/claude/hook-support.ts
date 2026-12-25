import { allHookPoints, HookPoint } from "../agent/constants.ts";
import { emulated, supported, type Support } from "../core/capability.ts";

const SESSION_START_HOW = "the SDK never fires SessionStart; the first prompt-submit carries the session context";

export const CLAUDE_HOOK_SUPPORT: Readonly<Record<HookPoint, Support>> = { ...allHookPoints(supported), [HookPoint.SessionStart]: emulated(SESSION_START_HOW) };
