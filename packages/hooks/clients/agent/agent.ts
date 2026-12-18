import { emitter } from "./emitter.ts";
import { chmod, lstat, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { accessClaims } from "./jwt.ts";
import { discover, nowSeconds, refresh, tokenSetFrom, OidcError, type Discovery, type TokenSet } from "./oidc.ts";
import { prepareSocketDir, socketPath } from "./paths.ts";
import type { AuthSettings } from "./settings.ts";
import type { TokenStore } from "./store.ts";

/** The access token is renewed when it has less than this many seconds left. */
export const REFRESH_MARGIN_S = 120;
/** A token this close to its end is no longer handed out. */
const USABLE_MARGIN_S = 5;
const RETRY_AFTER_FAILURE_MS = 5000;
const RELOAD_INTERVAL_MS = 2000;
const REQUEST_LIMIT_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 5000;
const SOCKET_MODE = 0o600;
const PROBE_TIMEOUT_MS = 1000;

export type Reason = "not_logged_in" | "refresh_failed" | "bad_request";

interface Access {
  jwt: string;
  exp: number;
  user?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Asks the socket whether a live agent answers (any answer counts). */
export function probe(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    const done = (alive: boolean): void => {
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
    socket.on("error", () => done(false));
    socket.on("connect", () => done(true));
  });
}

class Agent {
  private settings: AuthSettings;
  private refreshToken: string | undefined;
  private access: Access | undefined;
  private discovery: Discovery | undefined;
  private inflight: Promise<void> | undefined;
  private dead = false;
  /** Bumped by `set`: a refresh that started before it is dropped, because it belongs to the login that was replaced. */
  private generation = 0;
  private failedAt = 0;
  private reloadedAt = 0;
  private idle: ReturnType<typeof setTimeout> | undefined;

  constructor(
    settings: AuthSettings,
    private readonly store: TokenStore,
    private readonly idleMs: number,
    private readonly stop: () => void,
  ) {
    this.settings = settings;
  }

  async loadStored(): Promise<void> {
    this.reloadedAt = Date.now();
    try {
      const stored = await this.store.load(this.settings.issuer);
      if (stored !== undefined) {
        this.refreshToken = stored.refresh_token;
        this.settings = { ...this.settings, clientId: stored.client_id };
        this.dead = false;
      }
    } catch {
      // An unsafe or unreadable store counts as no login; `harness-hooks status` names the file.
    }
  }

  armIdle(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(this.stop, this.idleMs);
  }

  disarmIdle(): void {
    clearTimeout(this.idle);
  }

  private usable(): Access | undefined {
    return this.access !== undefined && this.access.exp - nowSeconds() > USABLE_MARGIN_S ? this.access : undefined;
  }

  private async renew(): Promise<void> {
    const old = this.refreshToken;
    if (old === undefined) return;
    const generation = this.generation;
    try {
      this.discovery ??= await discover(this.settings.issuer);
      const next: TokenSet = await refresh(this.discovery, this.settings.clientId, old);
      if (generation !== this.generation) return;
      // Persist the rotated refresh token before anything else: the old one may already be dead.
      if (next.refreshToken !== undefined && next.refreshToken !== old) {
        this.refreshToken = next.refreshToken;
        await this.store.save({ issuer: this.settings.issuer, client_id: this.settings.clientId, refresh_token: next.refreshToken }).catch(() => undefined);
      }
      this.access = { jwt: next.accessToken, exp: next.exp, user: next.user };
      this.failedAt = 0;
    } catch (error) {
      if (generation !== this.generation) return;
      this.failedAt = Date.now();
      if (error instanceof OidcError && error.definitive) this.dead = true;
    }
  }

  /** Makes the access token fresh when it has under 120 s left. Several callers share one refresh. */
  async ensure(): Promise<Access | Reason> {
    if (this.refreshToken === undefined && this.access === undefined && Date.now() - this.reloadedAt > RELOAD_INTERVAL_MS) await this.loadStored();
    const fresh = (): boolean => this.access !== undefined && this.access.exp - nowSeconds() > REFRESH_MARGIN_S;
    if (!fresh() && this.refreshToken !== undefined && !this.dead && Date.now() - this.failedAt > RETRY_AFTER_FAILURE_MS) {
      this.inflight ??= this.renew().finally(() => (this.inflight = undefined));
      await this.inflight;
    } else if (this.inflight !== undefined) {
      await this.inflight;
    }
    const usable = this.usable();
    if (usable !== undefined) return usable;
    return this.refreshToken === undefined ? "not_logged_in" : "refresh_failed";
  }

  async handle(request: unknown): Promise<Record<string, unknown>> {
    if (!isObject(request)) return { ok: false, reason: "bad_request" satisfies Reason };
    switch (request.op) {
      case "token":
      case "status": {
        const got = await this.ensure();
        if (typeof got === "string") return { ok: false, reason: got };
        return request.op === "token" ? { ok: true, authorization: `Bearer ${got.jwt}`, exp: got.exp } : { ok: true, user: got.user ?? "", exp: got.exp };
      }
      case "set":
        return this.set(request);
      case "forget":
        this.access = undefined;
        return { ok: true };
      case "stop":
        setImmediate(this.stop);
        return { ok: true };
      default:
        return { ok: false, reason: "bad_request" satisfies Reason };
    }
  }

  private set(request: Record<string, unknown>): Record<string, unknown> {
    const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn } = request;
    if (typeof accessToken !== "string" || accessToken === "") return { ok: false, reason: "bad_request" satisfies Reason };
    let tokens: TokenSet;
    try {
      tokens = tokenSetFrom({ access_token: accessToken, expires_in: expiresIn, refresh_token: refreshToken });
    } catch {
      return { ok: false, reason: "bad_request" satisfies Reason };
    }
    const claims = accessClaims(accessToken);
    if (typeof request.issuer === "string" && request.issuer !== this.settings.issuer) {
      this.settings = { ...this.settings, issuer: request.issuer };
      this.discovery = undefined;
    }
    if (typeof request.client_id === "string" && request.client_id !== "") this.settings = { ...this.settings, clientId: request.client_id };
    this.generation += 1;
    this.refreshToken = tokens.refreshToken;
    this.access = { jwt: tokens.accessToken, exp: tokens.exp, user: claims.user };
    this.dead = false;
    this.failedAt = 0;
    return { ok: true };
  }
}

function serve(server: Server, agent: Agent): void {
  emitter(server).on("connection", (socket: Socket) => {
    agent.armIdle();
    let buffer = "";
    let handled = false;
    socket.setEncoding("utf8");
    socket.setTimeout(REQUEST_TIMEOUT_MS, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: string) => {
      if (handled) return;
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) {
        if (buffer.length > REQUEST_LIMIT_BYTES) socket.destroy();
        return;
      }
      handled = true;
      let request: unknown;
      try {
        request = JSON.parse(buffer.slice(0, end));
      } catch {
        request = undefined;
      }
      void agent
        .handle(request)
        .catch(() => ({ ok: false, reason: "bad_request" }))
        .then((answer) => {
          agent.armIdle();
          socket.end(`${JSON.stringify(answer)}\n`);
        });
    });
  });
}

export interface AgentOptions {
  settings: AuthSettings;
  store: TokenStore;
  dir: string;
  idleS: number;
  /** Renew from the stored refresh token at start (default true). Login starts the agent without it, because it hands over its own tokens next. */
  refreshAtStart?: boolean;
}

/** Runs the agent in the foreground until it is stopped or idle. Resolves with the exit code. Throws `SocketDirError` for an unsafe directory. */
export async function runAgent(options: AgentOptions): Promise<number> {
  await prepareSocketDir(options.dir);
  const path = socketPath(options.dir);
  const existing = await lstat(path).catch(() => undefined);
  if (existing !== undefined) {
    if (!existing.isSocket()) throw new Error(`${path} exists and is not a socket`);
    if (await probe(path)) return 0;
    await unlink(path).catch(() => undefined);
  }

  const server = createServer();
  let exitCode: (code: number) => void = () => undefined;
  const finished = new Promise<number>((resolve) => (exitCode = resolve));
  let shuttingDown = false;
  let inode = 0;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    agent.disarmIdle();
    server.close();
    void (async () => {
      const st = await lstat(path).catch(() => undefined);
      if (st !== undefined && st.ino === inode) await unlink(path).catch(() => undefined);
      exitCode(0);
    })();
  };
  const agent = new Agent(options.settings, options.store, options.idleS * 1000, shutdown);
  serve(server, agent);

  const listening = await new Promise<"up" | "taken">((resolve, reject) => {
    emitter(server).once("error", (error: NodeJS.ErrnoException) => (error.code === "EADDRINUSE" ? resolve("taken") : reject(error)));
    const umask = process.umask(0o177);
    server.listen(path, () => resolve("up"));
    process.umask(umask);
  });
  if (listening === "taken") return 0;
  await chmod(path, SOCKET_MODE);
  inode = (await lstat(path)).ino;
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, shutdown);
  agent.armIdle();
  await agent.loadStored();
  // Refresh from the stored token at start; a request that arrives meanwhile shares this refresh.
  if (options.refreshAtStart !== false) void agent.ensure();
  return finished;
}
