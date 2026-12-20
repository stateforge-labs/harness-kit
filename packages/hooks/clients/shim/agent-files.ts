import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { EnvDefault, EnvVar, installDataHome, isSecureUrl, processEnv, testSeams, withClientFile, type EnvSource } from "../../src/env.ts";
import { AGENT } from "./agent-constants.ts";

// The file-system half of the agent client: where the agent lives, the start lock and the notice stamps. It imports no socket, stream or
// child-process module, so the hook path of the compiled binary can load it cheaply.

const randomHex = (): string => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("");

/** What the clients need to find, ask and (when it is not running) start the login agent. */
export interface AgentSettings {
  /** The agent is the token source: an issuer is configured and no header helper is set in the process environment. */
  enabled: boolean;
  /** The socket directory (mode 0700, ours). */
  dir: string;
  socket: string;
  lock: string;
  /** The hook server URL may carry the token: https, or http on a loopback host. Any other URL gets no token. */
  secureUrl: boolean;
  /** `HOOK_AGENT_ENTRY` (a script run with the runtime), a test seam: read only when `HOOK_TEST_SEAMS=1`. */
  entry: string;
  /** `HOOK_RUNTIME`. */
  runtime: string;
  /** `$STATE/current/bin/harness-hooks`. */
  wrapper: string;
}

/** `$XDG_RUNTIME_DIR/harness-hooks`, else `${TMPDIR:-/tmp}/harness-hooks-<uid>`. */
export function socketDir(source: EnvSource = processEnv()): string {
  const runtime = source[EnvVar.XdgRuntimeDir];
  if (runtime && isAbsolute(runtime)) return join(runtime, AGENT.DirName);
  return join(source[EnvVar.Tmpdir] || AGENT.DefaultTmp, `${AGENT.DirName}-${process.getuid?.() ?? 0}`);
}

export function agentSettings(source: EnvSource = withClientFile()): AgentSettings {
  // Test seam (only with HOOK_TEST_SEAMS=1): the hook must still deny when this fails.
  if (testSeams(source) && source.HOOK_TEST_AGENT_SETTINGS_THROW === "1") throw new Error("agent settings (test)");
  const dir = socketDir(source);
  return {
    enabled: Boolean(source[EnvVar.AuthIssuer]) && !source[EnvVar.HeadersHelper],
    dir,
    socket: join(dir, AGENT.SocketName),
    lock: join(dir, AGENT.LockName),
    secureUrl: isSecureUrl(source[EnvVar.HookUrl] ?? EnvDefault.HookUrl),
    entry: testSeams(source) ? (source[EnvVar.AgentEntry] ?? "") : "",
    runtime: source[EnvVar.Runtime] ?? "",
    wrapper: join(installDataHome(source), AGENT.StateName, AGENT.CurrentName, AGENT.BinName, AGENT.WrapperName),
  };
}

/** Makes the socket directory when it is missing, and says whether it is a directory of ours that nobody else can enter. */
export function ensureDir(dir: string): boolean {
  try {
    try {
      mkdirSync(dir, { mode: AGENT.DirMode });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    const st = lstatSync(dir);
    const uid = process.getuid?.();
    return st.isDirectory() && (uid === undefined || st.uid === uid) && (st.mode & AGENT.UnsafeModeBits) === 0;
  } catch {
    return false;
  }
}

/**
 * The start lock is a directory made with `mkdir`. One older than the stale age belongs to a process that died; it is taken over with
 * one `rename` (only one of several racers moves it), after a check that what was moved was stale.
 */
export function takeLock(lock: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lock, { mode: AGENT.DirMode });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs <= AGENT.LockStaleMs) return false;
    } catch {
      continue;
    }
    const grave = `${lock}.stale-${process.pid}-${randomHex()}`;
    try {
      renameSync(lock, grave);
    } catch {
      continue;
    }
    try {
      if (Date.now() - statSync(grave).mtimeMs <= AGENT.LockStaleMs) {
        try {
          renameSync(grave, lock);
        } catch {
          rmSync(grave, { recursive: true, force: true });
        }
        return false;
      }
    } catch {
      continue;
    }
    rmSync(grave, { recursive: true, force: true });
  }
  return false;
}

const sessionKey = (session: string | undefined): string => (session ?? AGENT.NoSession).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, AGENT.SessionKeyMax) || AGENT.NoSession;

/** True the first time it is called for this harness and session: a stamp file in the socket directory records it. */
export function noticeOnce(s: Pick<AgentSettings, "dir">, harness: string, session: string | undefined): boolean {
  if (!ensureDir(s.dir)) return false;
  try {
    closeSync(openSync(join(s.dir, `${AGENT.NoticePrefix}${harness}-${sessionKey(session)}`), "wx", AGENT.FileMode));
  } catch {
    return false;
  }
  try {
    for (const name of readdirSync(s.dir)) {
      if (name.startsWith(AGENT.NoticePrefix) && Date.now() - statSync(join(s.dir, name)).mtimeMs > AGENT.NoticeKeepMs) rmSync(join(s.dir, name), { force: true });
    }
  } catch {
    return true;
  }
  return true;
}

