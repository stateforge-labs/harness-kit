import { AsyncLocalStorage } from "node:async_hooks";

export const SERVER_TIMING = "server-timing";
const DECIMALS = 2;

/** What middleware reports about one request, read when the answer is built. */
export interface RequestTiming {
  policy?: { hit: boolean; durMs: number };
}

const store = new AsyncLocalStorage<RequestTiming>();

/** Runs `fn` so that `notePolicyLookup` inside it (also across awaits) writes to `timing`. */
export const withRequestTiming = <T>(timing: RequestTiming, fn: () => T): T => store.run(timing, fn);

/** Called by the policy middleware after it looked a policy up; a no-op outside a request. */
export function notePolicyLookup(hit: boolean, durMs: number): void {
  const timing = store.getStore();
  if (timing !== undefined) timing.policy = { hit, durMs };
}

const ms = (value: number): string => value.toFixed(DECIMALS);

/** The `Server-Timing` value: `total`, plus `policy` when a policy was looked up. */
export function serverTimingValue(totalMs: number, timing: RequestTiming): string {
  const policy = timing.policy === undefined ? "" : `, policy;desc="${timing.policy.hit ? "hit" : "miss"}";dur=${ms(timing.policy.durMs)}`;
  return `total;dur=${ms(totalMs)}${policy}`;
}
