import type { UnansweredReason } from "@stateforge-labs/harness-hooks";
import { HOOK_BROKEN, HookBrokenName } from "./constants.ts";

/** Thrown out of a gate callback that has no answer to give, so that the SDK's `onFailure: "block"` refuses the action. */
export class HookBrokenError extends Error {
  constructor(reason: UnansweredReason) {
    super(`${HOOK_BROKEN}: ${reason}`);
    this.name = HookBrokenName;
  }
}
