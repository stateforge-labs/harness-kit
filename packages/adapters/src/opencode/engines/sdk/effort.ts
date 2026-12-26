import { CapabilityName, Engine, UnsupportedReason } from "../../../core/capability.ts";
import { EffortName } from "../../../core/engine-constants.ts";
import type { RunFailure } from "../../../core/failure.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import type { Effort } from "../../../core/run.ts";
import { RunMessage } from "./parent-constants.ts";

const UP_TO_MAX = ["low", "medium", "high", "xhigh", "max"];
const WITHOUT_XHIGH = ["low", "medium", "high", "max"];

/** The effort words each measured model has: those Claude Code sends to it unchanged. A model that is not here was never measured. */
export const EFFORT_BY_MODEL: ReadonlyMap<string, readonly string[]> = new Map([
  ["claude-opus-5-6", UP_TO_MAX],
  ["claude-sonnet-5-6", UP_TO_MAX],
  ["claude-opus-4-6", WITHOUT_XHIGH],
  ["claude-sonnet-4-6", WITHOUT_XHIGH],
  ["claude-haiku-4-5-20251001", []],
]);

const refused = (message: string, why: string): RunFailure => ({ kind: "unsupported", message, capability: CapabilityName.Effort, engine: Engine.Sdk, why });

/** The word the run of `model` sends, null for none. A word the model does not have is refused, never left out. */
export function effortWord(effort: Effort | undefined, model: string): Result<string | null, RunFailure> {
  if (effort === undefined || effort === EffortName.HarnessDefault) {
    return ok(null);
  }
  const word = typeof effort === "string" ? effort : effort.native;
  const words = EFFORT_BY_MODEL.get(model);
  if (words === undefined) {
    return fail(refused(RunMessage.EffortUnmeasuredModel, UnsupportedReason.NotImplemented));
  }
  return words.includes(word) ? ok(word) : fail(refused(RunMessage.EffortNotOfModel, UnsupportedReason.HarnessLimit));
}
