import { readFileSync, readdirSync, readlinkSync } from "node:fs";

const SOCKET_LINK = /^socket:\[(\d+)\]$/;
const TCP_LISTEN = "0A";

const readLines = (path: string): string[] => {
  try {
    return readFileSync(path, "utf8").split("\n").slice(1);
  } catch {
    return [];
  }
};

/** The pids of a process and of all its descendants (Linux /proc). */
export function processTree(pid: number): number[] {
  const out: number[] = [];
  const walk = (p: number): void => {
    if (out.includes(p)) return;
    out.push(p);
    let tasks: string[] = [];
    try {
      tasks = readdirSync(`/proc/${p}/task`);
    } catch {
      return;
    }
    for (const t of tasks) {
      try {
        for (const child of readFileSync(`/proc/${p}/task/${t}/children`, "utf8").split(" ").filter(Boolean)) walk(Number(child));
      } catch {
        // the task ended
      }
    }
  };
  walk(pid);
  return out;
}

/** The TCP ports (listening sockets, IPv4 and IPv6) that the given processes hold: empty when none of them listens on TCP. */
export function tcpListenersOf(pids: number[]): number[] {
  const inodes = new Set<string>();
  for (const pid of pids) {
    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        const inode = SOCKET_LINK.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1];
        if (inode !== undefined) inodes.add(inode);
      }
    } catch {
      // the process ended or is not ours
    }
  }
  const ports: number[] = [];
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    for (const line of readLines(table)) {
      // sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid timeout inode
      const f = line.trim().split(/\s+/);
      if (f[3] === TCP_LISTEN && f[9] !== undefined && inodes.has(f[9])) ports.push(parseInt((f[1] ?? "").split(":")[1] ?? "0", 16));
    }
  }
  return ports;
}
