// When the agent last forwarded a real hook (R2): the unit that starts at user-manager start refreshes the login only if a hook came in
// recently, so a login nobody uses is left to expire at the provider. One epoch-seconds line, mode 0600, written at most once a minute.
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installEnv, processEnv, type EnvSource } from "../../src/env.ts";
import { LOGIN_NEEDED_DIR } from "./relay-constants.ts";

export const LAST_HOOK_FILE = "last-hook";
/** A hook this recent makes the boot-time start refresh the login. */
export const WARM_MAX_AGE_S = 7 * 24 * 3600;
const WRITE_EVERY_MS = 60_000;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MS_PER_S = 1000;

export const lastHookFile = (source: EnvSource = processEnv()): string => join(installEnv(source).stateHome, LOGIN_NEEDED_DIR, LAST_HOOK_FILE);

let writtenAt = 0;
/** Records "a hook came in now", at most once a minute. Never throws and never waits for the disk. */
export function touchLastHook(file: string = lastHookFile(), now: number = Date.now()): void {
  if (now - writtenAt < WRITE_EVERY_MS) return;
  writtenAt = now;
  void (async () => {
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await mkdir(join(file, ".."), { recursive: true, mode: DIR_MODE });
      await writeFile(tmp, `${Math.floor(now / MS_PER_S)}\n`, { mode: FILE_MODE });
      await chmod(tmp, FILE_MODE);
      await rename(tmp, file);
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  })();
}

/** Seconds since the last recorded hook, or undefined when none was recorded. */
export async function lastHookAgeS(file: string = lastHookFile(), now: number = Date.now()): Promise<number | undefined> {
  const text = await readFile(file, "utf8").catch(() => "");
  const at = /^(\d{1,12})\n?$/.exec(text)?.[1];
  return at === undefined ? undefined : Math.max(0, Math.floor(now / MS_PER_S) - Number(at));
}
