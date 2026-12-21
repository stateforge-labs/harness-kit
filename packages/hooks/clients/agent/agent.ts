import { randomBytes } from "node:crypto";
import { chmod, link, lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createConnection } from "node:net";
import { parseHookRequest, postHook, type HookConfig, type HookRequest } from "./hook.ts";
import { HOOK_LINE_LIMIT_BYTES, HOOK_OP, HOOK_OP_PREFIX_PATTERN, HookReason, LATER_HOOK_BUDGET_MS, LoginNeeded, START_WINDOW_MS } from "./hook-constants.ts";
import { inheritedFds, checkUnixFd } from "./inherited.ts";
import { listen, type Conn, type ConnHandler, type Listener } from "./listen.ts";
import { clearLoginNeeded, loginNeededFile, recordLoginNeeded } from "./login-needed.ts";
import { accessClaims } from "./jwt.ts";
import { discover, nowSeconds, refresh, tokenSetFrom, OidcError, type Discovery, type TokenSet } from "./oidc.ts";
import { releaseLock, takeLock } from "./lock.ts";
import { LISTEN_LOCK_NAME, OWNER_NAME, prepareSocketDir, socketPath } from "./paths.ts";
import { touchLastHook } from "./last-hook.ts";
import { isSecureUrl, type AuthSettings } from "./settings.ts";
import type { TokenStore } from "./store.ts";

/** The access token is renewed when it has less than this many seconds left. */
export const REFRESH_MARGIN_S = 120;
/** A token this close to its end is no longer handed out. */
const USABLE_MARGIN_S = 5;
const RETRY_AFTER_FAILURE_MS = 5000;
/**
 * Refresh ahead: while the agent runs, the access token is renewed in the background this long before it ends (minus up to AHEAD_JITTER_S),
 * so a hook never waits on the token endpoint (about 340 ms p50, 570 ms p95) while the old token is valid. A failed try is repeated after
 * AHEAD_BACKOFF_MS, doubling up to AHEAD_BACKOFF_MAX_MS, until the token ends; then the on-demand path of `ensure` applies.
 */
const AHEAD_MARGIN_S = 300;
const AHEAD_JITTER_S = 30;
const AHEAD_FLOOR_S = 5;
const AHEAD_BACKOFF_MS = 5000;
const AHEAD_BACKOFF_MAX_MS = 60_000;
const MS_PER_S = 1000;
/** A test pauses the start-up (only with HOOK_TEST_SEAMS=1): `HOOK_AGENT_PRE_LISTEN_DELAY_MS` before the listeners. */
const testDelay = (name: string): Promise<void> => {
  const ms = process.env.HOOK_TEST_SEAMS === "1" ? Number(process.env[name]) : 0;
  return Number.isFinite(ms) && ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
};

/** The ahead timings can be shortened by a test (HOOK_TEST_SEAMS=1): margin and jitter in seconds, first backoff in ms. */
function aheadTimings(): { marginS: number; jitterS: number; backoffMs: number } {
  const env = process.env;
  if (env.HOOK_TEST_SEAMS !== "1") return { marginS: AHEAD_MARGIN_S, jitterS: AHEAD_JITTER_S, backoffMs: AHEAD_BACKOFF_MS };
  const num = (name: string, fallback: number): number => (/^\d{1,6}$/.test(env[name] ?? "") ? Number(env[name]) : fallback);
  return { marginS: num("HOOK_AGENT_AHEAD_MARGIN_S", AHEAD_MARGIN_S), jitterS: num("HOOK_AGENT_AHEAD_JITTER_S", AHEAD_JITTER_S), backoffMs: num("HOOK_AGENT_AHEAD_BACKOFF_MS", AHEAD_BACKOFF_MS) };
}
const RELOAD_INTERVAL_MS = 2000;
const REQUEST_LIMIT_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 5000;
const OP_PREFIX_BYTES = 256;
/** Shutdown waits this long for requests in flight, then this long for their answers to leave the socket. */
const DRAIN_MS = 2000;
const DRAIN_FLUSH_MS = 20;
const SOCKET_MODE = 0o600;
/** The socket file is created with no group or other access (0o600 once the process umask is added). */
const SOCKET_UMASK = 0o177;
const PROBE_TIMEOUT_MS = 1000;
/** A shutdown waits this long for a refresh that is in flight, so its rotated refresh token is stored first. */
const SETTLE_MS = 20_000;
const LISTEN_LOCK_WAIT_MS = 5000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
  /** The load of the stored refresh token at start. Requests wait for it, so a stored login is never reported as "not logged in". */
  private loading: Promise<void> | undefined;
  /** The refresh token the store holds as far as this agent knows (what it loaded or saved last). */
  private storedToken: string | undefined;
  private saveFailureReported = false;
  private idle: ReturnType<typeof setTimeout> | undefined;
  /** The refresh-ahead timer (unref'd: it never keeps the process alive) and how many tries in a row failed. */
  private ahead: ReturnType<typeof setTimeout> | undefined;
  private aheadFailures = 0;
  /** Lifetime in seconds of the access token last received (its `exp` minus the time it arrived): the margin and the delay follow it. */
  private accessLifeS = 0;
  private aheadClosed = false;
  private readonly aheadTiming = aheadTimings();
  /** The start-up refresh while it runs (C9): every hook that arrives meanwhile waits for it, within its own budget. */
  private warming: Promise<void> | undefined;
  /** Write the login-needed state when no login is stored (only an agent that was started to serve hooks; the login command's agent gets its tokens next). */
  private recordMissing = false;
  /** Why a login is needed, once the agent knows. */
  private neededReason: string | undefined;
  private readonly neededFile = loginNeededFile();

  constructor(
    settings: AuthSettings,
    private readonly store: TokenStore,
    private readonly idleMs: number,
    private readonly stop: () => void,
    private readonly hookConfig: HookConfig,
  ) {
    this.settings = settings;
  }

  /** Starts loading the stored refresh token (once) and, when `refresh`, renewing from it at once. Every request waits for the load. */
  start(refresh: boolean): void {
    this.recordMissing = refresh;
    this.loading ??= this.loadStored();
    if (refresh) this.warming = this.ensure(false).then(() => undefined, () => undefined).finally(() => (this.warming = undefined));
  }

  private needLogin(reason: string): void {
    if (this.neededReason === reason) return;
    this.neededReason = reason;
    void recordLoginNeeded(this.neededFile, reason);
  }

  private loginFound(): void {
    if (this.neededReason === undefined) return;
    this.neededReason = undefined;
    void clearLoginNeeded(this.neededFile);
  }

  /**
   * The fail-open wait of a hook that arrives at `arrived` while the start-up refresh runs, in ms from now (never negative, ADR 0008).
   * In the start window (START_WINDOW_MS from the process start) a hook waits until the window ends, but at least LATER_HOOK_BUDGET_MS, so a hook
   * that arrives just before the end is no worse off than one that arrives just after; a hook that arrives later keeps LATER_HOOK_BUDGET_MS.
   * Never more than half of the hook timeout (min(window end, timeout / 2)), so the post and the answer still fit.
   * The clock is the monotonic `performance.now()` (ms since this process started), so a step of the wall clock cannot move the window.
   */
  private warmBudget(): number {
    const sinceStart = performance.now();
    const budget = sinceStart < START_WINDOW_MS ? Math.max(START_WINDOW_MS - sinceStart, LATER_HOOK_BUDGET_MS) : LATER_HOOK_BUDGET_MS;
    return Math.max(0, Math.min(budget, Math.floor(this.hookConfig.timeoutMs / 2)));
  }

  /** "warming" when the start-up refresh is still running after `waitMs`. */
  private async firstHookWait(waitMs: number): Promise<"ready" | "warming"> {
    if (this.warming === undefined) return "ready";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<"warming">((resolve) => (timer = setTimeout(() => resolve("warming"), waitMs)));
    const got = await Promise.race([this.warming.then(() => "ready" as const), limit]);
    clearTimeout(timer);
    return got;
  }

  private async loadStored(): Promise<void> {
    this.reloadedAt = Date.now();
    const generation = this.generation;
    try {
      const stored = await this.store.load(this.settings.issuer);
      if (stored !== undefined && generation === this.generation) {
        this.refreshToken = stored.refresh_token;
        this.storedToken = stored.refresh_token;
        this.settings = { ...this.settings, clientId: stored.client_id };
        this.dead = false;
        this.loginFound();
      }
    } catch {
      // An unsafe or unreadable store counts as no login; `harness-hooks status` names the file.
    }
  }

  /** Resolves when no load or refresh is in flight, or after SETTLE_MS. */
  async settle(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, SETTLE_MS)));
    await Promise.race([Promise.all([this.loading, this.inflight]).then(() => undefined), limit]);
    clearTimeout(timer);
  }

  /**
   * Another agent that shares the store (a second socket directory) may have rotated the refresh token. Presenting the old one
   * again would make the provider revoke the family, so the store is read before every refresh and a token that is not the one this
   * agent last loaded or saved wins over the one in memory.
   */
  private async adoptStored(generation: number): Promise<void> {
    let stored;
    try {
      stored = await this.store.load(this.settings.issuer);
    } catch {
      return;
    }
    if (stored === undefined || generation !== this.generation) return;
    if (stored.refresh_token === this.storedToken || stored.refresh_token === this.refreshToken) return;
    this.refreshToken = stored.refresh_token;
    this.storedToken = stored.refresh_token;
    this.settings = { ...this.settings, clientId: stored.client_id };
  }

  private reportSaveFailure(error: unknown): void {
    if (this.saveFailureReported) return;
    this.saveFailureReported = true;
    const why = error instanceof Error ? error.message : "unknown error";
    process.stderr.write(`harness-hooks agent: the rotated refresh token could not be stored (${why}); the agent keeps it in memory, and after a restart 'harness-hooks login' is needed\n`);
  }

  /** Requests being answered: shutdown lets them finish. */
  private active = 0;

  /** Resolves when no request is being answered, or after `maxMs`. */
  async quiet(maxMs: number): Promise<void> {
    const end = Date.now() + maxMs;
    while (this.active > 0 && Date.now() < end) await sleep(10);
  }

  armIdle(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(this.stop, this.idleMs);
  }

  disarmIdle(): void {
    clearTimeout(this.idle);
    this.aheadClosed = true;
    clearTimeout(this.ahead);
  }

  /**
   * Plans the next background refresh for the current access token. The margin is the configured one, but never more than half of the
   * token's lifetime (a 5 minute token would otherwise be renewed at once, again and again); the delay never drops under 5 s or a tenth of
   * the lifetime (at most half of it); a jitter of at most a tenth of the lifetime spreads many clients.
   */
  private scheduleAhead(): void {
    clearTimeout(this.ahead);
    if (this.aheadClosed || this.access === undefined || this.refreshToken === undefined || this.dead) return;
    const life = Math.max(1, this.accessLifeS);
    const margin = Math.min(this.aheadTiming.marginS, life / 2);
    const jitter = Math.random() * Math.min(this.aheadTiming.jitterS, life / 10);
    // Never sooner than 5 s: a token that is already over (a skewed clock, a broken provider) must not be renewed in a loop.
    this.armAhead(Math.max(AHEAD_FLOOR_S, this.access.exp - nowSeconds() - margin - jitter) * MS_PER_S);
  }

  private armAhead(ms: number): void {
    clearTimeout(this.ahead);
    this.ahead = setTimeout(() => void this.refreshAhead(), ms);
    this.ahead.unref();
  }

  private async refreshAhead(): Promise<void> {
    if (this.aheadClosed || this.dead || this.refreshToken === undefined) return;
    const before = this.access;
    this.inflight ??= this.renew().finally(() => (this.inflight = undefined));
    await this.inflight;
    // A renewed token has scheduled the next one (and reset the failures). A failed try is repeated with backoff while the old token is valid.
    if (this.access !== before) return;
    if (this.aheadClosed || this.dead || this.usable() === undefined) return;
    this.armAhead(Math.min(AHEAD_BACKOFF_MAX_MS, this.aheadTiming.backoffMs * 2 ** this.aheadFailures));
    this.aheadFailures += 1;
  }

  private usable(): Access | undefined {
    return this.access !== undefined && this.access.exp - nowSeconds() > USABLE_MARGIN_S ? this.access : undefined;
  }

  private async renew(): Promise<void> {
    const generation = this.generation;
    try {
      await this.adoptStored(generation);
      const old = this.refreshToken;
      if (old === undefined || generation !== this.generation) return;
      this.discovery ??= await discover(this.settings.issuer);
      const next: TokenSet = await refresh(this.discovery, this.settings.clientId, old);
      if (generation !== this.generation) return;
      // Persist the rotated refresh token before anything else: the old one may already be dead.
      if (next.refreshToken !== undefined && next.refreshToken !== old) {
        this.refreshToken = next.refreshToken;
        const saved = next.refreshToken;
        await this.store.save({ issuer: this.settings.issuer, client_id: this.settings.clientId, refresh_token: saved }).then(
          () => (this.storedToken = saved),
          (error: unknown) => this.reportSaveFailure(error),
        );
      }
      this.access = { jwt: next.accessToken, exp: next.exp, user: next.user };
      this.accessLifeS = next.exp - nowSeconds();
      this.failedAt = 0;
      if (this.usable() === undefined) {
        // A token that is already (nearly) over is not a renewal: the next try waits as after a failure.
        if (!this.aheadClosed && !this.dead) this.armAhead(Math.min(AHEAD_BACKOFF_MAX_MS, this.aheadTiming.backoffMs * 2 ** this.aheadFailures));
        this.aheadFailures += 1;
      } else {
        this.aheadFailures = 0;
        this.scheduleAhead();
      }
    } catch (error) {
      if (generation !== this.generation) return;
      this.failedAt = Date.now();
      if (error instanceof OidcError && error.definitive) {
        this.dead = true;
        this.needLogin(LoginNeeded.RefreshRefused);
      }
    }
  }

  /** Makes the access token fresh when it has under 120 s left: waits only when no valid token is left, else renews in the background. Several callers share one refresh. */
  /** `record`: say that a login is missing when there is none. The start-up refresh and a start-up wake-up (`warm`) do not: nobody asked for a login then. */
  async ensure(record = true): Promise<Access | Reason> {
    await this.loading;
    if (this.refreshToken === undefined && this.access === undefined && Date.now() - this.reloadedAt > RELOAD_INTERVAL_MS) await this.loadStored();
    const fresh = (): boolean => this.access !== undefined && this.access.exp - nowSeconds() > REFRESH_MARGIN_S;
    if (!fresh() && this.refreshToken !== undefined && !this.dead && Date.now() - this.failedAt > RETRY_AFTER_FAILURE_MS) {
      this.inflight ??= this.renew().finally(() => (this.inflight = undefined));
      // A token that is still valid is served at once; the renewal goes on in the background (no hook waits on the token endpoint).
      if (this.usable() === undefined) await this.inflight;
    } else if (this.inflight !== undefined && this.usable() === undefined) {
      await this.inflight;
    }
    const usable = this.usable();
    if (usable !== undefined) return usable;
    if (this.refreshToken !== undefined) return "refresh_failed";
    if (record && this.recordMissing) this.needLogin(this.store.keyringUnreadable() ? LoginNeeded.KeyringUnavailable : LoginNeeded.NotLoggedIn);
    return "not_logged_in";
  }

  async handle(request: unknown): Promise<Record<string, unknown>> {
    this.active += 1;
    try {
      return await this.dispatch(request);
    } finally {
      this.active -= 1;
    }
  }

  private async dispatch(request: unknown): Promise<Record<string, unknown>> {
    if (!isObject(request)) return { ok: false, reason: "bad_request" satisfies Reason };
    switch (request.op) {
      case "token":
      case "status": {
        const got = await this.ensure(request.warm !== true);
        // `definitive`: the provider refused the refresh token itself, so only a new login helps (not a network outage).
        if (typeof got === "string") return { ok: false, reason: got, ...(got === "refresh_failed" && this.dead ? { definitive: true } : {}) };
        return request.op === "token" ? { ok: true, authorization: `Bearer ${got.jwt}`, exp: got.exp } : { ok: true, user: got.user ?? "", exp: got.exp };
      }
      case HOOK_OP: {
        const parsed = parseHookRequest(request);
        return parsed === undefined ? { ok: false, reason: HookReason.BadRequest } : this.forward(parsed);
      }
      case "set":
        return this.set(request);
      case "forget":
        this.access = undefined;
        return { ok: true };
      case "stop":
        setImmediate(this.stop);
        // The pid lets the caller wait for this process to exit: under socket activation a connect always succeeds, so it proves nothing.
        return { ok: true, pid: process.pid };
      default:
        return { ok: false, reason: "bad_request" satisfies Reason };
    }
  }

  /** Posts a hook to the hook server with a fresh token (one kept-alive connection). Never throws. */
  async forward(request: HookRequest): Promise<Record<string, unknown>> {
    this.armIdle();
    touchLastHook();
    this.active += 1;
    try {
      if (!isSecureUrl(this.hookConfig.url)) return { ok: false, reason: HookReason.InsecureUrl };
      // Fail open: `{}` when this hook's own warming budget ends. Fail closed: wait for the token up to the hook timeout (a deny must not be the answer to a start-up).
      const arrived = Date.now();
      const deadline = arrived + this.hookConfig.timeoutMs;
      const waiting = this.warming !== undefined;
      const state = await this.firstHookWait(request.failClosed === true ? this.hookConfig.timeoutMs : this.warmBudget());
      // How long this hook waited for the login (contract C9): absent when it did not wait.
      const waited = waiting ? { waited_ms: Date.now() - arrived } : {};
      if (state === "warming") return { ok: false, reason: HookReason.Warming, ...waited };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), Math.max(0, deadline - Date.now()))));
      const got = await Promise.race([this.ensure(), late]);
      clearTimeout(timer);
      if (got === "late") return { ok: false, reason: HookReason.Timeout, ...waited };
      // Definitive: only a new login helps (the provider refused the stored one, or none can be read or was stored).
      const definitive = (got === HookReason.RefreshFailed && this.dead) || (got === HookReason.NotLoggedIn && this.neededReason !== undefined);
      if (typeof got === "string") return { ok: false, reason: got, ...(definitive ? { definitive: true } : {}), ...waited };
      const sent = await postHook(this.hookConfig, request, got.jwt, deadline);
      // The server refused this token: drop it (as op `forget`), unless a newer one has replaced it meanwhile.
      if (sent.ok && sent.refused && this.access?.jwt === got.jwt) this.access = undefined;
      if (sent.ok) return { ok: true, status: sent.status, body: sent.body, ...waited };
      return { ...sent, ...waited };
    } finally {
      this.active -= 1;
      this.armIdle();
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
    if (request.issuer !== undefined && (typeof request.issuer !== "string" || !isSecureUrl(request.issuer))) return { ok: false, reason: "bad_request" satisfies Reason };
    if (typeof request.issuer === "string" && request.issuer !== this.settings.issuer) {
      this.settings = { ...this.settings, issuer: request.issuer };
      this.discovery = undefined;
    }
    if (typeof request.client_id === "string" && request.client_id !== "") this.settings = { ...this.settings, clientId: request.client_id };
    this.generation += 1;
    this.loginFound();
    this.loading = undefined;
    this.refreshToken = tokens.refreshToken;
    this.storedToken = tokens.refreshToken;
    this.access = { jwt: tokens.accessToken, exp: tokens.exp, user: claims.user };
    this.accessLifeS = tokens.exp - nowSeconds();
    this.dead = false;
    this.failedAt = 0;
    this.aheadFailures = 0;
    this.scheduleAhead();
    return { ok: true };
  }
}

/** What one op-socket connection has received: the request is the first line, and only op `hook` may send a long one. */
interface Request {
  chunks: Buffer[];
  length: number;
  /** The longest line this request may send, decided from its first bytes. */
  limit?: number;
  handled: boolean;
  timer: ReturnType<typeof setTimeout>;
}

const NEWLINE = 0x0a;

function opHandler(agent: Agent): ConnHandler {
  const requests = new Map<Conn, Request>();
  return {
    open(conn) {
      agent.armIdle();
      requests.set(conn, { chunks: [], length: 0, handled: false, timer: setTimeout(() => conn.destroy(), REQUEST_TIMEOUT_MS) });
    },
    close(conn) {
      clearTimeout(requests.get(conn)?.timer);
      requests.delete(conn);
    },
    data(conn, chunk) {
      const req = requests.get(conn);
      if (req === undefined || req.handled) return;
      const piece = Buffer.from(chunk);
      req.chunks.push(piece);
      req.length += piece.length;
      const end = piece.indexOf(NEWLINE);
      // Only op `hook` may send a long line; its `op` key comes first, so the start of the line says which op this is.
      if (req.limit === undefined && (end >= 0 || req.length >= OP_PREFIX_BYTES)) {
        req.limit = HOOK_OP_PREFIX_PATTERN.test(Buffer.concat(req.chunks).toString("utf8", 0, OP_PREFIX_BYTES)) ? HOOK_LINE_LIMIT_BYTES : REQUEST_LIMIT_BYTES;
      }
      if (req.length > (req.limit ?? REQUEST_LIMIT_BYTES)) return conn.destroy();
      if (end < 0) return;
      // The chunks are joined once, when the line is complete (not at every chunk).
      const text = Buffer.concat(req.chunks);
      req.handled = true;
      const lineEnd = text.indexOf(NEWLINE);
      let request: unknown;
      try {
        request = JSON.parse(text.toString("utf8", 0, lineEnd));
      } catch {
        request = undefined;
      }
      // The upstream call has its own deadline; the idle timer is for a client that does not send its request.
      clearTimeout(req.timer);
      void agent
        .handle(request)
        .catch(() => ({ ok: false, reason: "bad_request" }))
        .then((answer) => {
          agent.armIdle();
          conn.write(`${JSON.stringify(answer)}\n`);
          conn.end();
        });
    },
  };
}

export interface AgentOptions {
  settings: AuthSettings;
  store: TokenStore;
  dir: string;
  idleS: number;
  /** Renew from the stored refresh token at start (default true). Login starts the agent without it, because it hands over its own tokens next. */
  refreshAtStart?: boolean;
  hook: HookConfig;
}

type Claim = "mine" | "other";

/** Takes the listen lock, or finds that another agent already answers (then that one is the agent and this process has nothing to do). */
async function claim(lock: string, path: string): Promise<Claim> {
  const deadline = Date.now() + LISTEN_LOCK_WAIT_MS;
  for (;;) {
    if (await takeLock(lock)) return "mine";
    if (await probe(path)) return "other";
    if (Date.now() > deadline) throw new Error(`another agent holds ${lock}; remove it if no agent is starting`);
    await sleep(25);
  }
}

/**
 * Proof that the socket at `path` is this agent's: the token this agent wrote beside it (OWNER_NAME) while it held the listen lock, and the inode. An
 * agent that replaces the socket writes its own token, so a token that is not mine means the socket is not. The inode alone proves nothing: a file system
 * may give a freed inode number to the next socket (ext4 does, every time), and an agent that was still exiting would then remove its successor's socket.
 */
async function writeOwner(file: string, token: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${token}\n`, { mode: 0o600, flag: "w" });
  await rename(tmp, file);
}

/**
 * Closes the listening socket. The runtime removes the socket FILE BY NAME when a listener closes (Bun and Node both do), so this is the one moment this
 * process can take a path that is not its own. Under the listen lock (no agent is replacing the socket) it checks the proof first:
 *  - the token and the inode are mine: close, which removes my socket; the token goes too;
 *  - not provable (a successor's token, another inode, no lock in time): the file at the path is set aside, the listener closes (its removal finds
 *    nothing), and the file is put back with link(2), which never replaces something that appeared meanwhile.
 * After this the process never touches the path again.
 */
async function stopListening(listener: Listener | undefined, owned: boolean, lock: string, path: string, ownerFile: string, token: string, inode: number): Promise<void> {
  const deadline = Date.now() + LISTEN_LOCK_WAIT_MS;
  let locked = await takeLock(lock);
  while (!locked && Date.now() <= deadline) {
    await sleep(25);
    locked = await takeLock(lock);
  }
  try {
    const written = await readFile(ownerFile, "utf8").catch(() => undefined);
    const st = await lstat(path).catch(() => undefined);
    if (locked && owned && written?.trim() === token && st?.isSocket() === true && st.ino === inode) {
      listener?.drain();
      await unlink(ownerFile).catch(() => undefined);
      return;
    }
    const aside = `${path}.keep-${process.pid}`;
    const hidden = st !== undefined && (await rename(path, aside).then(() => true, () => false));
    listener?.drain();
    if (hidden) {
      await link(aside, path).catch(() => undefined);
      await unlink(aside).catch(() => undefined);
    }
  } finally {
    if (locked) await releaseLock(lock);
  }
}

/** Runs the agent in the foreground until it is stopped or idle. Resolves with the exit code. Throws `SocketDirError` for an unsafe directory. */
export async function runAgent(options: AgentOptions): Promise<number> {
  await prepareSocketDir(options.dir);
  const path = socketPath(options.dir);
  const lock = join(options.dir, LISTEN_LOCK_NAME);
  // Under socket activation the service manager owns the socket: it exists before this process, so there is no lock, no stale-socket
  // check and nothing to unlink (C8).
  const inherited = await inheritedFds();
  const activated = inherited.agent !== undefined;
  if (inherited.agent !== undefined) {
    const why = checkUnixFd(inherited.agent, path, options.dir);
    if (why !== undefined) throw new Error(`the inherited agent socket is not served: ${why}`);
  } else if ((await claim(lock, path)) === "other") return 0;

  let exitCode: (code: number) => void = () => undefined;
  const finished = new Promise<number>((resolve) => (exitCode = resolve));
  let shuttingDown = false;
  const ownerFile = join(options.dir, OWNER_NAME);
  const token = randomBytes(16).toString("hex");
  let owned = false;
  let inode = 0;
  let listener: Listener | undefined;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    agent.disarmIdle();
    void (async () => {
      // A refresh that is in flight ends first: its rotated refresh token is stored, and nothing writes the store after the agent is gone.
      await agent.settle();
      // Stop accepting, let the requests in flight finish (a keep-alive hook that is being answered must not be reset), then close. Closing the listener
      // is what removes the socket file (see stopListening), so it is done there; after it this process does not touch the path.
      if (!activated) {
        await testDelay("HOOK_AGENT_PRE_UNLINK_DELAY_MS");
        await stopListening(listener, owned, lock, path, ownerFile, token, inode);
      } else {
        listener?.drain();
      }
      await agent.quiet(DRAIN_MS);
      await sleep(DRAIN_FLUSH_MS);
      listener?.stop();
      await testDelay("HOOK_AGENT_AFTER_STOP_DELAY_MS");
      exitCode(0);
    })();
  };
  const agent = new Agent(options.settings, options.store, options.idleS * 1000, shutdown, options.hook);
  // Under socket activation the hook that started this process is already waiting: the refresh begins before anything else is set up.
  if (activated) agent.start(options.refreshAtStart !== false);

  // Under the lock no other agent replaces the socket: a stale socket is removed only after a failed probe, and only here.
  try {
    if (!activated) {
      const existing = await lstat(path).catch(() => undefined);
      if (existing !== undefined) {
        if (!existing.isSocket()) throw new Error(`${path} exists and is not a socket`);
        if (await probe(path)) return 0;
        await unlink(path).catch(() => undefined);
        await unlink(ownerFile).catch(() => undefined);
      }
    }
    const handler = opHandler(agent);
    await testDelay("HOOK_AGENT_PRE_LISTEN_DELAY_MS");
    try {
      listener = await listen(inherited.agent === undefined ? { unix: path, umask: SOCKET_UMASK } : { fd: inherited.agent }, handler);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return 0;
      throw error;
    }
    // From here a request can arrive: it waits for the stored login to load, and the start-up refresh begins at once.
    if (!activated) agent.start(options.refreshAtStart !== false);
    if (!activated) {
      await chmod(path, SOCKET_MODE);
      // Still under the lock: the proof that this socket is mine. Without it this agent never removes the socket (the next agent replaces a stale one).
      inode = (await lstat(path)).ino;
      owned = await writeOwner(ownerFile, token).then(() => true, () => false);
    }
  } finally {
    if (!activated) await releaseLock(lock);
  }
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, shutdown);
  agent.armIdle();
  return finished;
}
