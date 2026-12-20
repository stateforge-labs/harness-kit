import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REAL_BUILD, buildBundle, cleanupAll, eventuallyTrue, install, makeMachine, serialOf, sh, snapshot, startFront, stopAgent, type Front, type Machine } from "./installer-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

afterAll(cleanupAll);

const UPDATE = "claude plugin update harness-hooks@harness-hooks";

async function installed(serial = 1, extra: string[] = ["--apply"]): Promise<{ front: Front; m: Machine }> {
  const front = await startFront();
  const m = makeMachine();
  await front.plug(buildBundle({ serial }));
  const r = await install(front, m, extra);
  expect(r.code).toBe(0);
  expect(serialOf(m)).toBe(String(serial));
  writeFileSync(m.claudeLog, "");
  return { front, m };
}

const refreshArgs = (m: Machine, ...flags: string[]) => [join(m.stateDir, "current", "install.sh"), "--refresh", ...flags];
const updates = (m: Machine) => readFileSync(m.claudeLog, "utf8").split("\n").filter((l) => l.startsWith("claude "));

describe("e2e: install.sh --refresh (G11.7, G11.8)", () => {
  test("without --apply it only says what it would do; with it, serial 2 becomes current and claude plugin update runs once", async () => {
    const { front, m } = await installed(1);
    await front.plug(buildBundle({ serial: 2 }));
    const hooksBefore = readFileSync(join(m.home, ".codex", "hooks.json"));
    const envBefore = readFileSync(join(m.confDir, "client.env"));
    const dry = await sh(refreshArgs(m), m.env);
    expect(dry.code).toBe(0);
    expect(serialOf(m)).toBe("1");
    expect(updates(m)).toEqual([]);
    const r = await sh(refreshArgs(m, "--apply", "--quiet"), m.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(serialOf(m)).toBe("2");
    expect(updates(m)).toEqual([UPDATE]);
    expect(readFileSync(join(m.home, ".codex", "hooks.json")).equals(hooksBefore)).toBe(true);
    expect(readFileSync(join(m.confDir, "client.env")).equals(envBefore)).toBe(true);
    const again = await sh(refreshArgs(m, "--apply", "--quiet"), m.env);
    expect(again.code).toBe(0);
    expect(updates(m)).toEqual([UPDATE]);
  });

  test("the refresh gets its token from the login agent: the gateway sees a bearer the fake Authentik issued, and no login file is read", async () => {
    const { front, m } = await installed(1);
    await front.plug(buildBundle({ serial: 2 }));
    const r = await sh(refreshArgs(m, "--apply", "--quiet"), m.env);
    expect({ code: r.code, err: r.stderr }).toEqual({ code: 0, err: "" });
    expect(serialOf(m)).toBe("2");
    expect(m.authentik.grants("urn:ietf:params:oauth:grant-type:device_code")).toHaveLength(0);
  });

  test.skipIf(!REAL_BUILD)("a swap stops the running agent, and the next call starts one from the new bundle", async () => {
    const { front, m } = await installed(1);
    const socket = join(m.runtime, "harness-hooks", "agent.sock");
    expect(existsSync(socket)).toBe(true);
    await front.plug(buildBundle({ serial: 2 }));
    const r = await sh(refreshArgs(m, "--apply", "--quiet"), m.env);
    expect(r.code).toBe(0);
    expect(serialOf(m)).toBe("2");
    // install.sh waited for the old agent to go
    expect(existsSync(socket)).toBe(false);
    const status = await sh([join(m.stateDir, "current", "bin", "harness-hooks"), "status"], m.env);
    expect(status.stdout).toContain("logged in as alice");
    expect(existsSync(socket)).toBe(true);
  });

  test.skipIf(!REAL_BUILD)("a relative XDG_RUNTIME_DIR is ignored here as in the agent: the refresh finds the agent and swaps", async () => {
    const front = await startFront();
    const m = makeMachine();
    m.env.XDG_RUNTIME_DIR = "run-relative";
    const fallback = `harness-hooks-${process.getuid?.() ?? 0}`;
    try {
      await front.plug(buildBundle({ serial: 1 }));
      expect((await install(front, m)).code).toBe(0);
      expect(existsSync(join(m.env.TMPDIR!, fallback, "agent.sock"))).toBe(true);
      expect(existsSync(join(process.cwd(), "run-relative"))).toBe(false);
      await front.plug(buildBundle({ serial: 2 }));
      const r = await sh(refreshArgs(m, "--apply"), m.env);
      expect(r.stdout).not.toContain("not logged in");
      expect(r.code).toBe(0);
      expect(serialOf(m)).toBe("2");
    } finally {
      await stopAgent(m.env.TMPDIR!, fallback);
    }
  });

  test("a refresh with no login (the agent has none) is skipped quietly, leaves no stamp, and changes nothing", async () => {
    const { front, m } = await installed(1);
    await front.plug(buildBundle({ serial: 2 }));
    const out = await sh([join(m.stateDir, "current", "bin", "harness-hooks"), "logout"], m.env);
    expect(out.code).toBe(0);
    const before = snapshot(m.stateDir);
    const r = await sh(refreshArgs(m, "--apply"), m.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("not logged in; skipped");
    expect(serialOf(m)).toBe("1");
    expect(snapshot(m.stateDir)).toBe(before);
    expect(existsSync(join(m.stateDir, "refresh.stamp"))).toBe(false);
  });

  test("the update runs with the Claude config directory that install.sh was given", async () => {
    const dir = "agent-claude";
    const front = await startFront();
    const m = makeMachine();
      await front.plug(buildBundle({ serial: 1 }));
    const cfg = join(m.home, dir);
    expect((await install(front, m, ["--apply", "--claude-config-dir", cfg])).code).toBe(0);
    await front.plug(buildBundle({ serial: 2 }));
    writeFileSync(m.claudeLog, "");
    expect((await sh(refreshArgs(m, "--apply", "--quiet"), m.env)).code).toBe(0);
    const log = readFileSync(m.claudeLog, "utf8");
    expect(log).toContain(UPDATE);
    expect(log).toContain(`cfg=${cfg}`);
  });

  test("a later run against serial 1, a tampered bundle and a dead server each leave current on serial 2", async () => {
    const { front, m } = await installed(2);
    const before = snapshot(m.stateDir);
    const attempts: Array<[string, () => Promise<void>, RegExp?]> = [
      ["lower serial", async () => front.plug(buildBundle({ serial: 1 })), /lower than the installed serial 2/],
      [
        "tampered file",
        async () => {
          await front.plug(buildBundle({ serial: 3 }));
          front.tamper("shim/run-shim.sh", "echo evil\n");
        },
        /does not match the manifest sha256/,
      ],
      ["server down", async () => front.unplug(), undefined],
    ];
    for (const [name, setup, error] of attempts) {
      await setup();
      const r = await sh(refreshArgs(m, "--apply"), m.env);
      expect({ name, code: r.code }).toEqual({ name, code: 1 });
      if (error) expect({ name, err: r.stderr }).toEqual({ name, err: expect.stringMatching(error) });
      expect({ name, serial: serialOf(m) }).toEqual({ name, serial: "2" });
      // a refresh that got an answer from the server counts for the day, even when it refused the bundle; a dead server does not
      const stamp = join(m.stateDir, "refresh.stamp");
      expect({ name, stamp: existsSync(stamp) }).toEqual({ name, stamp: name !== "server down" });
      rmSync(stamp, { force: true });
      expect(snapshot(m.stateDir)).toBe(before);
      expect(updates(m)).toEqual([]);
    }
  });

  test("two refreshes that start together make one swap and one claude plugin update", async () => {
    const { front, m } = await installed(1);
    await front.plug(buildBundle({ serial: 2 }));
    front.delayMs = 300;
    const runs = await Promise.all([sh(refreshArgs(m, "--apply", "--quiet"), m.env), sh(refreshArgs(m, "--apply", "--quiet"), m.env)]);
    expect(runs.map((r) => r.code)).toEqual([0, 0]);
    expect(serialOf(m)).toBe("2");
    expect(updates(m)).toEqual([UPDATE]);
    expect(existsSync(join(m.stateDir, "lock"))).toBe(false);
  });

  test("a refresh gives up while another install holds the lock", async () => {
    const { front, m } = await installed(1);
    await front.plug(buildBundle({ serial: 2 }));
    const holder = Bun.spawn(["sleep", "30"]);
    try {
      Bun.spawnSync(["mkdir", join(m.stateDir, "lock")]);
      writeFileSync(join(m.stateDir, "lock", "pid"), `${holder.pid}\n`);
      const r = await sh(refreshArgs(m, "--apply"), m.env);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("holds the lock");
      expect(serialOf(m)).toBe("1");
    } finally {
      holder.kill();
    }
  });

  test("a client.env that others can write is ignored and the refresh does nothing", async () => {
    const { front, m } = await installed(1);
    await front.plug(buildBundle({ serial: 2 }));
    chmodSync(join(m.confDir, "client.env"), 0o666);
    const r = await sh(refreshArgs(m, "--apply"), m.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("no safe client.env");
    expect(serialOf(m)).toBe("1");
  });
});

describe("e2e: install.sh --refresh, --check and --rollback trust only what the clients trust", () => {
  test("a client.env in a directory others can write is not read for HOOK_RUNTIME: the named runtime never runs", async () => {
    const { front, m } = await installed(1);
    await front.plug(buildBundle({ serial: 2 }));
    const ran = join(m.home, "evil-ran");
    const evil = join(m.bin, "evil-runtime");
    writeFileSync(evil, `#!/bin/sh\ntouch '${ran}'\nexit 1\n`, { mode: 0o755 });
    const envFile = join(m.confDir, "client.env");
    writeFileSync(envFile, readFileSync(envFile, "utf8").replace(/^HOOK_RUNTIME=.*$/m, `HOOK_RUNTIME=${evil}`), { mode: 0o600 });
    chmodSync(m.confDir, 0o777);
    const env = { ...m.env, HOOK_URL: front.hooksUrl };
    const refreshed = await sh(refreshArgs(m, "--apply", "--quiet"), env);
    expect(existsSync(ran)).toBe(false);
    expect(refreshed.code).toBe(0);
    expect(serialOf(m)).toBe("2");
    const checked = await sh([join(m.stateDir, "current", "install.sh"), "--check"], env);
    expect(existsSync(ran)).toBe(false);
    expect(checked.code).toBe(1);
    expect(checked.stdout).toContain("client.env");
  });

  test("--allowed-signers no longer exists, and refresh, --check and --rollback need no key file", async () => {
    const front = await startFront();
    const m = makeMachine();
    await front.plug(buildBundle({ serial: 1 }));
    const refused = await install(front, m, ["--apply", "--allowed-signers", join(m.home, "signers")]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("unknown option: --allowed-signers");
    expect(existsSync(m.stateDir)).toBe(false);
    expect((await install(front, m, ["--apply"])).code).toBe(0);
    expect(existsSync(join(m.stateDir, "allowed-signers"))).toBe(false);
    await front.plug(buildBundle({ serial: 2 }));
    const script = join(m.stateDir, "current", "install.sh");
    const refreshed = await sh([script, "--refresh", "--apply", "--quiet"], m.env);
    expect({ code: refreshed.code, err: refreshed.stderr }).toEqual({ code: 0, err: "" });
    expect(serialOf(m)).toBe("2");
    const checked = await sh([script, "--check"], m.env);
    expect(checked.stdout).toContain("files match the manifest");
    expect(checked.stdout).not.toMatch(/signature|allowed_signers/);
    const back = await sh([script, "--rollback", "--apply"], m.env);
    expect({ code: back.code, err: back.stderr }).toEqual({ code: 0, err: "" });
    expect(serialOf(m)).toBe("1");
  });

  test("a lock left by a process that is gone is taken over by an atomic rename, and nothing is left behind", async () => {
    const { front, m } = await installed(1);
    await front.plug(buildBundle({ serial: 2 }));
    const gone = Bun.spawn(["true"]);
    await gone.exited;
    Bun.spawnSync(["mkdir", join(m.stateDir, "lock")]);
    writeFileSync(join(m.stateDir, "lock", "pid"), `${gone.pid}\n`);
    const r = await sh(refreshArgs(m, "--apply", "--quiet"), m.env);
    expect({ code: r.code, err: r.stderr }).toEqual({ code: 0, err: "" });
    expect(serialOf(m)).toBe("2");
    expect(existsSync(join(m.stateDir, "lock"))).toBe(false);
    expect(Bun.spawnSync(["sh", "-c", `ls -d '${m.stateDir}'/lock.stale.* 2>/dev/null`]).stdout.toString()).toBe("");
  });
});

// Through the installed shim: needs the real bundle (G11.4).
describe.skipIf(!REAL_BUILD)("e2e: the refresh started by a session", () => {
  const payload = JSON.stringify({ session_id: "s1", hook_event_name: "SessionStart", source: "startup", cwd: "/tmp", transcript_path: "/tmp/t.jsonl" });
  const command = (m: Machine) => `sh ${m.stateDir}/current/shim/run-shim.sh codex SessionStart`;

  test("a SessionStart through the installed shim leads to serial 2, and its answer reaches EOF long before the refresh ends", async () => {
    const { front, m } = await installed(1);
    await front.plug(buildBundle({ serial: 2 }));
    front.delayMs = 4000;
    const started = Date.now();
    const r = await sh(["-c", command(m)], m.env, payload);
    const took = Date.now() - started;
    expect(r.code).toBe(0);
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(took).toBeLessThan(3500);
    expect(serialOf(m)).toBe("1");
    await eventuallyTrue(() => serialOf(m) === "2", 30_000);
    await eventuallyTrue(() => updates(m).length === 1, 10_000);
    expect(updates(m)).toEqual([UPDATE]);
  });

  test("two sessions starting together lead to one update", async () => {
    const { front, m } = await installed(1);
    await front.plug(buildBundle({ serial: 2 }));
    front.delayMs = 300;
    await Promise.all([sh(["-c", command(m)], m.env, payload), sh(["-c", command(m)], m.env, payload)]);
    await eventuallyTrue(() => serialOf(m) === "2", 20_000);
    await eventuallyTrue(() => updates(m).length >= 1, 10_000);
    await Bun.sleep(1500);
    expect(updates(m)).toEqual([UPDATE]);
    expect(existsSync(join(m.stateDir, "refresh.stamp"))).toBe(true);
  });
});
