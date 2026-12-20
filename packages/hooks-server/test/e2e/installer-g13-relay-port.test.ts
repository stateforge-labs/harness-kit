import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { binary, bundleWithBinary, prepareBinary } from "./installer-binary-kit.ts";
import { cleanupAll, filesUnder, installArgs, serialOf, sh, startFront } from "./installer-kit.ts";
import { install, machineFor, stateOf, read, clientEnv, keyFile, handler, modeOf, squatter, aotTools, setTable, portOf, refreshRun, queriesOf } from "./installer-g13-kit.ts";

// G13 (F1): the relay port must be held by this user's units before an http hook is rendered. First part: the proof, the closed client and the settings seam.
// The binary is the real one (contract C3), compiled here with the build's flags for this machine's platform.

afterAll(cleanupAll);
beforeAll(prepareBinary, 120_000);

describe("e2e: the relay port must be held by this user's units before an http hook is rendered (F1)", () => {
  test("the relay port comes from the user's slot of 8 ports below the ephemeral range (20000 + (uid % 1000) * 8)", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const { HOOK_RELAY_PORT_BASE: _seam, ...env } = m.env;
    m.env = env;
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const port = Number(clientEnv(m).match(/^HOOK_RELAY_PORT=(\d+)$/m)![1]);
    const first = 20_000 + ((process.getuid?.() ?? 0) % 1000) * 8;
    expect(port).toBeGreaterThanOrEqual(first);
    expect(port).toBeLessThan(first + 8);
    expect(port).toBeLessThan(28_000);
  });

  test("a client without a reachable user manager gets the binary for the tool events and no relay key", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    writeFileSync(join(m.bin, "systemctl"), "#!/bin/sh\nexit 1\n");
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(read(join(stateOf(m), "negotiated"))).toContain("&manager=none");
    aotTools(m);
    expect(existsSync(keyFile(m))).toBe(false);
    expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
  });
  test("another process already holds the port before the install: no relay socket, the agent units stay, the tool hooks use the binary, and the reason is printed", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const held = squatter();
    try {
      setTable(m.env.HOOK_PROC_NET_DIR!, held.port, 12345);
      writeFileSync(join(m.confDir, "client.env"), `HOOK_RELAY_PORT=${held.port}\n`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      expect(r.stderr).toContain(`the relay port ${held.port} is already held by another process`);
      expect(r.stderr).toContain("the Claude tool hooks cannot use http");
      expect(queriesOf(front)).toEqual(["systemd"]);
      const units = readdirSync(join(m.home, ".config", "systemd", "user")).sort();
      expect(units).toEqual(["harness-hooks-agent.service", "harness-hooks-agent.socket", "harness-hooks-warm.service"]);
      aotTools(m);
      expect(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json"))).not.toContain("x-harness-hooks-key");
      expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
    } finally {
      held.stop(true);
    }
  });

  test("a failing `enable` leaves no units and the Claude tool hooks on the binary", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    writeFileSync(join(m.bin, "systemctl"), '#!/bin/sh\ncase $2 in show-environment) echo ok ;; enable) exit 1 ;; esac\nexit 0\n');
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("could not enable the systemd units");
    expect(r.stderr).toContain("the Claude tool hooks cannot use http");
    expect(queriesOf(front)).toEqual(["systemd"]);
    aotTools(m);
  });

  test("N1: a server that answers http while the proof fails still gets the binary at render (the answer is not trusted), and a rollback is gated the same way", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    await front.plug(bundleWithBinary(2));
    // another uid takes the port: every manifest the server sends still says http
    setTable(m.env.HOOK_PROC_NET_DIR!, portOf(m), 12345);
    expect((await refreshRun(m)).code).toBe(0);
    expect(serialOf(m)).toBe("2");
    expect(read(join(stateOf(m), "current", "manifest.txt"))).toMatch(/^choice claude PreToolUse http /m);
    aotTools(m);
    expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
    // the port is ours again: the next run renders http, then it is taken again and the rollback renders the binary
    setTable(m.env.HOOK_PROC_NET_DIR!, portOf(m), process.getuid?.() ?? 0);
    expect((await refreshRun(m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    setTable(m.env.HOOK_PROC_NET_DIR!, portOf(m), 12345);
    const back = await sh([join(stateOf(m), "current", "install.sh"), "--rollback", "--apply"], m.env);
    expect(back.code).toBe(0);
    expect(serialOf(m)).toBe("1");
    aotTools(m);
  }, 90_000);

  test("N2: an empty answer or `none` from the port owner is no proof; only `self` with an active unit is", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    const port = portOf(m);
    const dir = m.env.HOOK_PROC_NET_DIR!;
    setTable(dir, undefined, 0);
    const none = await refreshRun(m);
    expect(none.stderr).toContain(`nothing listens on the relay port ${port}`);
    aotTools(m);
    // an unreadable table (the helper cannot say who owns the port)
    writeFileSync(join(dir, "tcp"), "");
    writeFileSync(join(dir, "tcp6"), "");
    const blind = await refreshRun(m);
    expect(blind.stderr).toContain("the owner of the relay port");
    aotTools(m);
    setTable(dir, port, process.getuid?.() ?? 0);
    expect((await refreshRun(m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
  }, 90_000);

  test("N6: the proof runs before the first render: with the port held, no key is ever written into a rendered file", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const held = squatter();
    try {
      setTable(m.env.HOOK_PROC_NET_DIR!, held.port, 12345);
      writeFileSync(join(m.confDir, "client.env"), `HOOK_RELAY_PORT=${held.port}\n`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      const key = read(keyFile(m)).trim();
      for (const file of filesUnder(m.home)) {
        if (file === keyFile(m)) continue;
        expect({ file, found: readFileSync(file).toString("latin1").includes(key) }).toEqual({ file, found: false });
      }
    } finally {
      held.stop(true);
    }
  });

  test("N7: the proof failing after the units were enabled leaves the units that were enabled", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    // enable works, but the relay port is owned by another uid right after (the table says so)
    const real = read(join(m.bin, "systemctl"));
    writeFileSync(join(m.bin, "systemctl"), real.replace("enable) table on ;;", "enable) : ;;"));
    setTable(m.env.HOOK_PROC_NET_DIR!, undefined, 0);
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("the Claude tool hooks cannot use http");
    expect(readdirSync(join(m.home, ".config", "systemd", "user")).sort()).toEqual(["harness-hooks-agent.service", "harness-hooks-agent.socket", "harness-hooks-relay.socket", "harness-hooks-warm.service"]);
    aotTools(m);
    expect(queriesOf(front)).toEqual(["systemd"]);
  });

  test("E: a fail-closed client (HOOK_SHIM_FAIL=closed in client.env) sends fail=closed, gets no http hook for any event, and a dead relay then denies", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    writeFileSync(join(m.confDir, "client.env"), "HOOK_SHIM_FAIL=closed\n", { mode: 0o600 });
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(front.queries[0]).toContain("fail=closed");
    aotTools(m);
    expect(read(join(stateOf(m), "current", "manifest.txt"))).not.toMatch(/ http /);
    expect(clientEnv(m)).toContain("HOOK_SHIM_FAIL=closed");
    expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
    // no agent, no login reachable: the binary denies (the harness's refusal), it does not answer {}
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    const env = { ...m.env, HOOK_URL: "http://127.0.0.1:9", HOOK_TEST_SEAMS: "1" };
    const p = Bun.spawnSync([bin, "hook", "claude", "PreToolUse"], { env, stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "fc", tool_name: "Bash", tool_input: {} })), stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect(JSON.parse(p.stdout.toString())).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  }, 60_000);

  test("E2: closed is the union of the environment and client.env; only --fail-open reopens, and it rewrites the line", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const r = await sh(installArgs(front, m, ["--apply"]), { ...m.env, HOOK_SHIM_FAIL: "closed" });
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(front.queries[0]).toContain("fail=closed");
    expect(clientEnv(m).match(/^HOOK_SHIM_FAIL=closed$/gm)).toHaveLength(1);
    expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
    const refresh = (env: Record<string, string>, extra: string[] = []) => sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply", ...extra], env);
    const toolHooks = () => ["PreToolUse", "PostToolUse"].map((e) => handler(m, e).type);
    // no variable at all: client.env decides
    expect((await refresh(m.env)).code).toBe(0);
    expect(front.queries.at(-1)).toContain("fail=closed");
    // an environment value that is open, junk or empty never opens a closed install: fail=closed is still sent, the hooks stay on the binary, a warning names the way out
    for (const value of ["open", "0", ""]) {
      const run = await refresh({ ...m.env, HOOK_SHIM_FAIL: value });
      expect(run.code).toBe(0);
      expect(front.queries.at(-1)).toContain("fail=closed");
      expect(toolHooks()).toEqual(["command", "command"]);
      expect(run.stderr).toContain("--fail-open");
      expect(clientEnv(m).match(/^HOOK_SHIM_FAIL=closed$/gm)).toHaveLength(1);
    }
    // only the flag goes back to open: no fail=closed, the line is rewritten and the run says so, the tool hooks use http again
    const open = await refresh({ ...m.env, HOOK_SHIM_FAIL: "open" }, ["--fail-open"]);
    expect(open.code).toBe(0);
    expect(open.stdout).toContain("fail-open");
    expect(front.queries.at(-1)).not.toContain("fail=closed");
    expect(clientEnv(m).match(/^HOOK_SHIM_FAIL=open$/gm)).toHaveLength(1);
    expect(clientEnv(m)).not.toContain("HOOK_SHIM_FAIL=closed");
    expect(toolHooks()).toEqual(["http", "http"]);
    // and from then on a run without the flag stays open
    expect((await refresh(m.env)).code).toBe(0);
    expect(front.queries.at(-1)).not.toContain("fail=closed");
  }, 180_000);

  test("E3: a client.env that is not safe (group-writable) and says closed still closes the install and the hooks; a refresh with equal content makes it private", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const file = join(m.confDir, "client.env");
    writeFileSync(file, "HOOK_SHIM_FAIL=closed\n", { mode: 0o660 });
    chmodSync(file, 0o660);
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("not safe");
    expect(front.queries[0]).toContain("fail=closed");
    expect(handler(m, "PreToolUse").type).toBe("command");
    expect(modeOf(file)).toBe(0o600);
    expect(clientEnv(m)).toContain("HOOK_SHIM_FAIL=closed");
    // the same content again, mode group-writable again: the next refresh makes it private (it does not stop at "unchanged")
    chmodSync(file, 0o660);
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "e3", tool_name: "Bash", tool_input: { command: "ls" } });
    // at run time the unsafe file still closes (it can only close): a dead server with the environment open gives the refusal
    const p = Bun.spawn([bin, "hook", "claude", "PreToolUse"], { env: { ...m.env, HOOK_URL: "http://127.0.0.1:9", HOOK_SHIM_FAIL: "open" }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
    const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(out).toContain("deny");
    // (a refresh does nothing with an unsafe file: it does not trust it; an install run does the repair)
    const again = await install(front, m);
    expect(again.code).toBe(0);
    expect(modeOf(file)).toBe(0o600);
  }, 180_000);

  test("E5: the installer reads client.env the way the clients do: CRLF, trailing blanks, an indent, blanks around the equals sign are closed; the last line wins", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const file = join(m.confDir, "client.env");
    const refresh = () => sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    for (const text of ["HOOK_SHIM_FAIL=closed\r\n", "HOOK_SHIM_FAIL=closed  \n", "   HOOK_SHIM_FAIL=closed\n", "HOOK_SHIM_FAIL = closed\n", "HOOK_SHIM_FAIL=open\nHOOK_SHIM_FAIL=closed\n"]) {
      writeFileSync(file, `${clientEnv(m).split("\n").filter((l) => !l.includes("HOOK_SHIM_FAIL")).join("\n")}${text}`, { mode: 0o600 });
      expect((await refresh()).code).toBe(0);
      expect({ text, query: front.queries.at(-1)!.includes("fail=closed") }).toEqual({ text, query: true });
      expect(handler(m, "PreToolUse").type).toBe("command");
    }
    // the last line wins: an open line after a closed one is open, for the installer and for the clients
    writeFileSync(file, `${clientEnv(m).split("\n").filter((l) => !l.includes("HOOK_SHIM_FAIL")).join("\n")}HOOK_SHIM_FAIL=closed\nHOOK_SHIM_FAIL=open\n`, { mode: 0o600 });
    expect((await refresh()).code).toBe(0);
    expect(front.queries.at(-1)).not.toContain("fail=closed");
  }, 400_000);

  for (const harness of ["claude", "codex"]) {
    test(`E4 (${harness}): at hook run time an environment value of open does not open a client whose client.env says closed: with the agent dead the hook denies`, async () => {
      const front = await startFront();
      const m = await machineFor(front);
      expect((await install(front, m)).code).toBe(0);
      writeFileSync(join(m.confDir, "client.env"), `${clientEnv(m)}HOOK_SHIM_FAIL=closed\n`, { mode: 0o600 });
      const bin = join(stateOf(m), "current", "bin", "harness-hooks");
      for (const value of ["open", "", "yes"]) {
        const env = { ...m.env, HOOK_URL: "http://127.0.0.1:9", HOOK_SHIM_FAIL: value };
        const p = Bun.spawnSync([bin, "hook", harness, "PreToolUse"], { env, stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "e4", tool_name: "Bash", tool_input: { command: "ls" } })), stdout: "pipe", stderr: "pipe" });
        expect(p.exitCode).toBe(0);
        expect(p.stdout.toString()).not.toBe("{}");
        expect(JSON.stringify(JSON.parse(p.stdout.toString()))).toContain("deny");
      }
    }, 90_000);
  }

  test("E6: reading the agent settings fails (a test seam): a closed client still denies and an open one answers {}", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "e6", tool_name: "Bash", tool_input: { command: "ls" } });
    const run = async (extra: Record<string, string>): Promise<string> => {
      const p = Bun.spawn([bin, "hook", "claude", "PreToolUse"], { env: { ...m.env, HOOK_TEST_SEAMS: "1", HOOK_TEST_AGENT_SETTINGS_THROW: "1", ...extra }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
      const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      return out.trim();
    };
    expect(await run({})).toBe("{}");
    expect(await run({ HOOK_SHIM_FAIL: "closed" })).toContain("deny");
  }, 90_000);
});
