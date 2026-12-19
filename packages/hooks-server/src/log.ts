import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { packageVersion, type Handled } from "@stateforge-labs/harness-hooks";
import type { InstallServed } from "@stateforge-labs/harness-hooks/endpoint";
import { STDOUT_LOG } from "./constants.ts";

let queue: Promise<void> = Promise.resolve();

export function flushLog(): Promise<void> {
  return queue;
}

const MAX_FIELD_CHARS = 256;
const MAX_KEYS = 100;

const CLIENT_PATTERN = /^harness-hooks\/(\d{1,4})\.(\d{1,4})\.\d{1,4}(?:\+[A-Za-z0-9.]{1,32})?$/;

/** The two labels for the `x-hook-client` header: its version and whether major or minor differs from this server's. Nothing else of the header is logged. */
function clientLabels(client: string | undefined): Record<string, unknown> {
  const m = client === undefined ? null : CLIENT_PATTERN.exec(client);
  if (!client || !m) return {};
  const [major, minor] = packageVersion().split(".");
  return { client_version: client.slice(client.indexOf("/") + 1), client_skew: m[1] !== major || m[2] !== minor };
}

const label = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function clip(v: unknown): unknown {
  if (typeof v === "string") return v.length > MAX_FIELD_CHARS ? `${v.slice(0, MAX_FIELD_CHARS)}...[${v.length} chars]` : v;
  if (Array.isArray(v)) return v.slice(0, MAX_KEYS).map(clip);
  return v;
}

export function logEvent(
  file: string,
  payload: Record<string, unknown>,
  handled: Handled,
  full: boolean,
  ts: string,
  maxBytes: number,
  client?: string,
): Promise<void> {
  let text: string;
  try {
    text = JSON.stringify(lineFor(payload, handled, full, ts, client)) + "\n";
  } catch (err) {
    console.error("log line failed:", err);
    return queue;
  }
  const next = queue.then(() => write(file, text, maxBytes)).catch((err) => console.error("log write failed:", err));
  queue = next;
  return next;
}

/** One line for an `/install` request: method, the manifest path or null, the status and the bundle version; for a negotiated manifest also the platform, the reported harness versions and the transports chosen. No header is ever read. */
export function logInstall(file: string, served: InstallServed, ts: string, maxBytes: number): Promise<void> {
  const { negotiation } = served;
  const line = { ts, route: "install", method: served.method, file: served.file, status: served.status, version: served.version };
  const text = JSON.stringify(negotiation === undefined ? line : { ...line, platform: negotiation.platform, harness_versions: negotiation.versions, transports: negotiation.transports }) + "\n";
  const next = queue.then(() => write(file, text, maxBytes)).catch((err) => console.error("log write failed:", err));
  queue = next;
  return next;
}

function lineFor(payload: Record<string, unknown>, handled: Handled, full: boolean, ts: string, client?: string): Record<string, unknown> {
  const { decoded, common } = handled;
  if (full) return { ts, harness: handled.harness, payload, known: decoded.known, missing: decoded.missing, wrong_type: decoded.wrong_type };
  const line: Record<string, unknown> = {
    ts,
    harness: handled.harness,
    event: label(common.event),
    session_id: label(common.session_id),
    agent_id: label(common.agent_id),
    agent_type: label(common.agent_type),
    tool_name: label(common.tool_name),
    keys: Object.keys(payload).sort(),
    known: decoded.known,
    missing: decoded.missing,
    wrong_type: decoded.wrong_type,
    ...decoded.meta,
    ...clientLabels(client),
  };
  return Object.fromEntries(Object.entries(line).map(([k, v]) => [k, clip(v)]));
}

async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
}

async function write(file: string, text: string, maxBytes: number): Promise<void> {
  if (file === STDOUT_LOG) {
    await new Promise<void>((done) => process.stdout.write(text, () => done()));
    return;
  }
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const size = await sizeOf(file);
    if (size > 0 && size + Buffer.byteLength(text) > maxBytes) {
      try {
        await rename(file, `${file}.1`);
      } catch (err) {
        console.error("log rotation failed, appending past the cap:", err);
      }
    }
    await appendFile(file, text, { mode: 0o600 });
  } catch (err) {
    console.error("log write failed:", err);
  }
}
