import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { EnvDefault, EnvVar, installDataHome, processEnv, type EnvSource } from "../../src/env.ts";

const STATE_NAME = "harness-hooks";
const CURRENT = "current";
const INSTALL_SCRIPT = "install.sh";
const STAMP = "refresh.stamp";
const ATTEMPT = "refresh.attempt";
const MS_PER_SECOND = 1000;
const DETACHERS = ["setsid", "nohup"] as const;
const REFRESH_ARGS = ["--refresh", "--apply", "--quiet"];
const SH = "sh";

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

function onPath(name: string, source: EnvSource): string | undefined {
  for (const dir of (source[EnvVar.Path] ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, name))) return name;
  }
  return undefined;
}

/**
 * Starts `install.sh --refresh --apply --quiet` fully detached when the install is there and the stamp is missing or
 * older than the interval. Never waits and never throws.
 */
export function startRefresh(source: EnvSource = processEnv()): void {
  try {
    const state = join(installDataHome(source), STATE_NAME);
    const script = join(state, CURRENT, INSTALL_SCRIPT);
    if (!existsSync(script)) return;
    // refresh.stamp is touched by install.sh --refresh once the server answered (the interval). refresh.attempt is
    // touched here (the short retry), so a server that is down does not start a refresh at every session.
    const interval = seconds(source, EnvVar.RefreshIntervalS, EnvDefault.RefreshIntervalS);
    const retry = seconds(source, EnvVar.RefreshRetryS, EnvDefault.RefreshRetryS);
    const attempt = join(state, ATTEMPT);
    if (interval > 0 && (ageMs(join(state, STAMP)) < interval * MS_PER_SECOND || ageMs(attempt) < retry * MS_PER_SECOND)) return;
    closeSync(openSync(attempt, "w"));
    const detacher = DETACHERS.find((name) => onPath(name, source));
    const [command, args] = detacher ? [detacher, [SH, script, ...REFRESH_ARGS]] : [SH, [script, ...REFRESH_ARGS]];
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    (child as unknown as { on(e: string, l: () => void): unknown }).on("error", () => undefined);
    child.unref();
  } catch {
    return;
  }
}
