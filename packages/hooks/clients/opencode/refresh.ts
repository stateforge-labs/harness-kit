import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { delimiter, join } from "node:path";
import { EnvVar, processEnv, type EnvSource } from "../../src/env.ts";
import { refreshDue, type RefreshPlan } from "./refresh-due.ts";

const DETACHERS = ["setsid", "nohup"] as const;
const REFRESH_ARGS = ["--refresh", "--apply", "--quiet"];
const SH = "sh";

function onPath(name: string, source: EnvSource): string | undefined {
  for (const dir of (source[EnvVar.Path] ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, name))) return name;
  }
  return undefined;
}

/**
 * Starts `install.sh --refresh --apply --quiet` fully detached when it is due (refresh-due.ts). Never waits and never throws.
 * `plan`: a due check the caller already made.
 */
export function startRefresh(source: EnvSource = processEnv(), plan: RefreshPlan | undefined = refreshDue(source)): void {
  try {
    if (!plan) return;
    closeSync(openSync(plan.attempt, "w"));
    const detacher = DETACHERS.find((name) => onPath(name, source));
    const [command, args] = detacher ? [detacher, [SH, plan.script, ...REFRESH_ARGS]] : [SH, [plan.script, ...REFRESH_ARGS]];
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    (child as unknown as { on(e: string, l: () => void): unknown }).on("error", () => undefined);
    child.unref();
  } catch {
    return;
  }
}
