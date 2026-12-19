// The "login needed" state (contract C9): a device flow needs a terminal, so an agent that the OS started cannot log in. It writes
// one line (the reason and the time, mode 0600) where `harness-hooks status` and the next session look; a login removes it.
import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { installEnv, processEnv, type EnvSource } from "../../src/env.ts";
import { LOGIN_NEEDED_DIR, LOGIN_NEEDED_FILE, LOGIN_NEEDED_PATTERN } from "./relay-constants.ts";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export const loginNeededFile = (source: EnvSource = processEnv()): string => join(installEnv(source).stateHome, LOGIN_NEEDED_DIR, LOGIN_NEEDED_FILE);

/** Writes the state. Never throws: a state directory that cannot be written must not stop the hook path. */
export async function recordLoginNeeded(file: string, reason: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const dir = join(file, "..");
    if ((await mkdir(dir, { recursive: true, mode: DIR_MODE })) !== undefined) await chmod(dir, DIR_MODE);
    const handle = await open(tmp, "wx", FILE_MODE);
    try {
      await handle.writeFile(`${reason} ${new Date().toISOString()}\n`);
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } catch {
    await rm(tmp, { force: true });
  }
}

export const clearLoginNeeded = (file: string): Promise<void> => rm(file, { force: true });

/** The recorded reason and time, or undefined when no login is needed. */
export async function readLoginNeeded(file: string): Promise<{ reason: string; since: string } | undefined> {
  const text = await readFile(file, "utf8").catch(() => "");
  const match = LOGIN_NEEDED_PATTERN.exec(text);
  return match === null ? undefined : { reason: match[1]!, since: match[2]! };
}
