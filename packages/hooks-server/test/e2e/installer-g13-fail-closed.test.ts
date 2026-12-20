import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareBinary } from "./installer-binary-kit.ts";
import { cleanupAll, installArgs, sh, startFront, useTestScope } from "./installer-kit.ts";
import { install, machineFor, stateOf, clientEnv, handler } from "./installer-g13-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// G13: the fail-closed rules that outlived the relay (ADR 0008). The binary is the real one (contract C3).

afterAll(cleanupAll);
useTestScope();
beforeAll(prepareBinary, 120_000);

const lineCount = (text: string, line: string): number => text.split("\n").filter((l) => l === line).length;

describe("e2e: a client that fails closed stays closed (E2, E4, E6)", () => {
  test("E2: closed is the union of the environment and client.env; only --fail-open reopens, and it rewrites the line; every tool event uses the command throughout", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const r = await sh(installArgs(front, m, ["--apply"]), { ...m.env, HOOK_SHIM_FAIL: "closed" });
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(lineCount(clientEnv(m), "HOOK_SHIM_FAIL=closed")).toBe(1);
    const refresh = (env: Record<string, string>, extra: string[] = []) => sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply", ...extra], env);
    const toolHooks = () => ["PreToolUse", "PostToolUse"].map((e) => handler(m, e).type);
    expect(toolHooks()).toEqual(["command", "command"]);
    // no variable at all: client.env decides
    expect((await refresh(m.env)).code).toBe(0);
    expect(lineCount(clientEnv(m), "HOOK_SHIM_FAIL=closed")).toBe(1);
    // an environment value that is open, junk or empty never opens a closed install: the line stays, a warning names the way out
    for (const value of ["open", "0", ""]) {
      const run = await refresh({ ...m.env, HOOK_SHIM_FAIL: value });
      expect(run.code).toBe(0);
      expect(toolHooks()).toEqual(["command", "command"]);
      expect(run.stderr).toContain("--fail-open");
      expect(lineCount(clientEnv(m), "HOOK_SHIM_FAIL=closed")).toBe(1);
    }
    // only the flag goes back to open: the line is rewritten and the run says so
    const open = await refresh({ ...m.env, HOOK_SHIM_FAIL: "open" }, ["--fail-open"]);
    expect(open.code).toBe(0);
    expect(open.stdout).toContain("fail-open");
    expect(lineCount(clientEnv(m), "HOOK_SHIM_FAIL=open")).toBe(1);
    expect(clientEnv(m)).not.toContain("HOOK_SHIM_FAIL=closed");
    expect(toolHooks()).toEqual(["command", "command"]);
    // and from then on a run without the flag stays open
    expect((await refresh(m.env)).code).toBe(0);
    expect(lineCount(clientEnv(m), "HOOK_SHIM_FAIL=open")).toBe(1);
    expect(clientEnv(m)).not.toContain("HOOK_SHIM_FAIL=closed");
  }, 240_000);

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

  for (const harness of ["claude", "codex"]) {
    test(`E6 (${harness}): reading the agent settings fails (a test seam): a closed client still denies and an open one answers {}`, async () => {
      const front = await startFront();
      const m = await machineFor(front);
      expect((await install(front, m)).code).toBe(0);
      const bin = join(stateOf(m), "current", "bin", "harness-hooks");
      const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "e6", tool_name: "Bash", tool_input: { command: "ls" } });
      const run = async (extra: Record<string, string>): Promise<string> => {
        const p = Bun.spawn([bin, "hook", harness, "PreToolUse"], { env: { ...m.env, HOOK_TEST_SEAMS: "1", HOOK_TEST_AGENT_SETTINGS_THROW: "1", ...extra }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
        const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
        return out.trim();
      };
      expect(await run({})).toBe("{}");
      expect(await run({ HOOK_SHIM_FAIL: "closed" })).toContain("deny");
    }, 90_000);
  }
});
