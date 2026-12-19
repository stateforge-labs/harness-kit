// Sockets the service manager hands to the agent (contract C8). Linux: systemd's LISTEN_* variables, each fd checked against /proc.
// macOS: launch_activate_socket (launchd.ts, loaded only there).
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { procAddress } from "./peer.ts";
import { RELAY } from "./relay-constants.ts";

const ENV_PID = "LISTEN_PID";
const ENV_FDS = "LISTEN_FDS";
const ENV_NAMES = "LISTEN_FDNAMES";
/** systemd passes the first fd as 3. */
const FIRST_FD = 3;
const MAX_FDS = 16;
export const FD_NAME_AGENT = "agent";
export const FD_NAME_RELAY = "relay";
export const LAUNCHD_NAME_AGENT = "Agent";
export const LAUNCHD_NAME_RELAY = "Relay";
const SOCKET_LINK = /^socket:\[(\d+)\]$/;
const PROC_UNIX = "/proc/net/unix";
/** The `Flags` column of /proc/net/unix: SO_ACCEPTCON is set on a listening socket. */
const UNIX_ACCEPTCON = 0x10000;
/** The `Type` column: SOCK_STREAM. */
const UNIX_STREAM = 1;
/** The `st` column of /proc/net/tcp for a listening socket. */
const TCP_LISTEN = "0A";
const SOCKET_MODE = 0o600;
const DIR_MODE = 0o700;
const PERMISSION_BITS = 0o777;

export interface InheritedFds {
  agent?: number;
  relay?: number;
}

/** The fds named for this process; removes the LISTEN_* variables from the environment whether they are used or not. */
export function takeLinuxFds(env: NodeJS.ProcessEnv = process.env, pid: number = process.pid): InheritedFds {
  const { [ENV_PID]: forPid, [ENV_FDS]: count, [ENV_NAMES]: names } = env;
  delete env[ENV_PID];
  delete env[ENV_FDS];
  delete env[ENV_NAMES];
  if (forPid !== String(pid) || count === undefined || !/^\d{1,2}$/.test(count)) return {};
  const n = Math.min(Number(count), MAX_FDS);
  const named = (names ?? "").split(":");
  const out: InheritedFds = {};
  for (let i = 0; i < n; i++) {
    if (named[i] === FD_NAME_AGENT) out.agent ??= FIRST_FD + i;
    else if (named[i] === FD_NAME_RELAY) out.relay ??= FIRST_FD + i;
  }
  return out;
}

/**
 * macOS socket activation (launchd.ts) is OFF: no Mac was available to run it (owner decision, G13 F1), so the agent never calls it and
 * darwin keeps the on-demand start of C10's fallback. Turn it on only after launchd.ts has run on a Mac; see contract C8 and C10.
 */
export const LAUNCHD_ACTIVATION_ENABLED = false;

/** The inherited fds of this process, or none. */
export async function inheritedFds(): Promise<InheritedFds> {
  if (process.platform === "linux") return takeLinuxFds();
  if (process.platform !== "darwin" || !LAUNCHD_ACTIVATION_ENABLED) return {};
  const { activateSocket } = await import("./launchd.ts");
  const [agent] = await activateSocket(LAUNCHD_NAME_AGENT);
  const [relay] = await activateSocket(LAUNCHD_NAME_RELAY);
  return { ...(agent === undefined ? {} : { agent }), ...(relay === undefined ? {} : { relay }) };
}

const readTable = (path: string): string[] => {
  try {
    return readFileSync(path, "utf8").split("\n").slice(1);
  } catch {
    return [];
  }
};

const socketInode = (fd: number): string | undefined => {
  try {
    return SOCKET_LINK.exec(readlinkSync(`/proc/self/fd/${fd}`))?.[1];
  } catch {
    return undefined;
  }
};

/** Why this fd is not the agent's listening unix socket at `path` (owner us, mode 0600, directory 0700), or undefined when it is. */
export function checkUnixFd(fd: number, path: string, dir: string): string | undefined {
  const uid = process.getuid?.();
  if (process.platform === "linux") {
    const inode = socketInode(fd);
    if (inode === undefined) return `fd ${fd} is not a socket`;
    // Num RefCount Protocol Flags Type St Inode Path
    const row = readTable(PROC_UNIX).map((line) => line.trim().split(/\s+/)).find((f) => f[6] === inode);
    if (row === undefined || row[7] === undefined) return `fd ${fd} is not a unix socket with a path`;
    if (row[7] !== path) return `fd ${fd} is bound to ${row[7]}, not ${path}`;
    if ((parseInt(row[3] ?? "", 16) & UNIX_ACCEPTCON) === 0 || Number(row[4]) !== UNIX_STREAM) return `fd ${fd} is not a listening stream socket`;
  }
  try {
    const file = lstatSync(path);
    if (!file.isSocket() || (uid !== undefined && file.uid !== uid) || (file.mode & PERMISSION_BITS) !== SOCKET_MODE) return `${path} is not a socket of this user with mode 600`;
    const parent = lstatSync(dir);
    if (!parent.isDirectory() || (uid !== undefined && parent.uid !== uid) || (parent.mode & PERMISSION_BITS) !== DIR_MODE) return `${dir} is not a directory of this user with mode 700`;
  } catch {
    return `${path} cannot be read`;
  }
  return undefined;
}

/** Why this fd is not a listening TCP socket on 127.0.0.1:`port`, or undefined when it is. (macOS: launchd's own plist names the address.) */
export function checkRelayFd(fd: number, port: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  const inode = socketInode(fd);
  if (inode === undefined) return `fd ${fd} is not a socket`;
  for (const table of [RELAY.ProcTcp, RELAY.ProcTcp6]) {
    // sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid timeout inode
    const row = readTable(table).map((line) => line.trim().split(/\s+/)).find((f) => f[9] === inode);
    if (row === undefined) continue;
    const [hexAddress = "", hexPort = ""] = (row[1] ?? "").split(":");
    if (row[3] !== TCP_LISTEN) return `fd ${fd} is not listening`;
    if (procAddress(hexAddress) !== RELAY.Host || parseInt(hexPort, 16) !== port) return `fd ${fd} is not 127.0.0.1:${port}`;
    return undefined;
  }
  return `fd ${fd} is not a TCP socket`;
}
