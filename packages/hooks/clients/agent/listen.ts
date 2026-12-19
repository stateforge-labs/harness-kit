// The agent's two listeners (contract C8). Bun serves a path, a port or an inherited fd through `Bun.listen`; `Bun.serve` and
// `node:net`/`node:http` ignore an inherited fd (measured, study R-2026-12-18-03). Under another runtime (the old shim with a node
// runtime) the same interface is served by listen-node.ts, which cannot take an fd.

/** One accepted connection, as both listeners see it. `write` queues what the socket does not take at once. */
export interface Conn {
  readonly remoteAddress?: string;
  readonly remotePort?: number;
  readonly localPort?: number;
  write(data: string | Uint8Array): void;
  /** Sends what is queued, then closes. */
  end(): void;
  destroy(): void;
}

export interface ConnHandler {
  open?(conn: Conn): void;
  data(conn: Conn, chunk: Uint8Array): void;
  close?(conn: Conn): void;
}

export type ListenTarget = { unix: string; /** The umask the socket file is created under. */ umask: number } | { hostname: string; port: number } | { fd: number };

export interface Listener {
  /** Stops accepting; the open connections stay until they end or `stop`. */
  drain(): void;
  /** Stops accepting and closes the open connections. */
  stop(): void;
}

interface BunSocket {
  readonly remoteAddress: string;
  readonly remotePort?: number;
  readonly localPort?: number;
  write(data: Uint8Array): number;
  end(): void;
  terminate(): void;
}

interface BunListener {
  stop(closeActive?: boolean): void;
}

// `fd` is not in bun-types (Bun 1.4.4 accepts it on Bun.listen), so the options are typed here and the global is cast once.
interface BunListenOptions {
  unix?: string;
  hostname?: string;
  port?: number;
  fd?: number;
  socket: {
    open(socket: BunSocket): void;
    data(socket: BunSocket, data: Uint8Array): void;
    drain(socket: BunSocket): void;
    close(socket: BunSocket): void;
    error(socket: BunSocket): void;
  };
}

const bunRuntime = (): { listen(options: BunListenOptions): BunListener } | undefined => (globalThis as { Bun?: { listen(options: BunListenOptions): BunListener } }).Bun;

const encoder = new TextEncoder();

class BunConn implements Conn {
  private pending: Uint8Array | undefined;
  private closing = false;

  constructor(private readonly socket: BunSocket) {}

  get remoteAddress(): string {
    return this.socket.remoteAddress;
  }
  get remotePort(): number | undefined {
    return this.socket.remotePort;
  }
  get localPort(): number | undefined {
    return this.socket.localPort;
  }

  write(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    if (this.pending === undefined) return this.send(bytes);
    const joined = new Uint8Array(this.pending.length + bytes.length);
    joined.set(this.pending);
    joined.set(bytes, this.pending.length);
    this.pending = joined;
  }

  /** `drain`: the socket can take more. */
  flush(): void {
    if (this.pending !== undefined) this.send(this.pending);
  }

  private send(bytes: Uint8Array): void {
    const taken = Math.max(0, this.socket.write(bytes));
    this.pending = taken < bytes.length ? bytes.subarray(taken) : undefined;
    if (this.pending === undefined && this.closing) this.socket.end();
  }

  end(): void {
    this.closing = true;
    if (this.pending === undefined) this.socket.end();
  }

  destroy(): void {
    this.socket.terminate();
  }
}

/** Starts a listener. Rejects with the system error (`code` EADDRINUSE and others) when it cannot listen. */
export async function listen(target: ListenTarget, handler: ConnHandler): Promise<Listener> {
  const bun = bunRuntime();
  if (bun === undefined) return (await import("./listen-node.ts")).listenNode(target, handler);
  const conns = new WeakMap<BunSocket, BunConn>();
  const connOf = (socket: BunSocket): BunConn => {
    let conn = conns.get(socket);
    if (conn === undefined) conns.set(socket, (conn = new BunConn(socket)));
    return conn;
  };
  const socket: BunListenOptions["socket"] = {
    open: (s) => handler.open?.(connOf(s)),
    // The chunk may be reused by the runtime after this call; handlers copy what they keep.
    data: (s, chunk) => handler.data(connOf(s), chunk),
    drain: (s) => connOf(s).flush(),
    close: (s) => handler.close?.(connOf(s)),
    error: (s) => s.terminate(),
  };
  const previous = "unix" in target ? process.umask(target.umask) : undefined;
  try {
    const listener = bun.listen("unix" in target ? { unix: target.unix, socket } : "fd" in target ? { fd: target.fd, socket } : { hostname: target.hostname, port: target.port, socket });
    return { drain: () => listener.stop(false), stop: () => listener.stop(true) };
  } finally {
    if (previous !== undefined) process.umask(previous);
  }
}
