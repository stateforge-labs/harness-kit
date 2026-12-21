import { chmod, lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { EnvVar, processEnv, type EnvSource } from "../../src/env.ts";

export const SOCKET_NAME = "agent.sock";
/** Held by an agent while it replaces a stale socket and listens, so two agents never both do it. */
export const LISTEN_LOCK_NAME = "listen.lock";
export const LOCK_NAME = "start.lock";
/** The token an agent writes beside its socket while it holds the listen lock: it removes the socket at exit only when the token is still its own. */
export const OWNER_NAME = "agent.owner";
const DIR_NAME = "harness-hooks";
const DIR_MODE = 0o700;
const GROUP_OTHER_BITS = 0o077;

export class SocketDirError extends Error {}

const uid = (): number => process.getuid?.() ?? 0;

/** `$XDG_RUNTIME_DIR/harness-hooks` (only when the value is an absolute path, as in the shim), else `${TMPDIR:-/tmp}/harness-hooks-<uid>`. */
export function socketDir(source: EnvSource = processEnv()): string {
  const run = source[EnvVar.XdgRuntimeDir];
  if (run && isAbsolute(run)) return join(run, DIR_NAME);
  return join(source[EnvVar.Tmpdir] || "/tmp", `${DIR_NAME}-${uid()}`);
}

export const socketPath = (dir: string): string => join(dir, SOCKET_NAME);

/** Creates the socket directory (0700) when it is missing; refuses one that is a link, is not ours, or is open to group or others. */
export async function prepareSocketDir(dir: string): Promise<void> {
  const created = await mkdir(dir, { recursive: true, mode: DIR_MODE }).catch((error: unknown) => {
    throw new SocketDirError(`cannot create the socket directory ${dir}: ${(error as Error).message}`);
  });
  if (created !== undefined) await chmod(dir, DIR_MODE);
  const st = await lstat(dir).catch((error: unknown) => {
    throw new SocketDirError(`cannot read the socket directory ${dir}: ${(error as Error).message}`);
  });
  if (!st.isDirectory()) throw new SocketDirError(`${dir} is not a directory (a link is refused)`);
  if (st.uid !== uid()) throw new SocketDirError(`${dir} is not owned by this user`);
  if ((st.mode & GROUP_OTHER_BITS) !== 0) throw new SocketDirError(`${dir} has mode ${(st.mode & 0o777).toString(8)}; it must be 700`);
}
