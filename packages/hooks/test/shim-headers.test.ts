import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shimPath } from "../src/paths.ts";
import { EnvVar, FailMode, processEnv } from "../src/env.ts";

const SECRET = "tok-helper-secret-never-print";
const PROJECT = "harness-kit";
const DIR_MODE = 0o700;
const OPEN_DIR_MODE = 0o755;
const FILE_MODE = 0o600;
const UNREACHABLE_URL = "http://127.0.0.1:9";
const MODE_MASK = 0o777;
const ONE_HOUR_S = 3600;
const HELPER_CEILING_MS = 12000;
const HELPER_TIMEOUT_MS = "300";
const HELPER_SHIM_TIMEOUT_MS = "20000";
const SLOW_HELPER = "sleep 60";
const DETACHED_TIMEOUT_MS = "20000";
const DETACHED_SHIM_TIMEOUT_MS = "30000";
const DETACHED_EARLY_MS = 12000;
const OVER_CAP_CHARS = 65600;
const STATUS_OK = 200;
const STATUS_UNAUTHORIZED = 401;
const PROC_STAT_ZOMBIE = /\) Z /;
const RUNTIMES = ["node", "bun"] as const;
const SESSION_START = JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1" });
const PRE_TOOL = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } });

const b64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: Record<string, unknown>): string => `${b64url({ alg: "none", typ: "JWT" })}.${b64url(claims)}.sig`;
const futureJwt = (): string => jwt({ sub: "agent", exp: Math.floor(Date.now() / 1000) + ONE_HOUR_S });

let server: ReturnType<typeof Bun.serve>;
let seen: Headers[] = [];
let answerStatus = STATUS_OK;
let root: string;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      seen.push(req.headers);
      return Response.json({}, { status: answerStatus });
    },
  });
  root = mkdtempSync(join(tmpdir(), "shim-headers-"));
});

afterAll(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
  answerStatus = STATUS_OK;
});

let caseNo = 0;

function caseDir(): string {
  caseNo++;
  const dir = join(root, `case-${caseNo}`);
  mkdirSync(dir);
  return dir;
}

function counterHelper(counter: string, headers: unknown): string {
  return `echo run >> '${counter}' && printf '%s' '${JSON.stringify(headers)}'`;
}

async function runShim(runtime: (typeof RUNTIMES)[number], env: Record<string, string | undefined>, payload = SESSION_START) {
  const cmd = runtime === "node" ? "node" : process.execPath;
  const started = performance.now();
  const proc = Bun.spawn([cmd, shimPath, "--harness", "claude"], {
    env: { [EnvVar.Path]: processEnv()[EnvVar.Path] ?? "", [EnvVar.Home]: processEnv()[EnvVar.Home] ?? "", [EnvVar.HookUrl]: `http://127.0.0.1:${server.port}`, ...env },
    stdin: new Blob([payload]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr, ms: performance.now() - started };
}

function counterLines(counter: string): number {
  try {
    return readFileSync(counter, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !PROC_STAT_ZOMBIE.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

for (const runtime of RUNTIMES) {
  describe(`headers helper under ${runtime}`, () => {
    test("sends the helper headers and runs the helper once while the token is unexpired", async () => {
      const dir = caseDir();
      const counter = join(dir, "runs");
      const token = futureJwt();
      const helper = counterHelper(counter, { authorization: `Bearer ${token}`, "x-eng-team": "platform" });
      const env = { [EnvVar.HeadersHelper]: helper, [EnvVar.HeadersCacheDir]: join(dir, "cache"), [EnvVar.HookToken]: "from-env" };
      const first = await runShim(runtime, env);
      const second = await runShim(runtime, env);
      expect(first.code).toBe(0);
      expect(second.code).toBe(0);
      expect(seen).toHaveLength(2);
      for (const headers of seen) {
        expect(headers.get("authorization")).toBe(`Bearer ${token}`);
        expect(headers.get("x-eng-team")).toBe("platform");
      }
      expect(counterLines(counter)).toBe(1);
    });

    test("runs the helper on every call when the token has no exp or has expired", async () => {
      const dir = caseDir();
      const counter = join(dir, "runs");
      const noExp = jwt({ sub: "agent" });
      const expired = jwt({ sub: "agent", exp: Math.floor(Date.now() / 1000) - ONE_HOUR_S });
      const noExpEnv = { [EnvVar.HeadersHelper]: counterHelper(counter, { authorization: `Bearer ${noExp}` }), [EnvVar.HeadersCacheDir]: join(dir, "cache") };
      await runShim(runtime, noExpEnv);
      await runShim(runtime, noExpEnv);
      expect(counterLines(counter)).toBe(2);
      expect(seen.map((h) => h.get("authorization"))).toEqual([`Bearer ${noExp}`, `Bearer ${noExp}`]);

      const expiredCounter = join(dir, "expired-runs");
      const expiredEnv = { [EnvVar.HeadersHelper]: counterHelper(expiredCounter, { authorization: `Bearer ${expired}` }), [EnvVar.HeadersCacheDir]: join(dir, "cache") };
      await runShim(runtime, expiredEnv);
      await runShim(runtime, expiredEnv);
      expect(counterLines(expiredCounter)).toBe(2);
    });

    test("a failing helper (exit 1, timeout or invalid JSON) sends nothing and answers {} with exit 0", async () => {
      const dir = caseDir();
      const cacheDir = join(dir, "cache");
      const failing = [
        { [EnvVar.HeadersHelper]: "exit 1", [EnvVar.HeadersCacheDir]: cacheDir },
        { [EnvVar.HeadersHelper]: "sleep 5", [EnvVar.HeadersHelperTimeoutMs]: HELPER_TIMEOUT_MS, [EnvVar.HeadersCacheDir]: cacheDir },
        { [EnvVar.HeadersHelper]: "printf 'not json'", [EnvVar.HeadersCacheDir]: cacheDir },
      ];
      for (const env of failing) {
        const r = await runShim(runtime, env);
        expect(r.code).toBe(0);
        expect(r.stdout.trim()).toBe("{}");
      }
      expect(seen).toHaveLength(0);
    });

    test("a helper timeout returns well before the shim deadline", async () => {
      const dir = caseDir();
      const r = await runShim(runtime, { [EnvVar.HeadersHelper]: SLOW_HELPER, [EnvVar.HeadersHelperTimeoutMs]: HELPER_TIMEOUT_MS, [EnvVar.ShimTimeoutMs]: HELPER_SHIM_TIMEOUT_MS, [EnvVar.HeadersCacheDir]: join(dir, "cache") });
      expect(r.code).toBe(0);
      expect(r.ms).toBeLessThan(HELPER_CEILING_MS);
    });

    test("the cache directory is 0700 and the cache file is 0600", async () => {
      const dir = caseDir();
      const cacheDir = join(dir, "cache");
      const env = { [EnvVar.HeadersHelper]: counterHelper(join(dir, "runs"), { authorization: `Bearer ${futureJwt()}` }), [EnvVar.HeadersCacheDir]: cacheDir };
      await runShim(runtime, env);
      expect(statSync(cacheDir).mode & MODE_MASK).toBe(DIR_MODE);
      const files = readdirSync(cacheDir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^[0-9a-f]{64}\.json$/);
      expect(statSync(join(cacheDir, files[0]!)).mode & MODE_MASK).toBe(FILE_MODE);
    });

    test("env headers are sent, a bad value is skipped and the helper cannot override x-hook-*", async () => {
      const dir = caseDir();
      const helper = counterHelper(join(dir, "runs"), { "x-hook-project": "evil", "X-Hook-Role": "evil", "x-eng-team": "platform" });
      const env = {
        [EnvVar.HeadersHelper]: helper,
        [EnvVar.HeadersCacheDir]: join(dir, "cache"),
        [EnvVar.ShimEnvHeaders]: "ENG_PROJECT=project,ENG_AGENT_ROLE=role,ENG_BAD=bad,not-a-pair,lower=role",
        ENG_PROJECT: PROJECT,
        ENG_AGENT_ROLE: "bad value with spaces",
        ENG_BAD: "ok",
      };
      const r = await runShim(runtime, env);
      expect(r.code).toBe(0);
      expect(seen).toHaveLength(1);
      const headers = seen[0]!;
      expect(headers.get("x-hook-project")).toBe(PROJECT);
      expect(headers.get("x-hook-role")).toBeNull();
      expect(headers.get("x-hook-bad")).toBe("ok");
      expect(headers.get("x-eng-team")).toBe("platform");
    });

    test("env headers are sent without a helper", async () => {
      const r = await runShim(runtime, { [EnvVar.ShimEnvHeaders]: "ENG_PROJECT=project", ENG_PROJECT: PROJECT });
      expect(r.code).toBe(0);
      expect(seen[0]?.get("x-hook-project")).toBe(PROJECT);
      expect(seen[0]?.get("authorization")).toBeNull();
    });

    test("header values never reach stderr with HOOK_SHIM_DEBUG=1", async () => {
      const dir = caseDir();
      const token = futureJwt();
      const debug = { [EnvVar.ShimDebug]: "1" };
      const ok = await runShim(runtime, {
        ...debug,
        [EnvVar.HeadersHelper]: counterHelper(join(dir, "runs"), { authorization: `Bearer ${token}`, "x-eng-secret": SECRET }),
        [EnvVar.HeadersCacheDir]: join(dir, "cache"),
        [EnvVar.HookUrl]: "http://127.0.0.1:9",
        [EnvVar.ShimEnvHeaders]: "ENG_PROJECT=project",
        ENG_PROJECT: PROJECT,
      });
      expect(ok.stderr).not.toContain(SECRET);
      expect(ok.stderr).not.toContain(token);
      expect(ok.stderr).not.toContain(PROJECT);
      expect(ok.stderr).toContain("hook-shim: failing open");

      const failed = await runShim(runtime, { ...debug, [EnvVar.HeadersHelper]: `printf '%s' '{"x-eng-secret":"${SECRET}"}'; exit 1`, [EnvVar.HeadersCacheDir]: join(dir, "cache2") });
      expect(failed.stderr).toContain("headers helper failed");
      expect(failed.stderr).not.toContain(SECRET);
      expect(failed.stdout.trim()).toBe("{}");
    });

    test("the cache key includes the hook url, so the same helper under another HOOK_URL runs again", async () => {
      const dir = caseDir();
      const counter = join(dir, "runs");
      const helper = counterHelper(counter, { authorization: `Bearer ${futureJwt()}` });
      const cacheDir = join(dir, "cache");
      await runShim(runtime, { [EnvVar.HeadersHelper]: helper, [EnvVar.HeadersCacheDir]: cacheDir });
      await runShim(runtime, { [EnvVar.HeadersHelper]: helper, [EnvVar.HeadersCacheDir]: cacheDir, [EnvVar.HookUrl]: UNREACHABLE_URL });
      expect(counterLines(counter)).toBe(2);
    });

    test("a cache directory with mode 0755 is not used, so the helper runs on every call", async () => {
      const dir = caseDir();
      const counter = join(dir, "runs");
      const cacheDir = join(dir, "cache");
      mkdirSync(cacheDir);
      chmodSync(cacheDir, OPEN_DIR_MODE);
      const env = { [EnvVar.HeadersHelper]: counterHelper(counter, { authorization: `Bearer ${futureJwt()}` }), [EnvVar.HeadersCacheDir]: cacheDir };
      await runShim(runtime, env);
      await runShim(runtime, env);
      expect(counterLines(counter)).toBe(2);
      expect(readdirSync(cacheDir)).toHaveLength(0);
    });

    test("a cache directory with mode 0700 is used, so the helper runs once", async () => {
      const dir = caseDir();
      const counter = join(dir, "runs");
      const cacheDir = join(dir, "cache");
      mkdirSync(cacheDir);
      chmodSync(cacheDir, DIR_MODE);
      const env = { [EnvVar.HeadersHelper]: counterHelper(counter, { authorization: `Bearer ${futureJwt()}` }), [EnvVar.HeadersCacheDir]: cacheDir };
      await runShim(runtime, env);
      await runShim(runtime, env);
      expect(counterLines(counter)).toBe(1);
    });

    test("transfer-encoding is dropped silently, and a non-ASCII header value makes the helper output invalid", async () => {
      const dir = caseDir();
      const cacheDir = join(dir, "cache");
      const dropped = counterHelper(join(dir, "runs"), { "transfer-encoding": "chunked", "x-eng-team": "platform" });
      const ok = await runShim(runtime, { [EnvVar.HeadersHelper]: dropped, [EnvVar.HeadersCacheDir]: cacheDir });
      expect(ok.code).toBe(0);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.get("transfer-encoding")).toBeNull();
      expect(seen[0]?.get("x-eng-team")).toBe("platform");

      const nonAscii = `printf '%s' '{"x-eng-team":"café"}'`;
      const bad = await runShim(runtime, { [EnvVar.HeadersHelper]: nonAscii, [EnvVar.HeadersCacheDir]: cacheDir });
      expect(bad.code).toBe(0);
      expect(bad.stdout.trim()).toBe("{}");
      expect(seen).toHaveLength(1);
    });

    test("a helper that backgrounds a grandchild does not delay the request", async () => {
      const dir = caseDir();
      const helper = `(sleep 31 &); echo '{"x-a":"b"}'`;
      const r = await runShim(runtime, { [EnvVar.HeadersHelper]: helper, [EnvVar.HeadersHelperTimeoutMs]: DETACHED_TIMEOUT_MS, [EnvVar.ShimTimeoutMs]: DETACHED_SHIM_TIMEOUT_MS, [EnvVar.HeadersCacheDir]: join(dir, "cache") });
      expect(r.code).toBe(0);
      expect(r.ms).toBeLessThan(DETACHED_EARLY_MS);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.get("x-a")).toBe("b");
    });

    test("a timed-out helper process group is killed", async () => {
      const dir = caseDir();
      const pidFile = join(dir, "helper.pid");
      const helper = `echo $$ > '${pidFile}'; sleep 30`;
      const r = await runShim(runtime, { [EnvVar.HeadersHelper]: helper, [EnvVar.HeadersHelperTimeoutMs]: HELPER_TIMEOUT_MS, [EnvVar.HeadersCacheDir]: join(dir, "cache") });
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("{}");
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      expect(alive(pid)).toBe(false);
      expect(seen).toHaveLength(0);
    });

    test("a 401 answer removes the cache file for the current key and fails open", async () => {
      const dir = caseDir();
      const cacheDir = join(dir, "cache");
      const env = { [EnvVar.HeadersHelper]: counterHelper(join(dir, "runs"), { authorization: `Bearer ${futureJwt()}` }), [EnvVar.HeadersCacheDir]: cacheDir };
      await runShim(runtime, env);
      expect(readdirSync(cacheDir)).toHaveLength(1);
      answerStatus = STATUS_UNAUTHORIZED;
      const r = await runShim(runtime, env);
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("{}");
      expect(seen).toHaveLength(2);
      expect(readdirSync(cacheDir)).toHaveLength(0);
    });

    test("duplicate Authorization and authorization names make the helper output invalid, so nothing is sent", async () => {
      const dir = caseDir();
      const helper = `printf '%s' '{"Authorization":"Bearer a","authorization":"Bearer b"}'`;
      const r = await runShim(runtime, { [EnvVar.HeadersHelper]: helper, [EnvVar.HeadersCacheDir]: join(dir, "cache") });
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("{}");
      expect(seen).toHaveLength(0);
    });

    test("HOOK_SHIM_FAIL=closed with a failing helper prints a deny answer and sends nothing", async () => {
      const dir = caseDir();
      const env = { [EnvVar.HeadersHelper]: "exit 1", [EnvVar.HeadersCacheDir]: join(dir, "cache"), [EnvVar.ShimFail]: FailMode.Closed };
      const r = await runShim(runtime, env, PRE_TOOL);
      expect(r.code).toBe(0);
      const answer = JSON.parse(r.stdout);
      expect(answer.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(seen).toHaveLength(0);
    });

    test("helper output over 64 KiB fails open and sends nothing", async () => {
      const dir = caseDir();
      const helper = `printf '{"x-big":"'; head -c ${OVER_CAP_CHARS} /dev/zero | tr '\\0' a; printf '"}'`;
      const r = await runShim(runtime, { [EnvVar.HeadersHelper]: helper, [EnvVar.HeadersCacheDir]: join(dir, "cache") });
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("{}");
      expect(seen).toHaveLength(0);
    });
  });
}
