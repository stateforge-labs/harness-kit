import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { EnvDefault, EnvVar, installDataHome, processEnv, type EnvSource } from "../../src/env.ts";

// Whether the daily `install.sh --refresh` is due. Only fs and env: the compiled binary checks it on every SessionStart without loading
// node:child_process (refresh.ts starts the refresh when this says so).

const STATE_NAME = "harness-hooks";
const CURRENT = "current";
const INSTALL_SCRIPT = "install.sh";
const STAMP = "refresh.stamp";
const ATTEMPT = "refresh.attempt";
const MS_PER_SECOND = 1000;

const seconds = (source: EnvSource, name: string, fallback: number): number => {
  const raw = source[name];
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : fallback;
};

function ageMs(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export interface RefreshPlan {
  script: string;
  attempt: string;
}

/**
 * The install script and the attempt stamp when a refresh is due: the install is there and refresh.stamp (touched by
 * install.sh --refresh once the server answered: the interval) and refresh.attempt (touched when one starts: the short retry, so a
 * server that is down does not start a refresh at every session) are both old enough. Never throws.
 */
export function refreshDue(source: EnvSource = processEnv()): RefreshPlan | undefined {
  try {
    const state = join(installDataHome(source), STATE_NAME);
    const script = join(state, CURRENT, INSTALL_SCRIPT);
    if (!existsSync(script)) return undefined;
    const interval = seconds(source, EnvVar.RefreshIntervalS, EnvDefault.RefreshIntervalS);
    const retry = seconds(source, EnvVar.RefreshRetryS, EnvDefault.RefreshRetryS);
    const attempt = join(state, ATTEMPT);
    if (interval > 0 && (ageMs(join(state, STAMP)) < interval * MS_PER_SECOND || ageMs(attempt) < retry * MS_PER_SECOND)) return undefined;
    return { script, attempt };
  } catch {
    return undefined;
  }
}

/** Makes the next `refreshDue` answer yes: the stamps are removed. Never throws. */
export function forceRefresh(source: EnvSource = processEnv()): void {
  try {
    const state = join(installDataHome(source), STATE_NAME);
    for (const name of [STAMP, ATTEMPT]) rmSync(join(state, name), { force: true });
  } catch {
    return;
  }
}
