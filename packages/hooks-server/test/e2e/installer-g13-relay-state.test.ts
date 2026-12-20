import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { binary, prepareBinary } from "./installer-binary-kit.ts";
import { cleanupAll, sh, startFront, temp } from "./installer-kit.ts";
import { install, machineFor, stateOf, read, clientEnv, keyFile, handler, modeOf, aotTools, setTable, stateDirOf, untrustedFile, seenNoneFile, portOf, sessionStart, refreshRun, queriesOf } from "./installer-g13-kit.ts";

// G13 (F1): the sightings of the port (A, B, C): the notice, the state file and its expiry.
// The binary is the real one (contract C3), compiled here with the build's flags for this machine's platform.

afterAll(cleanupAll);
beforeAll(prepareBinary, 120_000);

describe("e2e: the relay port must be held by this user's units before an http hook is rendered (F1)", () => {
  test("A: another uid takes the port after the units went down: the next SessionStart shows one notice (restart the sessions), replaces the key, records `other`, and the refresh switches to the binary with the units kept", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    expect(clientEnv(m)).toContain("HOOK_RELAY_HTTP=1\n");
    const port = portOf(m);
    const before = read(keyFile(m));
    const procNet = temp("proc-net");
    setTable(procNet, port, 12345);
    const env = { ...m.env, HOOK_PROC_NET_DIR: procNet };
    const first = sessionStart(m, env, "relay-a");
    expect(first.exitCode).toBe(0);
    const message = JSON.parse(first.stdout.toString()).systemMessage as string;
    expect(message).toContain(`the loopback port ${port} belongs to another user`);
    expect(message).toContain("Restart the open Claude sessions: they still hold the old key");
    expect(read(keyFile(m))).not.toBe(before);
    expect(modeOf(keyFile(m))).toBe(0o600);
    expect(read(untrustedFile(m))).toMatch(/^other \d{10}\n$/);
    expect(modeOf(untrustedFile(m))).toBe(0o600);
    expect(JSON.parse(sessionStart(m, env, "relay-a").stdout.toString()).systemMessage ?? "").not.toContain("loopback port");
    for (let i = 0; i < 300 && handler(m, "PreToolUse").type !== "command"; i++) await Bun.sleep(100);
    aotTools(m);
    expect(queriesOf(front).at(-1)).toBe("systemd");
    expect(existsSync(join(m.home, ".config", "systemd", "user", "harness-hooks-agent.socket"))).toBe(true);
  }, 60_000);

  test("B: nobody listens: the first SessionStart shows no notice, rotates nothing, records the time and starts the relay socket unit once; a sighting 10 minutes later records `none-persistent` with a notice", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(clientEnv(m)).toContain("HOOK_RELAY_UNIT=harness-hooks-relay.socket\n");
    const before = read(keyFile(m));
    const procNet = temp("proc-net-empty");
    setTable(procNet, undefined, 0);
    const env = { ...m.env, HOOK_PROC_NET_DIR: procNet };
    const tool = Bun.spawnSync([join(stateOf(m), "current", "bin", "harness-hooks"), "hook", "claude", "PreToolUse"], { env, stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "n" })), stdout: "pipe", stderr: "pipe" });
    expect(tool.exitCode).toBe(0);
    expect(existsSync(seenNoneFile(m))).toBe(false);
    const first = sessionStart(m, env, "none-a");
    expect(first.exitCode).toBe(0);
    expect(first.stdout.toString()).not.toContain("loopback port");
    expect(existsSync(untrustedFile(m))).toBe(false);
    expect(read(keyFile(m))).toBe(before);
    expect(Number(read(seenNoneFile(m)))).toBeGreaterThan(Date.now() - 60_000);
    for (let i = 0; i < 50 && !(existsSync(join(m.bin, "systemctl.log")) && read(join(m.bin, "systemctl.log")).includes("--user start harness-hooks-relay.socket")); i++) await Bun.sleep(100);
    expect(read(join(m.bin, "systemctl.log")).split("\n").filter((l) => l === "--user start harness-hooks-relay.socket")).toHaveLength(1);
    // a second sighting inside the 10 minutes changes nothing and starts nothing
    expect(sessionStart(m, env, "none-b").stdout.toString()).not.toContain("loopback port");
    expect(existsSync(untrustedFile(m))).toBe(false);
    // the first sighting was 11 minutes ago
    writeFileSync(seenNoneFile(m), `${Date.now() - 11 * 60_000}\n`);
    const later = sessionStart(m, env, "none-c");
    expect(JSON.parse(later.stdout.toString()).systemMessage).toContain(`nothing has held the loopback port ${portOf(m)}`);
    expect(read(untrustedFile(m))).toMatch(/^none-persistent \d{10}\n$/);
    expect(read(keyFile(m))).toBe(before);
    for (let i = 0; i < 300 && handler(m, "PreToolUse").type !== "command"; i++) await Bun.sleep(100);
    aotTools(m);
  }, 60_000);

  test("B: a sighting of this user's own listener forgets an earlier `nobody` sighting", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    mkdirSync(stateDirOf(m), { recursive: true });
    writeFileSync(seenNoneFile(m), `${Date.now() - 60_000}\n`);
    const r = sessionStart(m, m.env, "self-a");
    expect(r.exitCode).toBe(0);
    expect(existsSync(seenNoneFile(m))).toBe(false);
  });

  test("C: a good proof removes the state; a state older than 24 h expires; the state never takes the units away", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    mkdirSync(stateDirOf(m), { recursive: true });
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(untrustedFile(m), `other ${now}\n`, { mode: 0o600 });
    writeFileSync(seenNoneFile(m), `${Date.now()}\n`, { mode: 0o600 });
    const good = await refreshRun(m);
    expect(good.code).toBe(0);
    expect(good.stdout).toContain("proving it again");
    expect(existsSync(untrustedFile(m))).toBe(false);
    expect(existsSync(seenNoneFile(m))).toBe(false);
    expect(handler(m, "PreToolUse").type).toBe("http");
    // a fresh state with the proof failing stays, the tool events use the binary, the units stay
    setTable(m.env.HOOK_PROC_NET_DIR!, portOf(m), 12345);
    writeFileSync(untrustedFile(m), `other ${now}\n`, { mode: 0o600 });
    expect((await refreshRun(m)).code).toBe(0);
    expect(existsSync(untrustedFile(m))).toBe(true);
    aotTools(m);
    expect(readdirSync(join(m.home, ".config", "systemd", "user")).length).toBe(4);
    expect(queriesOf(front).every((q) => q === "systemd")).toBe(true);
    // an old state expires
    writeFileSync(untrustedFile(m), `none-persistent ${now - 2 * 86_400}\n`, { mode: 0o600 });
    const old = await refreshRun(m);
    expect(old.stdout).toContain("expired");
    expect(existsSync(untrustedFile(m))).toBe(false);
  }, 90_000);

  test("C: --uninstall removes the state and the sighting", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    mkdirSync(stateDirOf(m), { recursive: true });
    writeFileSync(untrustedFile(m), `other ${Math.floor(Date.now() / 1000)}\n`, { mode: 0o600 });
    writeFileSync(seenNoneFile(m), `${Date.now()}\n`, { mode: 0o600 });
    const dry = await sh([join(stateOf(m), "current", "install.sh"), "--uninstall"], m.env);
    expect(dry.stdout).toContain("relay-untrusted: would remove");
    expect(existsSync(untrustedFile(m))).toBe(true);
    const r = await sh([join(stateOf(m), "current", "install.sh"), "--uninstall", "--apply"], m.env);
    expect(r.code).toBe(0);
    expect(existsSync(untrustedFile(m))).toBe(false);
    expect(existsSync(seenNoneFile(m))).toBe(false);
  }, 60_000);
});
