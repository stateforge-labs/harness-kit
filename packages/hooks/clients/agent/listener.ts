import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { procAddress } from "./peer.ts";
import { RELAY } from "./relay-constants.ts";

const LISTEN_STATE = "0A";
const WILDCARD_V6 = "0".repeat(32);
// The addresses of a listener that a connection to 127.0.0.1:<port> reaches (a dual-stack wildcard included).
const REACHABLE: ReadonlySet<string> = new Set([RELAY.Host, "0.0.0.0", WILDCARD_V6]);

/** The uids of the sockets in `tables` (text of /proc/net/tcp and tcp6) that listen where a connection to 127.0.0.1:<port> lands. */
export function listenerUids(tables: readonly string[], port: number): number[] {
  const uids: number[] = [];
  for (const table of tables) {
    for (const line of table.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] !== LISTEN_STATE) continue;
      const [hexAddress = "", hexPort = ""] = (fields[1] ?? "").split(":");
      const address = procAddress(hexAddress);
      if (address === undefined || parseInt(hexPort, 16) !== port || !REACHABLE.has(address)) continue;
      const uid = Number(fields[7]);
      if (Number.isInteger(uid)) uids.push(uid);
    }
  }
  return uids;
}

/** The TCP tables; a test seam (`HOOK_TEST_SEAMS=1`, `HOOK_PROC_NET_DIR`) names a directory with its own `tcp` and `tcp6`. */
export async function readTcpTables(env: Record<string, string | undefined> = process.env): Promise<string[]> {
  const dir = env.HOOK_TEST_SEAMS === "1" ? env.HOOK_PROC_NET_DIR : undefined;
  const paths = dir ? [join(dir, "tcp"), join(dir, "tcp6")] : [RELAY.ProcTcp, RELAY.ProcTcp6];
  return Promise.all(paths.map((path) => readFile(path, "utf8").catch(() => "")));
}

export type PortOwner = "none" | "self" | "other";

/** Who listens on the port: nobody, only this user, or at least one other uid. */
export function portOwner(tables: readonly string[], port: number, self = process.getuid?.()): PortOwner {
  const uids = listenerUids(tables, port);
  if (uids.length === 0) return "none";
  return uids.every((uid) => uid === self) ? "self" : "other";
}
