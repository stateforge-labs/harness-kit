import { HookPoint } from "../agent/constants.ts";
import type { Support } from "../core/capability.ts";
import { measuredSupport } from "../core/measurement.ts";
import { CLAUDE_MEASUREMENTS } from "./measurements.ts";

const SESSION_START_HOW = "the SDK never fires SessionStart; the first prompt-submit carries the session context";

const EMULATED: Partial<Record<HookPoint, string>> = { [HookPoint.SessionStart]: SESSION_START_HOW };

const measured = (point: HookPoint): readonly [HookPoint, Support] => [point, measuredSupport(CLAUDE_MEASUREMENTS, point, EMULATED[point])];

export const CLAUDE_HOOK_SUPPORT = Object.fromEntries(Object.values(HookPoint).map(measured)) as Readonly<Record<HookPoint, Support>>;
