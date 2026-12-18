import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvVar, processEnv, shimPath } from "@stateforge-labs/harness-hooks";
import { hookEnvNames, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { FakePolicyService, closedUrl, policyDoc, uidOf } from "./policy-kit.ts";
import { shellWord } from "../../scripts/lib/client-config.ts";

const repo = join(import.meta.dir, "..", "..");
const ENG_EVENTS = ["PostToolUse", "PreToolUse", "SessionStart", "SubagentStart", "SubagentStop"];
const ENG_ENV = "ENG_PROJECT=project,ENG_AGENT_ROLE=role";
const HELPER_UID = uidOf("install-1");
const HELPER_STDOUT = JSON.stringify({ "x-eng-uid": HELPER_UID });
const PROXY = { [EnvVar.HookAdmission]: "trusted-proxy" };
const SHELL_QUOTE_ESCAPE = "'\\''";
const SESSION_START_BUDGET_MS = 5000;
const PWN_FILE = "PWNFILE";
const SUB_FILE = "SUB-FILE";
const TICK_FILE = "TICK-FILE";
const MARKER_FILE = "helper-ran.log";
const ENV_RECORD_SEPARATOR = "\0";
const PROBE_HOME = "/home/zz-test-user";
const TEST_URL = "http://127.0.0.1:9999";
const XDG_PREFIX = "XDG_";

const dirs: string[] = [];
const started: RunningServer[] = [];
const services: FakePolicyService[] = [];
afterAll(async () => {
  await Promise.all(started.map((s) => s.stop()));
  for (const s of services) s.stop();
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "harness-hooks-install-eng-"));
  dirs.push(d);
  return d;
}

const quoted = (text: string) => `'${text.replaceAll("'", SHELL_QUOTE_ESCAPE)}'`;

async function install(args: string[], env: Record<string, string> = {}) {
  const home = await tempDir();
  const proc = Bun.spawn([process.execPath, join(repo, "scripts/install.ts"), ...args], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...processEnv(), [EnvVar.Home]: home, [EnvVar.XdgConfigHome]: join(home, "xdg"), ...env },
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

type Handler = { type: string; command?: string; timeout?: number; url?: string; [k: string]: unknown };
type Group = { matcher?: string; hooks: Handler[] };

async function engHooks(helper: string, url = "http://127.0.0.1:9999"): Promise<Record<string, Group[]>> {
  const r = await install(["claude", "--hook-set", "eng", "--url", url, "--headers-helper", helper]);
  expect(r.code).toBe(0);
  return (JSON.parse(r.stdout) as { hooks: Record<string, Group[]> }).hooks;
}

describe("e2e: scripts/install.ts --hook-set eng", () => {
  test("the block has exactly the five events, the two matchers and only command hooks with a 10 s timeout", async () => {
    const hooks = await engHooks("/usr/local/bin/eng-headers");
    expect(Object.keys(hooks).sort()).toEqual(ENG_EVENTS);
    expect(hooks.PreToolUse![0]!.matcher).toBe("Agent|Bash");
    expect(hooks.PostToolUse![0]!.matcher).toBe("Agent");
    for (const event of ["SessionStart", "SubagentStart", "SubagentStop"]) expect(hooks[event]![0]!.matcher).toBeUndefined();
    for (const groups of Object.values(hooks)) {
      expect(groups).toHaveLength(1);
      expect(groups[0]!.hooks).toHaveLength(1);
      const handler = groups[0]!.hooks[0]!;
      expect(Object.keys(handler).sort()).toEqual(["command", "timeout", "type"]);
      expect(handler.type).toBe("command");
      expect(handler.timeout).toBe(10);
      expect(handler.command).toContain("--harness claude");
      expect(handler.command).toContain("HOOK_URL=http://127.0.0.1:9999 ");
    }
  });

  test("each command carries the helper and the env-headers assignments, shell-quoted", async () => {
    const helper = "/opt/eng tools/it's-headers --json";
    const hooks = await engHooks(helper);
    for (const groups of Object.values(hooks)) {
      const command = groups[0]!.hooks[0]!.command!;
      expect(command).toContain(`HOOK_HEADERS_HELPER=${quoted(helper)} `);
      expect(command).toContain(`HOOK_SHIM_ENV_HEADERS='${ENG_ENV}' `);
      expect(command).not.toContain("HOOK_SHIM_ENV_HEADERS=ENG");
    }
  });

  test("--env-headers overrides the default mapping of the eng set", async () => {
    const r = await install(["claude", "--hook-set", "eng", "--url", "http://127.0.0.1:9999", "--headers-helper", "h", "--env-headers", "ENG_PROJECT=team"]);
    const command = (JSON.parse(r.stdout) as { hooks: Record<string, Group[]> }).hooks.SessionStart![0]!.hooks[0]!.command!;
    expect(command).toContain("HOOK_SHIM_ENV_HEADERS='ENG_PROJECT=team' ");
  });

  test("refusals: a missing helper, a missing url, the curl shim, a socket, an unknown set and an empty helper each exit 1 with an install message", async () => {
    const url = ["--url", "http://127.0.0.1:9999"];
    const cases: [string[], string][] = [
      [["claude", "--hook-set", "eng", ...url], "--headers-helper"],
      [["claude", "--hook-set", "eng", "--headers-helper", "h"], "--url"],
      [["claude", "--hook-set", "eng", ...url, "--headers-helper", "h", "--shim", "curl"], "--shim curl"],
      [["claude", "--hook-set", "eng", ...url, "--headers-helper", "h", "--socket", "/tmp/x.sock"], "--socket"],
      [["claude", "--hook-set", "nope", ...url], "--hook-set"],
      [["claude", "--hook-set", "eng", ...url, "--headers-helper", ""], "--headers-helper"],
    ];
    for (const [args, named] of cases) {
      const r = await install(args);
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toStartWith("install: ");
      expect(r.stderr).toContain(named);
    }
  });

  test("--hook-set all prints the same block as the default", async () => {
    const home = await tempDir();
    const plain = await install(["claude", "--url", "http://127.0.0.1:9999"], { [EnvVar.Home]: home });
    const all = await install(["claude", "--hook-set", "all", "--url", "http://127.0.0.1:9999"], { [EnvVar.Home]: home });
    expect(plain.code).toBe(0);
    expect(all.stdout).toBe(plain.stdout);
  });

  test("full flow: the printed PreToolUse command denies an opus Agent call for role lead, and SessionStart answers {} when the server is down", async () => {
    const service = await new FakePolicyService().start();
    services.push(service);
    service.documents.set(HELPER_UID, policyDoc());
    const srv = await startServer({ ...PROXY, ...service.authentik.env(), [EnvVar.PolicyUrl]: service.url });
    started.push(srv);

    const work = await tempDir();
    const helper = join(work, "eng-headers");
    await writeFile(helper, `#!/bin/sh\necho '${HELPER_STDOUT}'\n`);
    await chmod(helper, 0o755);
    const cache = join(work, "cache");

    const hooks = await engHooks(helper, srv.base);
    const pre = hooks.PreToolUse![0]!.hooks[0]!.command!;
    const payload = variant(fixture("claude", "PreToolUse", "agent"), {}, "eng-install-1") as Record<string, any>;
    payload.tool_input = { ...payload.tool_input, model: "opus", subagent_type: "reader" };
    const env = { ...nonHookEnv(), ENG_PROJECT: "p1", ENG_AGENT_ROLE: "lead", HOOK_HEADERS_CACHE_DIR: cache };
    const denied = await runShim(pre, payload, env);
    expect(denied.code).toBe(0);
    const out = JSON.parse(denied.stdout) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain("Fix:");
    const resolve = service.requests.find((r) => r.path.endsWith("resolve"));
    expect(resolve?.body.principal.uid).toBe(HELPER_UID);
    expect(resolve?.body.role).toBe("lead");
    expect(resolve?.body.project).toBe("p1");

    const closed = await closedUrl();
    const down = (await engHooks(helper, closed)).SessionStart![0]!.hooks[0]!.command!;
    const startedAt = performance.now();
    const answer = await runShim(down, variant(fixture("claude", "SessionStart"), {}, "eng-install-2"), { ...nonHookEnv(), HOOK_HEADERS_CACHE_DIR: cache });
    expect(performance.now() - startedAt).toBeLessThan(SESSION_START_BUDGET_MS);
    expect(JSON.parse(answer.stdout)).toEqual({});
  });

  test("refusals: a flag value that is missing, blank or starts with --, a bad --env-headers, and eng-only flags on another target", async () => {
    const url = ["--url", "http://127.0.0.1:9999"];
    const cases: [string[], string][] = [
      [["claude", "--hook-set", "eng", ...url, "--headers-helper", "--shim", "curl"], "--headers-helper needs a value"],
      [["claude", "--hook-set", "eng", ...url, "--headers-helper", "   "], "--headers-helper needs a value"],
      [["claude", "--shim-dir"], "--shim-dir needs a value"],
      [["claude", "--hook-set", "eng", ...url, "--headers-helper", "h", "--env-headers", "bad"], "--env-headers must be"],
      [["claude", "--hook-set", "eng", ...url, "--headers-helper", "h", "--env-headers", "ENG_PROJECT=Team"], "--env-headers must be"],
      [["codex", "--hook-set", "eng", ...url, "--headers-helper", "h"], "--hook-set is only for the claude target"],
      [["codex", "--hook-set", "all"], "--hook-set is only for the claude target"],
      [["codex", "--headers-helper", "h"], "--headers-helper is only for the claude target"],
      [["service", "--env-headers", "ENG_PROJECT=project"], "--env-headers is only for the claude target"],
    ];
    for (const [args, named] of cases) {
      const r = await install(args);
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toStartWith("install: ");
      expect(r.stderr).toContain(named);
    }
  });

  test("unknown options, --flag=value style and repeated flags are refused, and a repeated ENV name in --env-headers is refused", async () => {
    const url = ["--url", "http://127.0.0.1:9999"];
    const eng = ["claude", "--hook-set", "eng", ...url, "--headers-helper", "h"];
    const cases: [string[], string][] = [
      [["claude", "--hook-set=eng", ...url, "--headers-helper", "h"], "unknown option --hook-set=eng"],
      [["claude", "--bogus", "--url", "http://127.0.0.1:9999"], "unknown option --bogus"],
      [["claude", "--url=http://127.0.0.1:9999"], "unknown option --url=http://127.0.0.1:9999"],
      [[...eng, "--hook-set", "all"], "--hook-set given twice"],
      [[...eng, "--headers-helper", "h2"], "--headers-helper given twice"],
      [[...eng, "--url", "http://127.0.0.1:9998"], "--url given twice"],
      [[...eng, "--env-headers", "ENG_PROJECT=a", "--env-headers", "ENG_PROJECT=b"], "--env-headers given twice"],
      [[...eng, "--env-headers", "ENG_PROJECT=a,ENG_AGENT_ROLE=r,ENG_PROJECT=b"], "--env-headers names an ENV variable twice"],
    ];
    for (const [args, named] of cases) {
      const r = await install(args);
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toStartWith("install: ");
      expect(r.stderr).toContain(named);
    }
  });

  test("a path with a space and a single quote is one shell word that sh echoes back exactly", () => {
    const path = "/opt/eng tools/it's bun";
    const word = shellWord(path);
    const out = Bun.spawnSync(["sh", "-c", `printf '%s\\n' ${word}`]).stdout.toString();
    expect(out).toBe(`${path}\n`);
    expect(Bun.spawnSync(["sh", "-c", `printf %s ${word}`]).stdout.toString()).toBe(path);
  });

  test("the printed block, run with HOME set to a made-up user and no XDG variables, has no @ outside the url, shim and bun words and no HOME path", async () => {
    const env = Object.fromEntries(Object.entries(processEnv()).filter(([k, v]) => v !== undefined && !k.startsWith(XDG_PREFIX)) as [string, string][]);
    const proc = Bun.spawn([process.execPath, join(repo, "scripts/install.ts"), "claude", "--hook-set", "eng", "--url", TEST_URL, "--headers-helper", "h"], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...env, [EnvVar.Home]: PROBE_HOME },
    });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(stdout).toContain("HOOK_HEADERS_HELPER='h' ");
    const text = stdout.replaceAll(TEST_URL, "").replaceAll(shimPath, "").replaceAll(process.execPath, "");
    expect(text).not.toContain("@");
    expect(text).not.toContain(PROBE_HOME);
  });

  test("a URL with shell metacharacters is quoted: the printed PreToolUse command runs only the shim and creates no file", async () => {
    const work = await tempDir();
    const pwn = join(work, PWN_FILE);
    const closed = await closedUrl();
    const helper = await writeHelper(work, "eng-headers", `echo '${HELPER_STDOUT}'`);
    const hostile = `${closed}/?a=1&b=$(id);touch ${pwn}`;
    const pre = (await engHooks(helper, hostile)).PreToolUse![0]!.hooks[0]!.command!;
    const r = await runShim(pre, variant(fixture("claude", "PreToolUse", "agent"), {}, "eng-install-3"), { ...nonHookEnv(), HOOK_HEADERS_CACHE_DIR: join(work, "cache") });
    expect(r.code).toBe(0);
    expect(await Bun.file(pwn).exists()).toBe(false);
  });

  test("a helper string with quotes, substitutions, backticks and a space is printed as one word, and a quoted script path with a space runs", async () => {
    const work = await tempDir();
    const closed = await closedUrl();
    const sub = join(work, SUB_FILE);
    const tick = join(work, TICK_FILE);
    const hostile = `it's $(touch ${sub}) \`touch ${tick}\` tail`;
    const printed = (await engHooks(hostile, closed)).SessionStart![0]!.hooks[0]!.command!;
    expect(printed).toContain(`HOOK_HEADERS_HELPER=${quoted(hostile)} `);
    expect((await shellEnv(printed)).HOOK_HEADERS_HELPER).toBe(hostile);
    expect(await Bun.file(sub).exists()).toBe(false);
    expect(await Bun.file(tick).exists()).toBe(false);

    const marker = join(work, MARKER_FILE);
    const script = await writeHelper(work, "eng helper.sh", `echo ran >> '${marker}'\necho '${HELPER_STDOUT}'`);
    const session = (await engHooks(quoted(script), closed)).SessionStart![0]!.hooks[0]!.command!;
    const r = await runShim(session, variant(fixture("claude", "SessionStart"), {}, "eng-install-4"), { ...nonHookEnv(), HOOK_HEADERS_CACHE_DIR: join(work, "cache") });
    expect(r.code).toBe(0);
    expect(await readFile(marker, "utf8")).toContain("ran");
  });

});

async function writeHelper(dir: string, name: string, body: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

async function shellEnv(command: string): Promise<Record<string, string>> {
  const prefix = command.slice(0, command.lastIndexOf(process.execPath));
  const r = await runShim(`${prefix}env -0`, {}, nonHookEnv());
  expect(r.code).toBe(0);
  return Object.fromEntries(r.stdout.split(ENV_RECORD_SEPARATOR).filter(Boolean).map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
}

function nonHookEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const hookNames = new Set([...hookEnvNames, EnvVar.HookUrl, EnvVar.HeadersHelper, EnvVar.HeadersCacheDir]);
  for (const [k, v] of Object.entries(processEnv())) if (v !== undefined && !hookNames.has(k)) out[k] = v;
  return out;
}

async function runShim(command: string, payload: unknown, env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["sh", "-c", command], {
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}
