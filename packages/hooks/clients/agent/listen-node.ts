// The listener for a runtime without Bun.listen (an agent started by the old shim under node). It cannot take an inherited fd.
import { createServer, type Socket } from "node:net";
import { emitter } from "./emitter.ts";
import type { Conn, ConnHandler, Listener, ListenTarget } from "./listen.ts";

class NodeConn implements Conn {
  constructor(private readonly socket: Socket) {}
  get remoteAddress(): string | undefined {
    return this.socket.remoteAddress;
  }
  get remotePort(): number | undefined {
    return this.socket.remotePort;
  }
  get localPort(): number | undefined {
    return this.socket.localPort;
  }
  write(data: string | Uint8Array): void {
    this.socket.write(data);
  }
  end(): void {
    this.socket.end();
  }
  destroy(): void {
    this.socket.destroy();
  }
}

export function listenNode(target: ListenTarget, handler: ConnHandler): Promise<Listener> {
  if ("fd" in target) return Promise.reject(new Error("an inherited socket needs the Bun runtime"));
  const server = createServer();
  const open = new Set<Socket>();
  emitter(server).on("connection", (socket: Socket) => {
    const conn = new NodeConn(socket);
    open.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => handler.data(conn, chunk));
    socket.on("close", () => {
      open.delete(socket);
      handler.close?.(conn);
    });
    handler.open?.(conn);
  });
  return new Promise((resolve, reject) => {
    emitter(server).once("error", reject);
    const previous = "unix" in target ? process.umask(target.umask) : undefined;
    const done = (): void => resolve({ drain: () => void server.close(), stop: () => (server.close(), open.forEach((s) => s.destroy())) });
    if ("unix" in target) server.listen(target.unix, done);
    else reject(new Error("an inherited fd needs the Bun runtime"));
    if (previous !== undefined) process.umask(previous);
  });
}
