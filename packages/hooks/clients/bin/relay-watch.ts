// SessionStart check of the loopback relay (G13 review F1): a Claude `http` hook posts the relay key to 127.0.0.1:<port> and Claude Code
// does not authenticate the server, so at every Claude SessionStart this looks who listens there. Cheap case: one read of the TCP tables,
// started with the hook and awaited after it. Nothing is loaded for a client without `http` hooks.
import { EnvVar, withClientFile, type EnvSource } from "../../src/env.ts";
import { readTcpTables, portOwner } from "../agent/listener.ts";
import type { AgentSettings } from "../shim/agent-files.ts";

const RELAY_HTTP_ON = "1";
const PORT_MIN = 1024;
const PORT_MAX = 65_535;

/** The one-line notice when the port is not held by this user, else undefined. Never throws. */
export async function watchRelay(body: string, agent: AgentSettings, source: EnvSource = withClientFile()): Promise<string | undefined> {
  try {
    if (process.platform !== "linux" || source[EnvVar.RelayHttp] !== RELAY_HTTP_ON) return undefined;
    const raw = source[EnvVar.RelayPort] ?? "";
    const port = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
    if (port < PORT_MIN || port > PORT_MAX) return undefined;
    const tables = await readTcpTables(source as Record<string, string | undefined>);
    // No readable table (not Linux, no /proc): nothing can be said.
    if (tables.every((table) => table === "")) return undefined;
    const owner = portOwner(tables, port);
    if (owner === "self") return undefined;
    const { untrusted } = await import("./relay-untrusted.ts");
    return await untrusted(body, agent, port, owner === "other" ? "listener_other_uid" : "listener_missing", source);
  } catch {
    return undefined;
  }
}
