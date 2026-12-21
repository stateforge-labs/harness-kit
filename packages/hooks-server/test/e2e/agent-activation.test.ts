import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { packageVersion } from "@stateforge-labs/harness-hooks";
import { buildCli, installSecretToolStub, makeSandbox, type Sandbox } from "./agent-kit.ts";
import { startFakeAuthentik, type FakeAuthentik } from "./fake-authentik.ts";
import { eventually, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { processTree, tcpListenersOf } from "./proc-kit.ts";
import { compileBinary } from "../../scripts/lib/compile-binary.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// G13 contract C8 and C9 (docs/plans/g13-fast-hook-client/contract.md): the agent under socket activation (systemd-socket-activate hands
// it the listening fd exactly as a socket unit does), and the login the agent keeps when the OS starts it. The real CLI and agent, a fake
// Authentik, the real hooks-server behind a recorder.

const NOTICE = "harness-hooks: not logged in; run 'harness-hooks login'";
const MIB = 1024 * 1024;
const ACTIVATE = "systemd-socket-activate";
const ACTIVATE_SCRIPT = 'sock=$1; shift; exec systemd-socket-activate -l "$sock" --fdname=agent "$@"';
const LISTEN_TIMEOUT_MS = 10_000;

const root = join(tmpdir(), `hh-act-${crypto.randomUUID().slice(0, 8)}`);
const binary = join(root, "harness-hooks");
let server: RunningServer;
let front: ReturnType<typeof Bun.serve>;
const seen: { path: string; authorization: string | null; session?: string }[] = [];

beforeAll(async () => {
  if (Bun.which(ACTIVATE) === null) {
    throw new Error(`${ACTIVATE} is required by these tests and was not found on PATH (Debian/Ubuntu: apt-get install systemd; it lives in /usr/bin)`);
  }
  mkdirSync(root, { recursive: true });
  await compileBinary(`bun-${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`, binary, `${packageVersion()}+dev`);
  server = await startServer();
  front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      let session: string | undefined;
      try {
        session = (JSON.parse(text) as { session_id?: string }).session_id;
      } catch {
        session = undefined;
      }
      seen.push({ path: url.pathname, authorization: req.headers.get("authorization"), session });
      return await fetch(`${server.base}${url.pathname}`, { method: req.method, headers: { "content-type": "application/json" }, body: text });
    },
  });
}, 120_000);
afterAll(async () => {
  await server?.stop();
  await front?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

interface Rig {
  box: Sandbox;
  fake: FakeAuthentik;
}

const rigs: Rig[] = [];
const procs: Array<{ kill(): void }> = [];
afterEach(async () => {
  seen.length = 0;
  for (const p of procs.splice(0)) p.kill();
  for (const r of rigs.splice(0)) {
    await r.box.cleanup();
    await r.fake.stop();
  }
});

async function stopAgent(box: Sandbox): Promise<void> {
  await box.ask({ op: "stop" }).catch(() => undefined);
  await eventually(async () => ((await box.agentUp()) ? undefined : true));
}

/** A private machine; `login` stores a login (and stops the agent that the login command started). */
async function rig(options: { env?: Record<string, string>; login?: boolean } = {}): Promise<Rig> {
  const fake = startFakeAuthentik();
  const box = await makeSandbox(fake, { HOOK_URL: front.url.origin, ...options.env });
  const r: Rig = { box, fake };
  rigs.push(r);
  if (options.login !== false) {
    expect((await box.cli(["login", "--no-browser"])).code).toBe(0);
    await stopAgent(box);
  }
  return r;
}

const payload = (session: string) => variant(fixture("claude", "PreToolUse"), {}, session);
/** One hook through the agent's socket (op `hook`): the agent's own reply. */
const hookPost = (r: Rig, session: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
  r.box.ask({ op: "hook", harness: "claude", body: JSON.stringify(payload(session)), ...extra });
/** One hook through the compiled binary, as Claude Code runs it: the answer it prints. */
async function viaBinary(r: Rig, session: string, env: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const proc = Bun.spawn([binary, "hook", "claude"], { env: { ...r.box.env, ...env }, stdin: new TextEncoder().encode(JSON.stringify(payload(session))), stdout: "pipe", stderr: "ignore" });
  return JSON.parse(await new Response(proc.stdout).text()) as Record<string, unknown>;
}
const loginNeededPath = (r: Rig) => join(r.box.root, "state", "harness-hooks", "login-needed");

interface Activated {
  proc: ReturnType<typeof Bun.spawn>;
  stderr: () => string;
  exited: Promise<number>;
}

/** systemd-socket-activate starts the program with an empty environment; `-E NAME` passes a variable it has itself. */
const passEnv = (env: Record<string, string>): string[] => Object.keys(env).flatMap((name) => ["-E", name]);

/** What a socket unit does: listens on the agent socket, and starts the program on the first connection. */
async function activator(r: Rig, program: string[], options: { mode?: number } = {}): Promise<Activated> {
  mkdirSync(r.box.socketDir, { recursive: true, mode: 0o700 });
  chmodSync(r.box.socketDir, 0o700);
  const proc = Bun.spawn(["sh", "-c", ACTIVATE_SCRIPT, "sh", r.box.socket, ...passEnv(r.box.env), ...program], { env: r.box.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  procs.push(proc);
  let text = "";
  const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  };
  void pump(proc.stderr as ReadableStream<Uint8Array>);
  void pump(proc.stdout as ReadableStream<Uint8Array>);
  await eventually(async () => ((text.match(/Listening on/g) ?? []).length >= 1 ? true : undefined), LISTEN_TIMEOUT_MS);
  // The tool ignores the umask; a unit's SocketMode=0600 is a chmod too.
  chmodSync(r.box.socket, options.mode ?? 0o600);
  return { proc, stderr: () => text, exited: proc.exited };
}

const bundleProgram = async (): Promise<string[]> => [process.execPath, await buildCli(), "agent"];

/** Stops the unit's leftovers the way a socket unit would keep them: the stale socket path stays until it is replaced. */
function dropStaleSocket(r: Rig): void {
  rmSync(r.box.socket, { force: true });
}

describe("the agent under socket activation (C8)", () => {
  test.each(["binary", "bundle"] as const)("%s: the op socket answers on the inherited fd; guards hold; idle exit leaves the socket; the next connection starts it again; no TCP port is opened", async (kind) => {
    const r = await rig({ env: { HOOK_AGENT_IDLE_S: "1" } });
    const program = kind === "binary" ? [binary, "agent"] : await bundleProgram();
    const first = await activator(r, program);
    // The first connection starts the program; the agent serves its inherited op socket.
    const status = await r.box.ask({ op: "status" });
    expect(status.ok).toBe(true);
    expect(status.user).toBe("alice");
    // a hook through the inherited socket reaches the real server with the agent's token
    const ok = await hookPost(r, "act-1");
    expect(ok).toMatchObject({ ok: true, status: 200 });
    expect(seen.map((x) => x.path)).toEqual(["/hook/claude"]);
    expect(seen[0]!.authorization).toBe(`Bearer ${r.fake.issued.access.at(-1)}`);
    // the agent opens no TCP port of its own (ADR 0008): of its sockets none is a TCP listener
    expect(tcpListenersOf(processTree(first.proc.pid))).toEqual([]);

    // No lock is taken, and the path is the service manager's: it is still there after the agent has exited on idle.
    await expect(stat(join(r.box.socketDir, "listen.lock"))).rejects.toBeDefined();
    expect(await first.exited).toBe(0);
    expect(lstatSync(r.box.socket).isSocket()).toBe(true);
    await expect(r.box.ask({ op: "status" })).rejects.toBeDefined();

    // The next connection starts the program again (here a new activator on the same names; a socket unit keeps the socket itself).
    dropStaleSocket(r);
    const second = await activator(r, program);
    const t0 = performance.now();
    const cold = await hookPost(r, "act-2");
    const coldMs = performance.now() - t0;
    expect(cold).toMatchObject({ ok: true, status: 200 });
    console.log(`cold hook after idle exit (${kind}, started by the connection): ${coldMs.toFixed(0)} ms, waited ${String(cold.waited_ms ?? 0)} ms for the login`);
    await r.box.ask({ op: "stop" });
    expect(await second.exited).toBe(0);
  }, 60_000);

  test("an inherited op socket with the wrong mode is not served: the agent exits with the reason", async () => {
    const r = await rig();
    const act = await activator(r, [binary, "agent"], { mode: 0o644 });
    await r.box.ask({ op: "status" }).catch(() => undefined);
    expect(await act.exited).toBe(1);
    expect(act.stderr()).toContain("the inherited agent socket is not served");
    expect(act.stderr()).toContain("mode 600");
  });

  test("LISTEN_PID of another process: the fds are ignored and the agent listens on its own socket", async () => {
    const r = await rig();
    const agent = await r.box.startCli(["agent"], { env: { LISTEN_PID: "1", LISTEN_FDS: "1", LISTEN_FDNAMES: "agent" } });
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    expect(await hookPost(r, "act-pid")).toMatchObject({ ok: true, status: 200 });
    await r.box.ask({ op: "stop" });
    expect((await agent.result()).code).toBe(0);
    // Its own socket is removed on exit, as before.
    await expect(stat(r.box.socket)).rejects.toBeDefined();
  });
});

// The agent removes its socket only when it can prove the socket is its own, and does it while the socket still answers (so, once it stops answering, the
// path is free and this process never touches it again). The proof is the token it wrote beside the socket while it held the listen lock (agent.owner;
// every agent that replaces the socket overwrites it) AND the inode. Never the inode alone: ext4 gives a freed inode number to the next socket every
// time (measured: 50 of 50 tries), so an agent that was still exiting removed the socket that the next agent, or systemd-socket-activate, had just bound
// at the same path (CI pipelines 40242 and 40258: ENOENT right after "Listening on"; an agent that never answered).
describe("an exiting agent never removes a socket that is not its own", () => {
  const OWNER = "agent.owner";
  const waitGone = (r: Rig) => eventually(async () => ((await r.box.agentUp()) ? undefined : true));
  const FOREIGN = "the-token-of-the-agent-that-replaced-this-socket";

  test("the agent writes its token beside the socket (0600) and removes both on a normal exit", async () => {
    const r = await rig();
    const agent = await r.box.startCli(["agent"]);
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    const owner = join(r.box.socketDir, OWNER);
    expect((await stat(owner)).mode & 0o777).toBe(0o600);
    expect((await readFile(owner, "utf8")).trim()).toMatch(/^[0-9a-f]{32}$/);
    await r.box.ask({ op: "stop" });
    expect((await agent.result()).code).toBe(0);
    await expect(stat(r.box.socket)).rejects.toBeDefined();
    await expect(stat(owner)).rejects.toBeDefined();
  });

  test("a token that is not the agent's own: its socket stays at exit, on any file system (the inode is the same here)", async () => {
    const r = await rig();
    const agent = await r.box.startCli(["agent"], { env: { HOOK_AGENT_PRE_UNLINK_DELAY_MS: "2000" } });
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    expect((await r.box.ask({ op: "stop" })).ok).toBe(true);
    // the agent is on its way out and has not touched the path yet: another agent replaced the socket (its token is the one beside it)
    const owner = join(r.box.socketDir, OWNER);
    await writeFile(owner, `${FOREIGN}\n`, { mode: 0o600 });
    expect((await agent.result()).code).toBe(0);
    expect(lstatSync(r.box.socket).isSocket()).toBe(true);
    expect((await readFile(owner, "utf8")).trim()).toBe(FOREIGN);
  }, 60_000);

  test("a socket that someone else binds at the path once the agent stopped answering is still there when the agent has exited, six times over (on a disk-backed TMPDIR the new socket often gets the agent's inode)", async () => {
    const r = await rig();
    let sameInode = 0;
    for (let round = 0; round < 6; round++) {
      const agent = await r.box.startCli(["agent"], { env: { HOOK_AGENT_AFTER_STOP_DELAY_MS: "600" } });
      await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
      const before = lstatSync(r.box.socket).ino;
      await r.box.ask({ op: "stop" });
      await waitGone(r);
      // what systemd-socket-activate does in activator(), and what the next agent does: bind the path that is free now
      const other = Bun.listen({ unix: r.box.socket, socket: { open() {}, data() {}, close() {}, error() {} } });
      try {
        const bound = lstatSync(r.box.socket).ino;
        if (bound === before) sameInode++;
        expect((await agent.result()).code).toBe(0);
        expect({ round, isSocket: lstatSync(r.box.socket).isSocket(), same: lstatSync(r.box.socket).ino === bound }).toEqual({ round, isSocket: true, same: true });
      } finally {
        other.stop(true);
        rmSync(r.box.socket, { force: true });
      }
    }
    console.log(`the new socket got the agent's inode in ${sameInode} of 6 rounds`);
  }, 120_000);

  test("the next agent starts at once after a stop and is not disturbed by the one that exits", async () => {
    const r = await rig();
    const first = await r.box.startCli(["agent"], { env: { HOOK_AGENT_AFTER_STOP_DELAY_MS: "1500" } });
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    await r.box.ask({ op: "stop" });
    await waitGone(r);
    const second = await r.box.startCli(["agent"]);
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    expect((await first.result()).code).toBe(0);
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    await r.box.ask({ op: "stop" });
    expect((await second.result()).code).toBe(0);
    await expect(stat(r.box.socket)).rejects.toBeDefined();
  }, 60_000);
});

describe("the agent's login when the OS starts it (C9)", () => {
  const stateFile = async (r: Rig): Promise<{ reason: string; mode: number } | undefined> => {
    const path = loginNeededPath(r);
    const text = await readFile(path, "utf8").catch(() => undefined);
    if (text === undefined) return undefined;
    expect(text).toMatch(/^[a-z_]+ \d{4}-\d\d-\d\dT[\d:.]+Z\n$/);
    return { reason: text.split(" ")[0]!, mode: (await stat(path)).mode & 0o777 };
  };

  /** Starts the agent (the compiled binary) and returns the time its process started, as `performance.now()`. */
  async function startAgent(r: Rig): Promise<number> {
    const t0 = performance.now();
    const proc = Bun.spawn([binary, "agent"], { env: r.box.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    procs.push(proc);
    let output = "";
    const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
    };
    void pump(proc.stdout as ReadableStream<Uint8Array>);
    void pump(proc.stderr as ReadableStream<Uint8Array>);
    // Connect only: a `status` request would wait for the refresh that this test wants to leave running.
    try {
      await eventually(async () => {
        const up = await Bun.connect({ unix: r.box.socket, socket: { data() {}, open(c) { c.end(); }, close() {}, error() {} } }).then(() => true, () => false);
        return up ? true : undefined;
      }, 10_000);
    } catch (error) {
      const socket = await lstat(r.box.socket).then((st) => `exists, ino ${st.ino}`, () => "missing");
      throw new Error(`the agent did not listen in 10 s: exit code ${proc.exitCode ?? "none (still running)"}, signal ${proc.signalCode ?? "none"}, socket ${socket}, output ${JSON.stringify(output)}`, { cause: error });
    }
    return t0;
  }

  test("a slow token endpoint (700 ms): the first hook waits for the login inside the start window and is forwarded with the token", async () => {
    const r = await rig();
    r.fake.refreshDelayMs = 700;
    const t0 = await startAgent(r);
    const reply = await hookPost(r, "slow-1");
    const ms = performance.now() - t0;
    expect(reply).toMatchObject({ ok: true, status: 200 });
    expect(reply.waited_ms as number).toBeGreaterThan(300);
    expect(ms).toBeLessThan(1000);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.authorization).toBe(`Bearer ${r.fake.issued.access.at(-1)}`);
    expect(await stateFile(r)).toBeUndefined();
  });

  test("a token endpoint slower than the 1000 ms start window (1500 ms): the first hook is answered 'warming' at the end of the window, no notice, and the next one is forwarded with the token", async () => {
    const r = await rig();
    r.fake.refreshDelayMs = 1500;
    const t0 = await startAgent(r);
    const reply = await hookPost(r, "slow-2");
    const ms = performance.now() - t0;
    // the window counts from the agent's process start: the answer comes at its end, not before and not later
    expect(reply).toMatchObject({ ok: false, reason: "warming" });
    expect(ms).toBeGreaterThan(900);
    expect(ms).toBeLessThan(1200);
    expect(reply.waited_ms as number).toBeLessThanOrEqual(1000);
    expect(seen).toHaveLength(0);
    expect(await stateFile(r)).toBeUndefined();
    await eventually(async () => (r.fake.grants("refresh_token").length === 1 && (await r.box.ask({ op: "token" })).ok === true ? true : undefined));
    expect(await hookPost(r, "slow-2")).toMatchObject({ ok: true, status: 200 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.authorization).toBe(`Bearer ${r.fake.issued.access.at(-1)}`);
  }, 30_000);

  test("a hook that arrives inside the window, 400 ms after the start, waits only until the window ends (not another 110 ms, not a full second)", async () => {
    const r = await rig();
    r.fake.refreshDelayMs = 4000;
    const t0 = await startAgent(r);
    await Bun.sleep(Math.max(0, 400 - (performance.now() - t0)));
    const reply = await hookPost(r, "win-1");
    const ms = performance.now() - t0;
    expect(reply).toMatchObject({ ok: false, reason: "warming" });
    expect(ms).toBeGreaterThan(950);
    expect(ms).toBeLessThan(1200);
    expect(reply.waited_ms as number).toBeLessThan(700);
    expect(seen).toHaveLength(0);
  }, 30_000);

  test("a hook that arrives after the window while the refresh still runs keeps the 110 ms wait", async () => {
    const r = await rig();
    r.fake.refreshDelayMs = 5000;
    const t0 = await startAgent(r);
    await Bun.sleep(Math.max(0, 1150 - (performance.now() - t0)));
    const t1 = performance.now();
    const reply = await hookPost(r, "late-1");
    const ms = performance.now() - t1;
    expect(reply).toMatchObject({ ok: false, reason: "warming" });
    expect(reply.waited_ms as number).toBeGreaterThanOrEqual(100);
    expect(reply.waited_ms as number).toBeLessThan(200);
    expect(ms).toBeLessThan(250);
    expect(seen).toHaveLength(0);
  }, 30_000);

  test("a hook that arrives just before the end of the window still gets the 110 ms wait, not the few ms that are left of the window", async () => {
    const r = await rig();
    r.fake.refreshDelayMs = 5000;
    const t0 = await startAgent(r);
    await Bun.sleep(Math.max(0, 960 - (performance.now() - t0)));
    const reply = await hookPost(r, "edge-1");
    expect(reply).toMatchObject({ ok: false, reason: "warming" });
    expect(reply.waited_ms as number).toBeGreaterThanOrEqual(100);
    expect(reply.waited_ms as number).toBeLessThan(220);
    expect(seen).toHaveLength(0);
  }, 30_000);

  // The fail-open wait is min(window end, half the hook timeout): the post and the answer still have to fit in the timeout.
  for (const [timeoutMs, wantMs] of [[1200, 600], [100, 50]] as const) {
    test(`HOOK_SHIM_TIMEOUT_MS=${timeoutMs}: a fail-open hook in the window waits about ${wantMs} ms (half the timeout), then answers warming`, async () => {
      const r = await rig({ env: { HOOK_SHIM_TIMEOUT_MS: String(timeoutMs) } });
      r.fake.refreshDelayMs = 4000;
      await startAgent(r);
      const reply = await hookPost(r, `cap-${timeoutMs}`);
      expect(reply).toMatchObject({ ok: false, reason: "warming" });
      expect(reply.waited_ms as number).toBeGreaterThanOrEqual(wantMs - 15);
      expect(reply.waited_ms as number).toBeLessThanOrEqual(wantMs + 120);
      expect(seen).toHaveLength(0);
    }, 30_000);
  }

  test("a hook that finds no refresh running reports no wait", async () => {
    const r = await rig();
    await startAgent(r);
    await eventually(async () => (r.fake.grants("refresh_token").length === 1 && (await r.box.ask({ op: "token" })).ok === true ? true : undefined));
    const reply = await hookPost(r, "nowait-1");
    expect(reply).toMatchObject({ ok: true, status: 200 });
    expect(reply.waited_ms).toBeUndefined();
  });

  test("a hook through the binary with a token endpoint over 1 s: {} at the end of the window, with no notice and no deny", async () => {
    const r = await rig();
    r.fake.refreshDelayMs = 1500;
    const t0 = await startAgent(r);
    const answer = await viaBinary(r, "bin-slow", { HOOK_TEST_SEAMS: "1" });
    const ms = performance.now() - t0;
    expect(answer).toEqual({});
    expect(ms).toBeLessThan(1300);
    expect(seen).toHaveLength(0);
  }, 30_000);

  test("the reported wait is only believed as an integer within 0..the hook timeout: anything else is ignored", async () => {
    const r = await rig();
    mkdirSync(r.box.socketDir, { recursive: true, mode: 0o700 });
    chmodSync(r.box.socketDir, 0o700);
    let waitedField: unknown;
    // a stand-in for the agent socket only (the binary's parsing of a reply is under test, not the agent)
    const listener = Bun.listen({
      unix: r.box.socket,
      socket: {
        data(socket) {
          socket.write(`${JSON.stringify({ ok: true, status: 200, body: "{}", ...(waitedField === undefined ? {} : { waited_ms: waitedField }) })}\n`);
          socket.end();
        },
      },
    });
    try {
      const reported = async (value: unknown): Promise<string> => {
        waitedField = value;
        const proc = Bun.spawn([binary, "hook", "claude", "PreToolUse"], { env: { ...r.box.env, HOOK_TEST_SEAMS: "1", HOOK_REPORT_LOGIN_WAIT: "1", HOOK_SHIM_TIMEOUT_MS: "5000" }, stdin: new TextEncoder().encode(JSON.stringify(payload("wait-field"))), stdout: "pipe", stderr: "pipe" });
        const [, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        await proc.exited;
        return /login wait (\S+) ms/.exec(err)?.[1] ?? "none";
      };
      expect(await reported(250)).toBe("250");
      expect(await reported(0)).toBe("0");
      expect(await reported(5000)).toBe("5000");
      for (const bad of [5001, 1e12, -1, 1.5, "250", null, true, [250], { n: 250 }]) expect([bad, await reported(bad)]).toEqual([bad, "0"]);
      expect(await reported(undefined)).toBe("0");
    } finally {
      listener.stop(true);
    }
  }, 60_000);

  test("fail closed: a first hook that arrives in the window waits for the token past 1 s (up to the hook timeout) and is forwarded, not denied", async () => {
    const r = await rig({ env: { HOOK_SHIM_FAIL: "closed", HOOK_SHIM_DENY_REASON: "closed for test" } });
    r.fake.refreshDelayMs = 1500;
    const t0 = await startAgent(r);
    const reply = await hookPost(r, "fc-1", { failClosed: true });
    const ms = performance.now() - t0;
    expect(reply).toMatchObject({ ok: true, status: 200 });
    expect(ms).toBeGreaterThan(1300);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.authorization).toBe(`Bearer ${r.fake.issued.access.at(-1)}`);
  }, 30_000);

  test("fail closed: a refresh that outlasts the hook timeout ends in the deny answer", async () => {
    const r = await rig({ env: { HOOK_SHIM_FAIL: "closed", HOOK_SHIM_DENY_REASON: "closed for test", HOOK_SHIM_TIMEOUT_MS: "900" } });
    r.fake.refreshDelayMs = 4000;
    await startAgent(r);
    const t0 = performance.now();
    const answer = await viaBinary(r, "fc-2");
    const waited = performance.now() - t0;
    expect(JSON.stringify(answer)).toContain("closed for test");
    expect(waited).toBeGreaterThan(800);
    expect(waited).toBeLessThan(2500);
    expect(seen).toHaveLength(0);
  }, 30_000);

  test("the refresh token is refused: the state is written (0600), the answer is definitive, the notice shows once per session, a login removes it", async () => {
    const r = await rig();
    r.fake.killRefreshTokens();
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    await eventually(async () => ((await stateFile(r)) === undefined ? undefined : true));
    expect(await stateFile(r)).toEqual({ reason: "refresh_refused", mode: 0o600 });
    expect(await r.box.ask({ op: "hook", harness: "claude", body: JSON.stringify(payload("ref-0")) })).toEqual({ ok: false, reason: "refresh_failed", definitive: true });
    const call = (session: string) => viaBinary(r, session);
    expect(await call("ref-1")).toEqual({ systemMessage: NOTICE });
    expect(await call("ref-1")).toEqual({});
    expect(await call("ref-2")).toEqual({ systemMessage: NOTICE });
    expect(seen).toHaveLength(0);
    const status = await r.box.cli(["status"]);
    expect(status.code).toBe(1);
    expect(status.stderr).toMatch(/login needed: refresh_refused since \S+; run 'harness-hooks login'/);

    expect((await r.box.cli(["login", "--no-browser"])).code).toBe(0);
    expect(await stateFile(r)).toBeUndefined();
    expect((await r.box.cli(["status"])).stderr).not.toContain("login needed");
    expect(await hookPost(r, "ref-3")).toMatchObject({ ok: true, status: 200 });
    expect(seen).toHaveLength(1);
  });

  test("no stored login: not_logged_in with definitive, the state says so, and a login removes it", async () => {
    const r = await rig({ login: false });
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    // nothing is recorded by the start-up; the first ask for a login does
    await eventually(async () => ((await r.box.ask({ op: "status" }).catch(() => undefined)) === undefined ? undefined : true));
    await eventually(async () => ((await stateFile(r)) === undefined ? undefined : true));
    expect(await stateFile(r)).toEqual({ reason: "not_logged_in", mode: 0o600 });
    expect(await r.box.ask({ op: "hook", harness: "claude", body: JSON.stringify(payload("nl-1")) })).toEqual({ ok: false, reason: "not_logged_in", definitive: true });
    expect((await r.box.cli(["login", "--no-browser"])).code).toBe(0);
    expect(await stateFile(r)).toBeUndefined();
  });

  test("a keyring that cannot be read and no file: keyring_unavailable (status says so); with the file the login works", async () => {
    const r = await rig({ login: false });
    const stub = await installSecretToolStub(r.box.root);
    const env = { ...stub.env, HOOK_TOKEN_STORE: undefined, FAKE_KEYRING_BROKEN: "all" };
    const agent = await r.box.startCli(["agent"], { env });
    void agent.result();
    // the state is written when something asks for a login (the start-up refresh alone says nothing)
    await eventually(async () => ((await r.box.ask({ op: "status" }).catch(() => undefined)) === undefined ? undefined : true));
    await eventually(async () => ((await stateFile(r)) === undefined ? undefined : true));
    expect(await stateFile(r)).toEqual({ reason: "keyring_unavailable", mode: 0o600 });
    expect(await r.box.ask({ op: "hook", harness: "claude", body: JSON.stringify(payload("kr-1")) })).toEqual({ ok: false, reason: "not_logged_in", definitive: true });
    expect((await r.box.cli(["status"], { env })).stderr).toContain("login needed: keyring_unavailable");
    await stopAgent(r.box);

    // The same broken keyring with a 0600 file: the file is used.
    expect((await r.box.cli(["login", "--no-browser"], { env: { ...stub.env, HOOK_TOKEN_STORE: "file" } })).code).toBe(0);
    await stopAgent(r.box);
    const again = await r.box.startCli(["agent"], { env });
    void again.result();
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    expect((await r.box.ask({ op: "token" })).ok).toBe(true);
    expect(await stateFile(r)).toBeUndefined();
  });

  test("the binary at SessionStart shows the notice once per session when the agent needs a login", async () => {
    const r = await rig();
    r.fake.killRefreshTokens();
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    await eventually(async () => ((await stateFile(r)) === undefined ? undefined : true));
    const run = async (session: string): Promise<Record<string, unknown>> => {
      const proc = Bun.spawn([binary, "hook", "claude", "SessionStart"], { env: r.box.env, stdin: new TextEncoder().encode(JSON.stringify(variant(fixture("claude", "SessionStart"), {}, session))), stdout: "pipe", stderr: "ignore" });
      return JSON.parse(await new Response(proc.stdout).text()) as Record<string, unknown>;
    };
    expect(await run("bin-1")).toEqual({ systemMessage: NOTICE });
    expect(await run("bin-1")).toEqual({});
    expect(await run("bin-2")).toEqual({ systemMessage: NOTICE });
  });
});

// G13 review M1: under socket activation a connect always succeeds (and starts the service again), so stopping the agent must wait for
// the process to exit, not for the socket to stop answering. Before the fix `logout` and `agent-stop` waited the full 30 s per round.
describe("stopping the agent under socket activation (M1)", () => {
  const STOP_BUDGET_MS = 8_000;
  /** The socket stays open after the agent exits, as a socket unit keeps it: a background `sleep` inherits the listening fds and outlives the agent. */
  const holder = (): string[] => ["sh", "-c", 'sleep 25 & exec "$@"', "sh", binary, "agent"];

  const timed = async <T>(work: Promise<T>): Promise<{ value: T; ms: number }> => {
    const t0 = performance.now();
    const value = await work;
    return { value, ms: performance.now() - t0 };
  };
  const pidOf = async (r: Rig): Promise<number> => {
    const reply = await r.box.ask({ op: "stop" });
    expect(typeof reply.pid).toBe("number");
    return reply.pid as number;
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("the stop reply names the agent's pid, and that process exits", async () => {
    const r = await rig();
    await activator(r, holder());
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    const pid = await pidOf(r);
    await eventually(async () => (alive(pid) ? undefined : true));
  }, 60_000);

  test("harness-hooks logout returns in seconds while the socket still accepts connections", async () => {
    const r = await rig();
    await activator(r, holder());
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    const { value, ms } = await timed(r.box.cli(["logout"]));
    expect(value.code).toBe(0);
    expect(ms).toBeLessThan(STOP_BUDGET_MS);
    // The login is gone from the store.
    expect(await readFile(join(r.box.configDir, "refresh-token"), "utf8").catch(() => "")).toBe("");
  }, 90_000);

  test("install-helper agent-stop (what install.sh runs after a swap) returns in seconds and the agent has exited", async () => {
    const r = await rig();
    await activator(r, holder());
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    const proc = Bun.spawn([binary, "install-helper", "agent-stop", r.box.socketDir], { env: r.box.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const { ms } = await timed(proc.exited);
    expect(ms).toBeLessThan(STOP_BUDGET_MS);
    // The holder still accepts connections, but nothing serves them: the agent process is gone.
    await expect(r.box.ask({ op: "status" })).rejects.toBeDefined();
  }, 90_000);
});

// The same with a real `systemd --user` socket unit (transient, unique name): the next connection after a stop starts a new agent, and after
// a logout that agent has no refresh token, so it records login-needed and does not resurrect the old login. Skipped where no user manager runs.
// A missing systemctl (ENOENT only) counts as no user manager (the test listing runs where none is installed); Bun.spawnSync throws on it, and any other error is thrown on.
const userManager = (() => {
  try {
    return Bun.spawnSync(["systemctl", "--user", "show-environment"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
})();
if (!userManager) console.log("skipped: the real systemd --user checks of agent-activation.test.ts need a running user manager");

describe.skipIf(!userManager)("stopping the agent under a real systemd --user socket unit (M1)", () => {
  const unit = `hh-m1-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const ctl = (...args: string[]): { code: number; out: string } => {
    const p = Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode ?? 1, out: p.stdout.toString().trim() };
  };
  afterEach(() => {
    if (!unit.startsWith("hh-m1-")) return;
    ctl("stop", `${unit}.socket`, `${unit}.service`);
    ctl("reset-failed", `${unit}.socket`, `${unit}.service`);
  });

  test("logout and the stop op return in seconds; the next connection starts an agent with no login and records login-needed", async () => {
    const r = await rig();
    mkdirSync(r.box.socketDir, { recursive: true, mode: 0o700 });
    const env = Object.entries(r.box.env).flatMap(([k, v]) => [`--setenv=${k}=${v}`]);
    const run = Bun.spawnSync(
      ["systemd-run", "--user", `--unit=${unit}`, `--socket-property=ListenStream=${r.box.socket}`, "--socket-property=SocketMode=0600", "--socket-property=DirectoryMode=0700", "--socket-property=FileDescriptorName=agent", ...env, binary, "agent"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect({ code: run.exitCode, err: run.stderr.toString() }).toMatchObject({ code: 0 });
    expect((await r.box.ask({ op: "status" })).ok).toBe(true);
    expect(ctl("is-active", `${unit}.service`).out).toBe("active");

    const t0 = performance.now();
    const out = await r.box.cli(["logout"]);
    const ms = performance.now() - t0;
    expect(out.code).toBe(0);
    expect(ms).toBeLessThan(STOP_BUDGET);

    expect(await readFile(join(r.box.configDir, "refresh-token"), "utf8").catch(() => "")).toBe("");
    // The socket is still there: the next connection starts a fresh agent, which finds no refresh token.
    const status = await r.box.ask({ op: "status" });
    expect(status).toMatchObject({ ok: false, reason: "not_logged_in" });
    await eventually(async () => ((await readFile(loginNeededPath(r), "utf8").catch(() => "")).startsWith("not_logged_in ") ? true : undefined));
    expect(seen).toHaveLength(0);

    const stopped = await timedStop(r);
    expect(stopped).toBeLessThan(STOP_BUDGET);
    await eventually(async () => (ctl("is-active", `${unit}.service`).out === "active" ? undefined : true));
  }, 120_000);
});

const STOP_BUDGET = 8_000;
async function timedStop(r: Rig): Promise<number> {
  const t0 = performance.now();
  const reply = await r.box.ask({ op: "stop" });
  const pid = reply.pid as number;
  for (let i = 0; i < 2000; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    await Bun.sleep(25);
  }
  return performance.now() - t0;
}

// Warming (C9, ADR 0008): every fail-open hook that arrives in the 1000 ms start window and finds the refresh running waits for it until the
// window ends; SessionStart and the tool events are all the compiled binary now (process start included in the time). All times are end to end.
describe("warming: hooks during the start-up refresh, by token endpoint delay", () => {
  const DELAYS = [0, 30, 150, 340, 640];
  const END_TO_END_MARGIN_MS = 250; // the work outside the wait stays small; the bound leaves room for a loaded host
  const rows: string[] = [];
  afterAll(() => console.log(`WARMING TABLE (delay ms | scenario | hook: end-to-end ms, answer)\n${rows.join("\n")}`));

  interface Outcome {
    name: string;
    ms: number;
    real: boolean;
  }
  async function viaBinaryEvent(r: Rig, event: string, session: string, name: string): Promise<Outcome> {
    const start = performance.now();
    const body = JSON.stringify(variant(fixture("claude", event), {}, session));
    const proc = Bun.spawn([binary, "hook", "claude", event], { env: r.box.env, stdin: new Blob([body]), stdout: "pipe", stderr: "pipe" });
    await new Response(proc.stdout).text();
    await proc.exited;
    return { name, ms: performance.now() - start, real: seen.some((x) => x.session === session) };
  }
  const line = (delay: number, scenario: string, outcomes: Outcome[]): string => `${delay} | ${scenario} | ${outcomes.map((o) => `${o.name}: ${o.ms.toFixed(0)} ms ${o.real ? "real" : "{}"}`).join("; ")}`;

  for (const delay of DELAYS) {
    test(`token endpoint ${delay} ms, (a) SessionStart alone: the real answer, end to end <= delay + ${END_TO_END_MARGIN_MS} ms`, async () => {
      const r = await rig();
      r.fake.refreshDelayMs = delay;
      await activator(r, [binary, "agent"]);
      const out = [await viaBinaryEvent(r, "SessionStart", `wa-${delay}`, "SessionStart")];
      rows.push(line(delay, "a", out));
      expect(out[0]!.real).toBe(true);
      expect(out[0]!.ms).toBeLessThan(delay + END_TO_END_MARGIN_MS);
    });

    test(`token endpoint ${delay} ms, (b) SessionStart plus 3 parallel PreToolUse 0-50 ms after it: every hook gets the real answer, each <= delay + ${END_TO_END_MARGIN_MS} ms`, async () => {
      const r = await rig();
      r.fake.refreshDelayMs = delay;
      await activator(r, [binary, "agent"]);
      const all: Promise<Outcome>[] = [viaBinaryEvent(r, "SessionStart", `wb-${delay}`, "SessionStart")];
      for (const [i, offset] of [0, 25, 50].entries()) all.push(Bun.sleep(offset).then(() => viaBinaryEvent(r, "PreToolUse", `wb-${delay}-${i}`, `PreToolUse#${i}(+${offset})`)));
      const out = await Promise.all(all);
      rows.push(line(delay, "b", out));
      for (const o of out) {
        expect(o.real).toBe(true);
        expect(o.ms).toBeLessThan(delay + END_TO_END_MARGIN_MS + 50);
      }
    });
  }

  test("a token endpoint over the window (1500 ms): every hook of the start answers {} by the end of the window, and the later ones get the real answer", async () => {
    const r = await rig();
    r.fake.refreshDelayMs = 1500;
    const t0 = performance.now();
    await activator(r, [binary, "agent"]);
    const out = await Promise.all([viaBinaryEvent(r, "SessionStart", "wc-0", "SessionStart"), viaBinaryEvent(r, "PreToolUse", "wc-1", "PreToolUse")]);
    const end = performance.now() - t0;
    rows.push(line(1500, "c", out));
    for (const o of out) expect(o.real).toBe(false);
    expect(end).toBeLessThan(1000 + END_TO_END_MARGIN_MS);
    expect(seen).toHaveLength(0);
    await eventually(async () => (r.fake.grants("refresh_token").length >= 1 && (await r.box.ask({ op: "token" })).ok === true ? true : undefined));
    const after = await viaBinaryEvent(r, "PreToolUse", "wc-after", "after");
    expect(after.real).toBe(true);
  }, 30_000);
});

// N8: an agent whose `stop` reply comes late (busy with a refresh) is still waited for, and logout does not clear the store while that agent runs.
describe("stopping an agent whose stop reply is late (N8)", () => {
  /** Stands in for the agent: answers `stop` after `replyMs` with the pid of a process that lives for `liveS` seconds. */
  async function slowAgent(r: Rig, replyMs: number, liveS: number): Promise<void> {
    mkdirSync(r.box.socketDir, { recursive: true, mode: 0o700 });
    chmodSync(r.box.socketDir, 0o700);
    const child = Bun.spawn(["sleep", String(liveS)], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    procs.push(child);
    const listener = Bun.listen({
      unix: r.box.socket,
      socket: {
        data(socket) {
          setTimeout(() => {
            socket.write(`${JSON.stringify({ ok: true, pid: child.pid })}\n`);
            socket.end();
          }, replyMs);
        },
        open() {},
      },
    });
    procs.push({ kill: () => listener.stop(true) });
  }
  const tokenFile = (r: Rig): string => join(r.box.configDir, "refresh-token");

  test("a reply after 6.5 s (the old bound was 5 s) and an agent that lives 2 s more: logout waits, and the store is cleared only after that process is gone", async () => {
    const r = await rig();
    expect((await readFile(tokenFile(r), "utf8")).length).toBeGreaterThan(0);
    await slowAgent(r, 6500, 9);
    const t0 = performance.now();
    const logout = r.box.cli(["logout"]);
    await Bun.sleep(3000);
    expect((await readFile(tokenFile(r), "utf8")).length).toBeGreaterThan(0);
    const out = await logout;
    const ms = performance.now() - t0;
    expect(out.code).toBe(0);
    expect(ms).toBeGreaterThan(8500);
    expect(await readFile(tokenFile(r), "utf8").catch(() => "")).toBe("");
  }, 60_000);

  test("an agent that never exits: logout gives up after the bound, says so, and keeps the login", async () => {
    const r = await rig();
    await slowAgent(r, 100, 120);
    const out = await r.box.cli(["logout"]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("the agent is still running");
    expect((await readFile(tokenFile(r), "utf8")).length).toBeGreaterThan(0);
  }, 90_000);
});

// R1: the agent renews the access token in the background before it ends, so no hook waits on the token endpoint while the old token is valid.
describe("refresh ahead (R1)", () => {
  const SEAMS = { HOOK_TEST_SEAMS: "1", HOOK_AGENT_AHEAD_JITTER_S: "0" };
  const WARM_BUDGET_MS = 110;
  async function firstToken(r: Rig): Promise<string> {
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    // No request to the agent here: with a token under 120 s every request would start a renewal of its own.
    await eventually(async () => (r.fake.grants("refresh_token").length >= 1 ? true : undefined));
    await Bun.sleep(300);
    return r.fake.issued.access.at(-1)!;
  }
  const timedHook = async (r: Rig, session: string): Promise<number> => {
    const t0 = performance.now();
    await hookPost(r, session);
    return performance.now() - t0;
  };

  test("a hook that finds less than 120 s left is answered at once with the valid token while the renewal (340 ms endpoint) runs in the background", async () => {
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_AHEAD_MARGIN_S: "0" } });
    r.fake.accessTtlS = 100;
    const token = await firstToken(r);
    r.fake.refreshDelayMs = 340;
    const ms = await timedHook(r, "ahead-1");
    expect(ms).toBeLessThan(WARM_BUDGET_MS);
    expect(seen.at(-1)!.authorization).toBe(`Bearer ${token}`);
    // the renewal ran meanwhile
    await eventually(async () => (r.fake.grants("refresh_token").length === 2 ? true : undefined));
    // the answer of the renewal is stored: the next hook is forwarded at once, again with no wait
    const before = seen.length;
    expect(await timedHook(r, "ahead-2")).toBeLessThan(WARM_BUDGET_MS);
    expect(seen.length).toBe(before + 1);
  }, 60_000);

  test("the timer renews before the token ends with no hook at all", async () => {
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_AHEAD_MARGIN_S: "4" } });
    r.fake.accessTtlS = 8;
    await firstToken(r);
    r.fake.refreshDelayMs = 340;
    const t0 = performance.now();
    await eventually(async () => (r.fake.grants("refresh_token").length === 2 ? true : undefined), 12_000);
    const at = performance.now() - t0;
    // about 4 s after the token (half of its 8 s life is the margin); then it plans the next one for 4 s later, not at once
    expect(at).toBeGreaterThan(3000);
    expect(at).toBeLessThan(5500);
    await Bun.sleep(2000);
    expect(r.fake.grants("refresh_token")).toHaveLength(2);
  }, 60_000);

  test("a token without an iat claim is planned from its exp: no loop", async () => {
    const r = await rig({ env: { ...SEAMS } });
    r.fake.omitIat = true;
    r.fake.accessTtlS = 120;
    await firstToken(r);
    const base = r.fake.grants("refresh_token").length;
    await Bun.sleep(8000);
    expect(r.fake.grants("refresh_token").length - base).toBeLessThanOrEqual(1);
  }, 60_000);

  test("a provider that issues tokens that are already over: the renewal backs off (5 s, 10 s), it does not run every few seconds", async () => {
    const r = await rig({ env: { ...SEAMS } });
    r.fake.accessTtlS = -30;
    const agent = await r.box.startCli(["agent"]);
    void agent.result();
    await eventually(async () => (r.fake.grants("refresh_token").length >= 1 ? true : undefined));
    await Bun.sleep(12_000);
    // the start-up try, then the timer at 5 s and at 15 s: at most 3 in 12 s (a 5 s floor alone would give 3, a 0.5 s one gives 20)
    expect(r.fake.grants("refresh_token").length).toBeLessThanOrEqual(3);
  }, 60_000);

  test("a hook that arrives while the timer's renewal is in flight shares it: one grant, and the next one is planned from the new token", async () => {
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_AHEAD_MARGIN_S: "6" } });
    r.fake.accessTtlS = 12;
    await firstToken(r);
    r.fake.refreshDelayMs = 1500;
    // the timer fires at about 6 s; a hook comes in 400 ms after it
    await eventually(async () => (r.fake.grants("refresh_token").length === 2 ? true : undefined), 12_000);
    expect(await hookPost(r, "share-1")).toMatchObject({ ok: true, status: 200 });
    await Bun.sleep(3500);
    expect(r.fake.grants("refresh_token")).toHaveLength(2);
  }, 60_000);

  test("a failed background refresh is retried with backoff, and a hook meanwhile still gets the valid token", async () => {
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_AHEAD_MARGIN_S: "8", HOOK_AGENT_AHEAD_BACKOFF_MS: "400" } });
    r.fake.accessTtlS = 14;
    const token = await firstToken(r);
    r.fake.refreshFailures = 2;
    // the timer fires after about 6 s: two 503 answers, then the third try succeeds (after 400 and 800 ms)
    await eventually(async () => (r.fake.grants("refresh_token").length === 2 ? true : undefined), 12_000);
    const ms = await timedHook(r, "retry-1");
    expect(ms).toBeLessThan(WARM_BUDGET_MS);
    expect(seen.at(-1)!.authorization).toBe(`Bearer ${token}`);
    await eventually(async () => (r.fake.grants("refresh_token").length === 4 ? true : undefined), 10_000);
  }, 60_000);

  // B1: with a margin as long as the token's life (or longer) the timer used to fire at once, again and again, and lose its handle each time.
  test.each([
    { ttl: 200, max: 1, why: "a lifetime under the 300 s margin" },
    { ttl: 120, max: 1, why: "a lifetime of 120 s with the default margin" },
    { ttl: 12, max: 4, why: "a very short lifetime (half of it is the margin, 5 s the least delay)" },
  ])("refresh ahead does not loop: $why gives at most $max renewals in 12 s", async ({ ttl, max }) => {
    const r = await rig();
    r.fake.accessTtlS = ttl;
    await firstToken(r);
    const base = r.fake.grants("refresh_token").length;
    await Bun.sleep(12_000);
    expect(r.fake.grants("refresh_token").length - base).toBeLessThanOrEqual(max);
  }, 60_000);

  test("after the token ended during a long gap the on-demand path applies as before: the hook waits for the renewal (measured)", async () => {
    // the token is handed out until 5 s before its end: 8 s of life, the timer at 2 s, failures until 3 s
    const r = await rig({ env: { ...SEAMS, HOOK_AGENT_AHEAD_MARGIN_S: "6", HOOK_AGENT_AHEAD_BACKOFF_MS: "300" } });
    r.fake.accessTtlS = 8;
    await firstToken(r);
    r.fake.refreshFailures = 1000;
    await Bun.sleep(10_000);
    r.fake.refreshFailures = 0;
    r.fake.refreshDelayMs = 340;
    const ms = await timedHook(r, "gap-1");
    console.log(`R1 hook after the token ended: ${ms.toFixed(0)} ms`);
    expect(ms).toBeGreaterThan(300);
    expect(seen.at(-1)!.session).toBe("gap-1");
    expect(seen.at(-1)!.authorization).toBe(`Bearer ${r.fake.issued.access.at(-1)}`);
  }, 60_000);
});

// R2: a unit that starts with the user manager runs `harness-hooks warm`: it wakes the agent through its socket only when a hook came in during the last 7 days.
describe("start-up of the user manager (R2): harness-hooks warm", () => {
  const lastHook = (r: Rig): string => join(r.box.root, "state", "harness-hooks", "last-hook");
  const setLastHook = (r: Rig, ageS: number): void => {
    mkdirSync(join(r.box.root, "state", "harness-hooks"), { recursive: true, mode: 0o700 });
    writeFileSync(lastHook(r), `${Math.floor(Date.now() / 1000) - ageS}\n`, { mode: 0o600 });
  };
  const warm = async (r: Rig): Promise<{ code: number; ms: number }> => {
    const t0 = performance.now();
    const proc = Bun.spawn([binary, "warm"], { env: r.box.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    await new Response(proc.stdout).text();
    return { code: await proc.exited, ms: performance.now() - t0 };
  };

  test("a hook yesterday: warm wakes the activated agent, which refreshes the login at once", async () => {
    const r = await rig();
    await activator(r, [binary, "agent"]);
    setLastHook(r, 86_400);
    expect((await warm(r)).code).toBe(0);
    await eventually(async () => (r.fake.grants("refresh_token").length === 1 ? true : undefined));
  });

  test("no hook for 8 days, or none ever: warm starts nothing and the login is left alone", async () => {
    const r = await rig();
    await activator(r, [binary, "agent"]);
    expect((await warm(r)).code).toBe(0);
    setLastHook(r, 8 * 86_400);
    expect((await warm(r)).code).toBe(0);
    await Bun.sleep(1500);
    expect(r.fake.grants("refresh_token")).toHaveLength(0);
    // a hook then still starts the agent and refreshes, as before
    expect(await hookPost(r, "late-1")).toMatchObject({ ok: true, status: 200 });
    expect(r.fake.grants("refresh_token")).toHaveLength(1);
  });

  test("no login yet: the agent is stopped again, the sockets stay, and a start-up wake-up leaves no login-needed record", async () => {
    const r = await rig({ login: false });
    await activator(r, [binary, "agent"]);
    setLastHook(r, 60);
    expect((await warm(r)).code).toBe(0);
    await Bun.sleep(800);
    expect(await readFile(loginNeededPath(r), "utf8").catch(() => "")).toBe("");
    expect(r.fake.grants("refresh_token")).toHaveLength(0);
  });

  /** The agent processes that run under this rig's runtime directory. */
  const agentPids = (r: Rig): number[] => {
    const out: number[] = [];
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
        if (cmd[0] === binary && cmd[1] === "agent" && readFileSync(`/proc/${name}/environ`, "utf8").includes(`XDG_RUNTIME_DIR=${dirname(r.box.socketDir)}\0`)) out.push(Number(name));
      } catch {}
    }
    return out;
  };

  test("a keyring that cannot be read and no file: warm stops the agent too and leaves no record", async () => {
    const r = await rig({ login: false });
    const stub = await installSecretToolStub(r.box.root);
    Object.assign(r.box.env, stub.env, { FAKE_KEYRING_BROKEN: "all" });
    delete r.box.env.HOOK_TOKEN_STORE;
    await activator(r, [binary, "agent"]);
    setLastHook(r, 60);
    expect((await warm(r)).code).toBe(0);
    await eventually(async () => (agentPids(r).length === 0 ? true : undefined), 10_000);
    expect(await readFile(loginNeededPath(r), "utf8").catch(() => "")).toBe("");
  });

  test("a record that a real hook wrote is not erased by a later start-up wake-up", async () => {
    const r = await rig({ login: false });
    await activator(r, [binary, "agent"]);
    expect(await hookPost(r, "rec-1")).toMatchObject({ ok: false, reason: "not_logged_in" });
    await eventually(async () => ((await readFile(loginNeededPath(r), "utf8").catch(() => "")).startsWith("not_logged_in ") ? true : undefined));
    const record = await readFile(loginNeededPath(r), "utf8");
    setLastHook(r, 60);
    expect((await warm(r)).code).toBe(0);
    await Bun.sleep(800);
    expect(await readFile(loginNeededPath(r), "utf8")).toBe(record);
  });

  test("a real hook records the time, mode 0600, at most once a minute", async () => {
    const r = await rig();
    await activator(r, [binary, "agent"]);
    expect(await hookPost(r, "lh-1")).toMatchObject({ ok: true });
    await eventually(async () => ((await stat(lastHook(r)).catch(() => undefined)) === undefined ? undefined : true));
    expect((await stat(lastHook(r))).mode & 0o777).toBe(0o600);
    const first = await readFile(lastHook(r), "utf8");
    expect(first).toMatch(/^\d{10}\n$/);
    await Bun.sleep(1200);
    expect(await hookPost(r, "lh-2")).toMatchObject({ ok: true });
    await Bun.sleep(300);
    expect(await readFile(lastHook(r), "utf8")).toBe(first);
  });
});

// Memory of an idle agent (the compiled binary running `agent`): input to the owner's choice of starting it at user-manager start.
describe("memory of an idle agent", () => {
  const smaps = (pid: number): { rssKb: number; pssKb: number } => {
    const text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const field = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? Number.NaN);
    return { rssKb: field("Rss"), pssKb: field("Pss") };
  };
  test("RSS and PSS at start, after one refresh and after 50 hooks", async () => {
    const r = await rig();
    const proc = Bun.spawn([binary, "agent"], { env: r.box.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    procs.push(proc);
    await eventually(async () => ((await r.box.agentUp()) ? true : undefined));
    await Bun.sleep(300);
    const start = smaps(proc.pid);
    await eventually(async () => (r.fake.grants("refresh_token").length === 1 && (await r.box.ask({ op: "token" })).ok === true ? true : undefined));
    await Bun.sleep(300);
    const refreshed = smaps(proc.pid);
    for (let i = 0; i < 50; i++) expect(await hookPost(r, `mem-${i}`)).toMatchObject({ ok: true });
    await Bun.sleep(300);
    const hooks = smaps(proc.pid);
    const mb = (kb: number): string => (kb / 1024).toFixed(1);
    console.log(`AGENT MEMORY (MB) rss/pss: start ${mb(start.rssKb)}/${mb(start.pssKb)}; after one refresh ${mb(refreshed.rssKb)}/${mb(refreshed.pssKb)}; after 50 hooks ${mb(hooks.rssKb)}/${mb(hooks.pssKb)}`);
    expect(hooks.pssKb).toBeLessThan(200 * 1024);
  }, 60_000);
});
