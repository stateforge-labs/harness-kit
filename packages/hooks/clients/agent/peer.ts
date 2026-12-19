import { readFile } from "node:fs/promises";
import { endianness } from "node:os";
import { RELAY } from "./relay-constants.ts";

const MAPPED_PREFIX = "00000000000000000000ffff";
const IPV4_MAPPED = "::ffff:";

/** The bytes of one 32-bit word as /proc prints it: in host byte order, so a little-endian host prints them reversed. */
function wordBytes(hex: string): string {
  const pairs = hex.match(/../g) ?? [];
  return (endianness() === "LE" ? pairs.reverse() : pairs).join("");
}

/** `/proc/net/tcp` prints 8 hex chars, `/proc/net/tcp6` 32. Returns dotted IPv4 (also for an IPv4-mapped IPv6 address), else the 32 hex chars of the address. */
export function procAddress(hex: string): string | undefined {
  if (/^[0-9A-Fa-f]{8}$/.test(hex)) return dotted(wordBytes(hex));
  if (!/^[0-9A-Fa-f]{32}$/.test(hex)) return undefined;
  const bytes = (hex.match(/.{8}/g) ?? []).map(wordBytes).join("").toLowerCase();
  return bytes.startsWith(MAPPED_PREFIX) ? dotted(bytes.slice(MAPPED_PREFIX.length)) : bytes;
}

const dotted = (hexBytes: string): string => (hexBytes.match(/../g) ?? []).map((b) => parseInt(b, 16)).join(".");

export interface Endpoint {
  address: string;
  port: number;
}

const endpointOf = (field: string | undefined): Endpoint | undefined => {
  const [hexAddress = "", hexPort = ""] = (field ?? "").split(":");
  const address = procAddress(hexAddress);
  return address === undefined ? undefined : { address, port: parseInt(hexPort, 16) };
};

const same = (a: Endpoint | undefined, b: Endpoint): boolean => a !== undefined && a.address === b.address && a.port === b.port;

/**
 * The uid of the socket in `table` (the text of /proc/net/tcp or tcp6) that has `local` as its local and `remote` as its remote
 * address. Both are matched: the same local port can also belong to an old connection to another server (TIME_WAIT, uid 0).
 */
export function uidOfConnection(table: string, local: Endpoint, remote: Endpoint): number | undefined {
  for (const line of table.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (!same(endpointOf(fields[1]), local) || !same(endpointOf(fields[2]), remote)) continue;
    const uid = Number(fields[7]);
    if (Number.isInteger(uid)) return uid;
  }
  return undefined;
}

// Read off the event loop: the kernel builds /proc/net/tcp row by row, which takes ~15 ms on a host with 1500 sockets.
const readTable = (path: string): Promise<string> => readFile(path, "utf8").catch(() => "");

/** One read of both tables is shared by the connections that arrive within this long (a flood costs one read, not one per connection). */
const TABLE_CACHE_MS = 5;
let cached: { at: number; tables: Promise<string[]> } | undefined;
function tables(maxAgeMs: number): { at: number; tables: Promise<string[]> } {
  if (cached === undefined || Date.now() - cached.at > maxAgeMs) cached = { at: Date.now(), tables: Promise.all([RELAY.ProcTcp, RELAY.ProcTcp6].map(readTable)) };
  return cached;
}

/** The ends of a TCP connection as a Bun or a Node socket reports them (the relay listens on loopback only, so the local address is known). */
export interface PeerSocket {
  remoteAddress?: string;
  remotePort?: number;
  localPort?: number;
}

/** True when the peer of this TCP connection runs as this user. False when it cannot be shown (no row, an unreadable table). */
export async function peerIsSelf(socket: PeerSocket): Promise<boolean> {
  const { remoteAddress, remotePort, localPort } = socket;
  const self = process.getuid?.();
  if (remoteAddress === undefined || remotePort === undefined || localPort === undefined || self === undefined) return false;
  const peer = { address: remoteAddress.replace(IPV4_MAPPED, ""), port: remotePort };
  const server = { address: RELAY.Host, port: localPort };
  const find = async (read: { tables: Promise<string[]> }): Promise<number | undefined> => {
    for (const table of await read.tables) {
      const uid = uidOfConnection(table, peer, server);
      if (uid !== undefined) return uid;
    }
    return undefined;
  };
  const started = Date.now();
  const shared = tables(TABLE_CACHE_MS);
  let uid = await find(shared);
  // A connection that is newer than the shared read is not in it: read again, once.
  if (uid === undefined && shared.at < started) uid = await find(tables(-1));
  return uid !== undefined && uid === self;
}
