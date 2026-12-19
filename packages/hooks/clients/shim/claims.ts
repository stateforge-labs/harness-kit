import type { ShimEnv } from "../../src/env.ts";
import { EXTRA_HEADER_PREFIX, SHIM_ENV_VALUE_PATTERN } from "./headers-constants.ts";

/** The claim headers (`x-hook-project`, ...) taken from the environment values named in `HOOK_SHIM_ENV_HEADERS`. No other imports: the hook path of the binary uses it. */
export function envClaimHeaders(env: Pick<ShimEnv, "envHeaders" | "envValues">): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [envName, claim] of Object.entries(env.envHeaders)) {
    const value = env.envValues[envName];
    if (value !== undefined && SHIM_ENV_VALUE_PATTERN.test(value)) out[`${EXTRA_HEADER_PREFIX}${claim}`] = value;
  }
  return out;
}
