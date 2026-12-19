import { createHash, timingSafeEqual } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Harness } from "../../src/core/event.ts";
import { EnvVar, testSeams, withClientFile, type EnvSource, type ShimEnv } from "../../src/env.ts";
import { fallbackAnswer, payloadIdentity, withSystemMessage } from "../shim/fallback.ts";
import { noLoginNotice } from "../shim/agent-constants.ts";
import { claimHeaders, type HookRequest } from "./hook.ts";
import { checkRelayFd } from "./inherited.ts";
import { HEAD_END, HttpStatus, parseHead, response } from "./http.ts";
import { listen, type Conn, type Listener } from "./listen.ts";
import { peerIsSelf } from "./peer.ts";
import { configDir } from "./settings.ts";
import { HookReason, LOGIN_REASONS, RELAY, RelayState, STATUS_OK, type RelayStateName } from "./relay-constants.ts";

export interface RelayConfig {
  /** Undefined: the relay is not configured. */
  port: number | undefined;
  keyFile: string;
  peerCheck: boolean;
  headDeadlineMs: number;
  bodyDeadlineMs: number;
}

export interface RelayStatus {
  state: RelayStateName;
  port?: number;
  /** Listening on a socket the service manager opened. */
  inherited?: boolean;
  /** Why an inherited socket is not served. */
  reason?: string;
}

export interface RelayDeps {
  forward(request: HookRequest): Promise<Record<string, unknown>>;
  /** True the first time for this harness and session. */
  noticeOnce(harness: string, session: string | undefined): boolean;
  fail: Pick<ShimEnv, "failClosed" | "denyReason">;
}

export interface Relay {
  status: RelayStatus;
  /** Stops accepting; the connections that exist stay. */
  drain(): void;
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
    // A test seam shortens the header deadline (only with HOOK_TEST_SEAMS=1).
    headDeadlineMs: seams && Number(source[EnvVar.RelayHeadDeadlineMs]) > 0 ? Number(source[EnvVar.RelayHeadDeadlineMs]) : RELAY.HeadDeadlineMs,
    bodyDeadlineMs: seams && Number(source[EnvVar.RelayBodyDeadlineMs]) > 0 ? Number(source[EnvVar.RelayBodyDeadlineMs]) : RELAY.BodyDeadlineMs,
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

const isJsonObject = (text: string): boolean => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
};

/** What one connection has received and what it is doing. One request at a time: bytes that arrive meanwhile wait in `buffer`. */
interface ConnState {
  buffer: Buffer;
  /** The head of the request whose body is still arriving. */
  head?: { harness: string; headers: Readonly<Record<string, string>>; length: number; close: boolean };
  busy: boolean;
  closed: boolean;
  /** Chunks that arrived and are not yet joined into `buffer` (joined once per request, not per chunk). */
  parts: Buffer[];
  /** Bytes in `buffer` and `parts`. */
  total: number;
  /** The peer-uid check has passed (or is off); nothing is read before that. */
  peerOk: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** Runs from the first byte of a head until it is complete. */
  headTimer?: ReturnType<typeof setTimeout>;
  /** Runs from the end of a head until its body is complete. */
  bodyTimer?: ReturnType<typeof setTimeout>;
}

/** Starts the loopback listener when the key and the port allow it (on `inheritedFd` when the service manager passed one). Never throws. */
export async function startRelay(config: RelayConfig, deps: RelayDeps, inheritedFd?: number): Promise<Relay> {
  const configured = await configuredState(config);
  const { key, ...status } = configured;
  const none: Relay = { status, drain: () => undefined, close: async () => undefined };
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

  const states = new Map<Conn, ConnState>();

  const refuse = (conn: Conn, state: ConnState, status: number): void => {
    clearTimeout(state.timer);
    clearTimeout(state.headTimer);
    clearTimeout(state.bodyTimer);
    state.closed = true;
    conn.write(response(status));
    conn.end();
  };

  /** The 60 s idle timeout restarts at every chunk and while the connection waits for the next request; it is off while a request is answered. */
  const arm = (conn: Conn, state: ConnState): void => {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => conn.destroy(), RELAY.IdleTimeoutMs);
  };

  const answer = async (harness: string, headers: Readonly<Record<string, string>>, body: string): Promise<string> => {
    const reply: Record<string, unknown> = await deps.forward({ harness, body, headers: claimHeaders(headers), ...(deps.fail.failClosed ? { failClosed: true } : {}) }).catch(() => ({ ok: false, reason: HookReason.Unreachable }));
    if (reply.ok === true && reply.status === STATUS_OK && typeof reply.body === "string" && isJsonObject(reply.body.trim())) return reply.body.trim();
    return answerFailure(harness, body, reply.reason, reply.definitive);
  };

  /** Checks the head of the request at the start of `state.buffer`; false when more bytes are needed or the connection was refused. */
  const readHead = (conn: Conn, state: ConnState): boolean => {
    const end = state.buffer.indexOf(HEAD_END);
    if (end < 0 || end > RELAY.HeadLimitBytes) {
      if (end > RELAY.HeadLimitBytes || state.buffer.length > RELAY.HeadLimitBytes) refuse(conn, state, HttpStatus.HeadTooLarge);
      return false;
    }
    const parsed = parseHead(state.buffer.toString("latin1", 0, end));
    if ("status" in parsed) return refuse(conn, state, parsed.status), false;
    // Method and path before the guards, as the C2 tests expect: a stranger probing gets 405/404 without a key.
    if (parsed.method !== RELAY.Method) return refuse(conn, state, HttpStatus.MethodNotAllowed), false;
    const match = RELAY.PathPattern.exec(parsed.target);
    if (match === null) return refuse(conn, state, HttpStatus.NotFound), false;
    const sent = parsed.headers[RELAY.KeyHeader];
    const keyOk = sent !== undefined && timingSafeEqual(digest(sent), keyDigest);
    if (!keyOk || parsed.headers.host !== host || parsed.headers.origin !== undefined) return refuse(conn, state, HttpStatus.Forbidden), false;
    if (parsed.headers["transfer-encoding"] !== undefined) return refuse(conn, state, HttpStatus.NotImplemented), false;
    const rawLength = parsed.headers["content-length"];
    if (rawLength === undefined) return refuse(conn, state, HttpStatus.LengthRequired), false;
    if (!/^\d{1,12}$/.test(rawLength)) return refuse(conn, state, HttpStatus.BadRequest), false;
    const length = Number(rawLength);
    if (length > RELAY.BodyLimitBytes) return refuse(conn, state, HttpStatus.TooLarge), false;
    clearTimeout(state.headTimer);
    state.headTimer = undefined;
    state.head = { harness: match[1]!, headers: parsed.headers, length, close: parsed.close };
    state.buffer = state.buffer.subarray(end + HEAD_END.length);
    state.total = state.buffer.length;
    return true;
  };

  /** Joins the chunks that arrived since the last call. Done once per head and once per body, never per chunk of a body. */
  const flatten = (state: ConnState): void => {
    if (state.parts.length === 0) return;
    state.buffer = Buffer.concat([state.buffer, ...state.parts]);
    state.parts = [];
  };

  const advance = (conn: Conn, state: ConnState): void => {
    while (state.peerOk && !state.busy && !state.closed && state.total > 0) {
      if (state.head === undefined) {
        flatten(state);
        if (!readHead(conn, state)) {
          if (!state.closed) state.headTimer ??= setTimeout(() => conn.destroy(), config.headDeadlineMs);
          return;
        }
        // The body has its own deadline from the end of the head: a client that drips it does not hold the connection.
        state.bodyTimer ??= setTimeout(() => conn.destroy(), config.bodyDeadlineMs);
      }
      const { head } = state;
      if (head === undefined || state.total < head.length) return;
      flatten(state);
      clearTimeout(state.bodyTimer);
      state.bodyTimer = undefined;
      const body = state.buffer.toString("utf8", 0, head.length);
      state.buffer = state.buffer.subarray(head.length);
      state.total = state.buffer.length;
      state.head = undefined;
      state.busy = true;
      clearTimeout(state.timer);
      void answer(head.harness, head.headers, body)
        .catch(() => fallbackAnswer("", "", undefined))
        .then((text) => {
          state.busy = false;
          if (state.closed) return;
          conn.write(response(HttpStatus.Ok, text, RELAY.JsonType));
          if (head.close) {
            state.closed = true;
            conn.end();
          } else {
            arm(conn, state);
            advance(conn, state);
          }
        });
    }
  };

  if (inheritedFd !== undefined) {
    const why = checkRelayFd(inheritedFd, port);
    if (why !== undefined) return { status: { state: RelayState.InheritedInvalid, port, reason: why }, drain: () => undefined, close: async () => undefined };
  }
  let listener: Listener;
  try {
    listener = await listen(inheritedFd === undefined ? { hostname: RELAY.Host, port } : { fd: inheritedFd }, {
      open(conn) {
        if (states.size >= RELAY.MaxConnections) return conn.destroy();
        const state: ConnState = { buffer: Buffer.alloc(0), parts: [], total: 0, busy: false, closed: false, peerOk: false };
        states.set(conn, state);
        arm(conn, state);
        // Once per connection (C2). What the client sends meanwhile waits in the buffer.
        const checked = config.peerCheck && process.platform === "linux" ? peerIsSelf(conn) : Promise.resolve(true);
        void checked.then((ok) => {
          if (!ok) return conn.destroy();
          state.peerOk = true;
          advance(conn, state);
        });
      },
      data(conn, chunk) {
        const state = states.get(conn);
        if (state === undefined || state.closed) return;
        state.parts.push(Buffer.from(chunk));
        state.total += chunk.length;
        // A request that is being answered keeps the next one waiting here; the buffer never grows past one head and one body.
        if (state.total > RELAY.HeadLimitBytes + RELAY.BodyLimitBytes) return conn.destroy();
        if (!state.busy) arm(conn, state);
        advance(conn, state);
      },
      close(conn) {
        const state = states.get(conn);
        if (state !== undefined) {
          clearTimeout(state.timer);
          clearTimeout(state.headTimer);
          clearTimeout(state.bodyTimer);
          state.closed = true;
        }
        states.delete(conn);
      },
    });
  } catch (error) {
    return { status: { state: (error as NodeJS.ErrnoException).code === "EADDRINUSE" ? RelayState.PortInUse : RelayState.Failed, port }, drain: () => undefined, close: async () => undefined };
  }
  return {
    status: { state: RelayState.Listening, port, ...(inheritedFd === undefined ? {} : { inherited: true }) },
    drain: () => listener.drain(),
    close: async () => listener.stop(),
  };
}
