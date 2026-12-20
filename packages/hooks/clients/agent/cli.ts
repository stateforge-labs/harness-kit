import { lstat, readFile, rm } from "node:fs/promises";
import { discover, OidcError, tokenSetFrom, nowSeconds } from "./oidc.ts";
import { ask, agentRunning, ensureAgent, stopAgent } from "./ipc.ts";
import { runAgent } from "./agent.ts";
import { browserLogin, deviceLogin, type Io } from "./login.ts";
import { accessClaims } from "./jwt.ts";
import { prepareSocketDir, socketDir, SocketDirError } from "./paths.ts";
import { authSettings, idleSeconds, SettingsError, type AuthSettings } from "./settings.ts";
import { openStore, StoreError } from "./store.ts";
import { clientVersion, shimEnv } from "../../src/env.ts";
import { configuredState, relayConfig, type RelayStatus } from "./relay.ts";
import { RelayState } from "./relay-constants.ts";
import { lastHookAgeS, WARM_MAX_AGE_S } from "./last-hook.ts";
import { clearLoginNeeded, loginNeededFile, readLoginNeeded } from "./login-needed.ts";

const USAGE = `usage: harness-hooks <command>
  login [--browser] [--no-browser] [--issuer <url>] [--client-id <id>]
  login --import <file>        store the tokens a bootstrap wrote to a 0600 file, then delete it
  logout                       delete the stored refresh token and stop the agent
  status                       exit 0 when logged in, 1 when not
  agent                        run the token agent in the foreground
  warm                         start-up of the user manager: wake the agent (through its socket) only if a hook came in the last 7 days
  --version`;

const GROUP_OTHER_BITS = 0o077;
const WARM_REPLY_MS = 30_000;

class UsageError extends Error {}

interface Parsed {
  command: string;
  flags: Set<string>;
  values: Map<string, string>;
}

const VALUE_FLAGS = new Set(["--issuer", "--client-id", "--import"]);
const BOOL_FLAGS = new Set(["--browser", "--no-browser", "--version", "--help", "--no-refresh"]);

function parse(argv: string[]): Parsed {
  const [command = "", ...rest] = argv;
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (BOOL_FLAGS.has(arg)) flags.add(arg);
    else if (VALUE_FLAGS.has(arg)) {
      const value = rest[++i];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      values.set(arg, value);
    } else throw new UsageError(`unknown argument: ${arg}`);
  }
  return { command, flags, values };
}

const io: Io = { out: (line) => void process.stdout.write(`${line}\n`), err: (line) => void process.stderr.write(`${line}\n`) };

function settingsFor(p: Parsed): AuthSettings {
  return authSettings({ issuer: p.values.get("--issuer"), clientId: p.values.get("--client-id") });
}

/** Stores the refresh token, starts the agent and hands it the tokens. Prints nothing secret. */
async function finishLogin(settings: AuthSettings, tokens: ReturnType<typeof tokenSetFrom>, expiresIn: number): Promise<void> {
  if (tokens.refreshToken === undefined) io.err("the identity provider sent no refresh token; this login ends when the access token does");
  else {
    const where = await openStore().save({ issuer: settings.issuer, client_id: settings.clientId, refresh_token: tokens.refreshToken });
    if (where === "file") io.err("no working keyring: the refresh token is in a 0600 file under the config directory");
  }
  const dir = socketDir();
  await clearLoginNeeded(loginNeededFile());
  await ensureAgent(dir, settings, { refreshAtStart: false });
  const answer = await ask(dir, { op: "set", access_token: tokens.accessToken, refresh_token: tokens.refreshToken, expires_in: expiresIn, issuer: settings.issuer, client_id: settings.clientId });
  if (answer.ok !== true) throw new Error("the agent refused the tokens");
  io.out(tokens.user !== undefined ? `logged in as ${tokens.user}` : "logged in");
}

async function login(p: Parsed): Promise<number> {
  const imported = p.values.get("--import");
  const settings = settingsFor(p);
  if (imported !== undefined) return importLogin(settings, imported);
  const d = await discover(settings.issuer);
  const noBrowser = p.flags.has("--no-browser");
  const tokens = p.flags.has("--browser") ? await browserLogin(d, settings, io, noBrowser) : await deviceLogin(d, settings, io, noBrowser);
  await finishLogin(settings, tokens, Math.max(0, tokens.exp - nowSeconds()));
  return 0;
}

async function importLogin(settings: AuthSettings, file: string): Promise<number> {
  const st = await lstat(file).catch(() => undefined);
  const uid = process.getuid?.();
  if (st === undefined || !st.isFile()) throw new Error(`${file} is not a regular file`);
  if ((uid !== undefined && st.uid !== uid) || (st.mode & GROUP_OTHER_BITS) !== 0) throw new Error(`${file} must be owned by this user with mode 600`);
  let body: unknown;
  try {
    body = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new Error(`${file} is not JSON`);
  }
  const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  if (typeof fields.access_token !== "string" || typeof fields.refresh_token !== "string" || typeof fields.expires_in !== "number") {
    throw new Error(`${file} needs access_token, refresh_token and expires_in`);
  }
  const tokens = tokenSetFrom({ access_token: fields.access_token, refresh_token: fields.refresh_token, expires_in: fields.expires_in });
  await finishLogin(settings, tokens, Math.max(0, tokens.exp - nowSeconds()));
  await rm(file, { force: true });
  return 0;
}

/**
 * Run by the unit that starts with the user manager (R2). The agent's own service is started by the first connection and must always
 * refresh, so the start-up decision lives here: with a hook in the last 7 days one `status` request wakes the agent through its socket (it
 * refreshes the login at once); otherwise nothing starts and an unused login is left to expire. An agent that finds no login records it
 * (once) and is stopped again. The sockets stay for activation.
 */
async function warm(): Promise<number> {
  const age = await lastHookAgeS();
  if (age === undefined || age > WARM_MAX_AGE_S) return 0;
  const needed = loginNeededFile();
  const had = (await readLoginNeeded(needed)) !== undefined;
  const reply = await ask(socketDir(), { op: "status" }, WARM_REPLY_MS).catch(() => undefined);
  // `not_logged_in` is also the answer when the keyring cannot be read. No hook asked for the login, so what the agent recorded at start is not kept.
  if (reply !== undefined && reply.ok === false && reply.reason === "not_logged_in") {
    await stopAgent(socketDir());
    if (!had) await clearLoginNeeded(needed);
  }
  return 0;
}

async function logout(p: Parsed): Promise<number> {
  const settings = settingsFor(p);
  // The agent stops first and finishes a refresh that is in flight; only then is the store cleared, so nothing writes it back.
  // A hook can start a new agent between the stop and the clear, and that agent can store a rotated token, so do it twice.
  const store = openStore();
  for (let round = 0; round < 2; round++) {
    // The store is not cleared while the old agent still runs: it would write its tokens back.
    if (!(await stopAgent(socketDir(), round > 0))) {
      io.err("the agent is still running and has not stopped; the login was not removed. Try again.");
      return 1;
    }
    await store.clear(settings.issuer);
  }
  await clearLoginNeeded(loginNeededFile());
  io.out("logged out");
  return 0;
}

/** The one relay line of `status`. */
export function relayLine(relay: RelayStatus): string {
  switch (relay.state) {
    case RelayState.Listening:
      return `relay: listening on 127.0.0.1:${relay.port}${relay.inherited === true ? " (socket from the service manager)" : ""}`;
    case RelayState.InheritedInvalid:
      return `relay: the inherited socket is not served (${relay.reason ?? "unexpected socket"})`;
    case RelayState.KeyUnsafe:
      return "relay: key file missing or unsafe";
    case RelayState.PortInUse:
      return `relay: port ${relay.port} in use`;
    case RelayState.Failed:
      return `relay: could not listen on 127.0.0.1:${relay.port}`;
    default:
      return "relay: not configured";
  }
}

const isRelayStatus = (v: unknown): v is RelayStatus => typeof v === "object" && v !== null && typeof (v as { state?: unknown }).state === "string";

/**
 * Prints the relay line on stderr (stdout keeps the one line of G12 for scripts). The agent says what it listens on; with no agent
 * the line comes from the configuration alone, and a configured relay is reported as not listening.
 */
async function relayStatus(): Promise<void> {
  const answer = (await agentRunning(socketDir())) ? await ask(socketDir(), { op: "relay" }).catch(() => undefined) : undefined;
  if (answer !== undefined && isRelayStatus(answer.relay)) return io.err(relayLine(answer.relay));
  const configured = await configuredState(relayConfig());
  io.err(configured.state === RelayState.Listening ? `relay: not listening (no agent is running; it listens on 127.0.0.1:${configured.port} once one starts)` : relayLine(configured));
}

/** The login-needed state the agent recorded (C9), on stderr. */
async function loginNeededStatus(): Promise<void> {
  const needed = await readLoginNeeded(loginNeededFile());
  if (needed !== undefined) io.err(`login needed: ${needed.reason} since ${needed.since}; run 'harness-hooks login'`);
}

async function status(p: Parsed): Promise<number> {
  const code = await statusLine(p);
  await relayStatus();
  await loginNeededStatus();
  return code;
}

async function statusLine(p: Parsed): Promise<number> {
  const dir = socketDir();
  if (!(await agentRunning(dir))) {
    const settings = settingsFor(p);
    let stored;
    try {
      stored = await openStore().load(settings.issuer);
    } catch (error) {
      io.err((error as Error).message);
    }
    if (stored === undefined) {
      io.out("not logged in");
      return 1;
    }
    await ensureAgent(dir, settings);
  }
  const answer = await ask(dir, { op: "status" });
  if (answer.ok !== true || typeof answer.exp !== "number") {
    io.out("not logged in");
    if (answer.reason === "refresh_failed") {
      io.err(answer.definitive === true ? "the identity provider refused the stored login; run 'harness-hooks login'" : "the stored login could not be renewed (is the identity provider reachable?); try again later");
    }
    return 1;
  }
  const minutes = Math.max(0, Math.floor((answer.exp - nowSeconds()) / 60));
  io.out(typeof answer.user === "string" && answer.user !== "" ? `logged in as ${answer.user}, token valid for ${minutes} min` : `logged in, token valid for ${minutes} min`);
  return 0;
}

function hookOptions(): Pick<Parameters<typeof runAgent>[0], "hook" | "relay" | "fail"> {
  const env = shimEnv();
  return { hook: { url: env.url, timeoutMs: env.timeoutMs }, relay: relayConfig(), fail: { failClosed: env.failClosed, denyReason: env.denyReason } };
}

async function agent(p: Parsed): Promise<number> {
  return runAgent({ settings: settingsFor(p), store: openStore(), dir: socketDir(), idleS: idleSeconds(), refreshAtStart: !p.flags.has("--no-refresh"), ...hookOptions() });
}

async function main(argv: string[]): Promise<number> {
  const p = parse(argv);
  if (p.command === "--version" || p.flags.has("--version")) {
    io.out(clientVersion());
    return 0;
  }
  switch (p.command) {
    case "login":
      return login(p);
    case "logout":
      return logout(p);
    case "status":
      return status(p);
    case "agent":
      return agent(p);
    case "warm":
      return warm();
    case "":
    case "--help":
    case "help":
      io.out(USAGE);
      return p.command === "" ? 2 : 0;
    default:
      throw new UsageError(`unknown command: ${p.command}`);
  }
}

const drain = (stream: NodeJS.WriteStream): Promise<void> => new Promise((resolve) => stream.write("", () => resolve()));

let code: number;
try {
  code = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    io.err(`harness-hooks: ${error.message}`);
    io.err(USAGE);
    code = 2;
  } else if (error instanceof SettingsError || error instanceof SocketDirError || error instanceof StoreError || error instanceof OidcError || error instanceof Error) {
    io.err(`harness-hooks: ${error.message}`);
    code = 1;
  } else {
    io.err("harness-hooks: failed");
    code = 1;
  }
}
await Promise.all([drain(process.stdout), drain(process.stderr)]);
process.exit(code);
