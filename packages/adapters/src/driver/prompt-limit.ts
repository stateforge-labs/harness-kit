import { Engine } from "../core/capability.ts";
import { measuredValue } from "../core/evidence.ts";
import { resolveTools } from "../core/policy.ts";
import type { ResolvedOptions } from "../core/raw-run.ts";
import { PLACEHOLDER_OUT_FILE, PLACEHOLDER_RUN_ID, PROMPT_PROBE_CWD, PROMPT_PROBE_TEXT } from "./constants.ts";
import { captureThrow } from "./execute.ts";
import type { HarnessDriver } from "./port.ts";

const PROBE_OPTIONS: ResolvedOptions = {
  model: null,
  effort: null,
  persist: true,
  maxArgvBytes: null,
  cwd: PROMPT_PROBE_CWD,
  tools: resolveTools(undefined, undefined),
};

/** The longest prompt the engine of this driver can carry, or null when the prompt does not go on the command line. */
export function promptLimitOfDriver<I extends string>(driver: HarnessDriver<I> | null, engine: Engine): number | null {
  const impl = engine === Engine.Sdk ? driver?.run.sdk : driver?.run.cli;
  const mode = driver?.credentials.modes[0];
  if (driver === null || impl === undefined || mode === undefined) {
    return null;
  }
  const described = captureThrow(() =>
    impl.describe?.({
      options: PROBE_OPTIONS,
      credential: { mode } as never,
      instructions: PROMPT_PROBE_TEXT,
      input: PROMPT_PROBE_TEXT,
      outFile: PLACEHOLDER_OUT_FILE,
      runId: PLACEHOLDER_RUN_ID,
    }),
  );
  if (!described.ok || described.value === undefined || !described.value.ok || described.value.value.engine !== Engine.Cli) {
    return null;
  }
  return described.value.value.args.some((arg) => arg.includes(PROMPT_PROBE_TEXT)) ? measuredValue(driver.profile.limits.maxArgBytes) : null;
}
