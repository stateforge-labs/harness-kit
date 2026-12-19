import { createHash, timingSafeEqual } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { Harness } from "../../src/core/event.ts";
import { EnvVar, testSeams, withClientFile, type EnvSource, type ShimEnv } from "../../src/env.ts";
import { fallbackAnswer, payloadIdentity, withSystemMessage } from "../shim/fallback.ts";
import { noLoginNotice } from "../shim/agent-constants.ts";
import { emitter } from "./emitter.ts";
import { claimHeaders, type HookRequest } from "./hook.ts";
import { peerIsSelf } from "./peer.ts";
import { configDir } from "./settings.ts";
import { HookReason, LOGIN_REASONS, RELAY, RelayState, STATUS_OK, type RelayStateName } from "./relay-constants.ts";

export interface RelayConfig {
  /** Undefined: the relay is not configured. */
  port: number | undefined;
  keyFile: string;
  peerCheck: boolean;
}

export interface RelayStatus {
  state: RelayStateName;
  port?: number;
}

export interface RelayDeps {
  forward(request: HookRequest): Promise<Record<string, unknown>>;
  /** True the first time for this harness and session. */
  noticeOnce(harness: string, session: string | undefined): boolean;
  fail: Pick<ShimEnv, "failClosed" | "denyReason">;
}

export interface Relay {
  status: RelayStatus;
  close(): Promise<void>;
}

/** `HOOK_RELAY_PORT` (1024-65535) from the environment or `client.env`; the key file is `<config>/harness-hooks/relay.key` (a test seam may name another). */
export function relayConfig(source: EnvSource = withClientFile()): RelayConfig {
  const raw = source[EnvVar.RelayPort] ?? "";
  const port = /^\d{1,5}$/.test(raw) && Number(raw) >= RELAY.PortMin && Number(raw) <= RELAY.PortMax ? Number(raw) : undefined;
  const seams = testSeams(source);
  return {
    port,
    keyFile: (seams && source[EnvVar.RelayKeyFile]) || join(configDir(source), RELAY.KeyFileName),
    peerCheck: !(seams && source[EnvVar.RelayPeerCheck] === RELAY.PeerCheckOff),
  };
}

/** The key when the file is a regular file of this user with no group or other access and holds 64 hex chars; else undefined. */
export async function readRelayKey(file: string): Promise<string | undefined> {
  try {
    const st = await lstat(file);
    const uid = process.getuid?.();
    if (!st.isFile() || (uid !== undefined && st.uid !== uid) || (st.mode & RELAY.UnsafeModeBits) !== 0) return undefined;
    const text = await readFile(file, "utf8");
    return RELAY.KeyPattern.test(text) ? text.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The state the configuration alone gives (before any listen). */
export async function configuredState(config: RelayConfig): Promise<RelayStatus & { key?: string }> {
  if (config.port === undefined) return { state: RelayState.NotConfigured };
  const key = await readRelayKey(config.keyFile);
  return key === undefined ? { state: RelayState.KeyUnsafe, port: config.port } : { state: RelayState.Listening, port: config.port, key };
}

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

function refuse(res: ServerResponse, code: number): void {
  res.writeHead(code, { "content-length": "0", connection: "close" });
  res.end();
}

function json(res: ServerResponse, body: string): void {
  res.writeHead(STATUS_OK, { "content-type": RELAY.JsonType, "content-length": Buffer.byteLength(body) });
  res.end(body);
}

const isJsonObject = (text: string): boolean => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
};

/** The body of the request, or undefined when it is over the limit. */
async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const part = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += part.length;
    if (size > RELAY.BodyLimitBytes) return undefined;
    chunks.push(part);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Starts the loopback listener when the key and the port allow it. Never throws. */
export async function startRelay(config: RelayConfig, deps: RelayDeps): Promise<Relay> {
  const configured = await configuredState(config);
  const { key, ...status } = configured;
  const none: Relay = { status, close: async () => undefined };
  if (key === undefined || config.port === undefined) return none;
  const port = config.port;
  const keyDigest = digest(key);
  const host = `${RELAY.Host}:${port}`;

  const answerFailure = (harness: string, body: string, reason: unknown, definitive: unknown): string => {
    const out = fallbackAnswer(harness, body, deps.fail);
    if (harness !== Harness.Claude || typeof reason !== "string" || !LOGIN_REASONS.has(reason)) return out;
    const { session } = payloadIdentity(body);
    return deps.noticeOnce(harness, session) ? withSystemMessage(out, noLoginNotice({ reason, definitive: definitive === true })) : out;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== RELAY.Method) return refuse(res, 405);
    const match = RELAY.PathPattern.exec(req.url ?? "");
    if (match === null) return refuse(res, 404);
    const sent = req.headers[RELAY.KeyHeader];
    const keyOk = typeof sent === "string" && timingSafeEqual(digest(sent), keyDigest);
    if (!keyOk || req.headers.host !== host || req.headers.origin !== undefined) return refuse(res, 403);
    const harness = match[1]!;
    const body = await readBody(req);
    if (body === undefined) {
      refuse(res, 413);
      req.destroy();
      return;
    }
    const answer: Record<string, unknown> = await deps.forward({ harness, body, headers: claimHeaders(req.headers) }).catch(() => ({ ok: false, reason: HookReason.Unreachable }));
    if (answer.ok === true && answer.status === STATUS_OK && typeof answer.body === "string" && isJsonObject(answer.body.trim())) return json(res, answer.body.trim());
    json(res, answerFailure(harness, body, answer.reason, answer.definitive));
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => (res.headersSent ? res.end() : json(res, fallbackAnswer("", "", undefined))));
  });
  server.requestTimeout = RELAY.RequestTimeoutMs;
  emitter(server).on("connection", (socket: Socket) => {
    if (config.peerCheck && process.platform === "linux" && !peerIsSelf(socket)) socket.destroy();
  });

  const result = await new Promise<RelayStateName>((resolve) => {
    emitter(server).once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRINUSE" ? RelayState.PortInUse : RelayState.Failed));
    server.listen(port, RELAY.Host, () => resolve(RelayState.Listening));
  });
  if (result !== RelayState.Listening) return { status: { state: result, port }, close: async () => undefined };
  emitter(server).on("error", () => undefined);
  return {
    status: { state: RelayState.Listening, port },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
