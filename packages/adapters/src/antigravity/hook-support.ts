import { HookPoint } from "../agent/constants.ts";
import type { Support } from "../core/capability.ts";
import { measuredSupport } from "../core/measurement.ts";
import { ANTIGRAVITY_MEASUREMENTS } from "./measurements.ts";

const measured = (point: HookPoint): readonly [HookPoint, Support] => [point, measuredSupport(ANTIGRAVITY_MEASUREMENTS, point)];

export const ANTIGRAVITY_HOOK_SUPPORT = Object.fromEntries(Object.values(HookPoint).map(measured)) as Readonly<Record<HookPoint, Support>>;
