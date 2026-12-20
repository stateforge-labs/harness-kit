import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvVar, processEnv } from "@stateforge-labs/harness-hooks";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

const repo = join(import.meta.dir, "..", "..");
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harness-hooks-install-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function install(args: string[]) {
  const proc = Bun.spawn([process.execPath, join(repo, "scripts/install.ts"), ...args], { cwd: repo, stdout: "pipe", stderr: "pipe", env: { ...processEnv(), [EnvVar.Home]: dir, [EnvVar.XdgConfigHome]: join(dir, "xdg") } });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

describe("e2e: scripts/install.ts (the checkout installer, service only since ADR 0008)", () => {
  test.each(["claude", "codex", "opencode"])("%s: exits 1 and names install.sh, and prints no hook block", async (harness) => {
    for (const extra of [[], ["--apply"]]) {
      const r = await install([harness, ...extra]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`install.sh --harness ${harness}`);
      expect(r.stdout).toBe("");
    }
  });

  test("the old claude options also end in the pointer to install.sh, and nothing is written", async () => {
    const r = await install(["claude", "--hook-set", "eng", "--url", "https://<gateway>", "--headers-helper", "x", "--apply"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("install.sh");
    expect(await Bun.file(join(dir, "xdg", "harness-hooks")).exists()).toBe(false);
  });

  test("service: --socket puts the socket path in the unit", async () => {
    const r = await install(["service", "--socket", "/run/user/1000/harness-hooks.sock"]);
    expect(r.stdout).toContain(`Environment=${EnvVar.HookSocket}=/run/user/1000/harness-hooks.sock`);
  });

  test("service: the unit runs the server on loopback with the log under the state directory; --no-systemctl writes only the file", async () => {
    const unitDir = join(dir, "units");
    const preview = await install(["service", "--url", "http://127.0.0.1:9100"]);
    expect(preview.stdout).toContain(`Environment=${EnvVar.Port}=9100`);
    expect(preview.stdout).toContain(`Environment=${EnvVar.HookHost}=127.0.0.1`);
    expect(preview.stdout).toContain(`ExecStart=${process.execPath} ${repo}/src/server.ts`);
    const r = await install(["service", "--apply", "--no-systemctl", "--unit-dir", unitDir]);
    expect(r.code).toBe(0);
    expect(await readFile(join(unitDir, "harness-hooks.service"), "utf8")).toContain("WantedBy=default.target");
    expect((await install(["service", "--apply", "--no-systemctl", "--unit-dir", unitDir])).stdout).toContain("unchanged:");
  });

  test("an unknown target, a bad URL, an unknown or repeated option and a missing value are errors", async () => {
    expect((await install(["nope"])).code).toBe(1);
    expect((await install([])).code).toBe(1);
    expect((await install(["service", "--url", "not a url"])).code).toBe(1);
    expect((await install(["service", "--shim", "curl"])).code).toBe(1);
    expect((await install(["service", "--url", "http://127.0.0.1:1", "--url", "http://127.0.0.1:2"])).code).toBe(1);
    expect((await install(["service", "--socket"])).code).toBe(1);
  });
});
