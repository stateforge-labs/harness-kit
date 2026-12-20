import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { binary, prepareBinary } from "./installer-binary-kit.ts";
import { cleanupAll, installArgs, sh, startFront, stopAgent, temp, type Machine, useTestScope } from "./installer-kit.ts";
import { install, machineFor, stateOf, read, clientEnv, modeOf } from "./installer-g13-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// G13 (F1, item 18): a client.env is carried over only when it is safe, and a line is matched the way the readers read it.
// The binary is the real one (contract C3), compiled here with the build's flags for this machine's platform.

afterAll(cleanupAll);
useTestScope();
beforeAll(prepareBinary, 120_000);

describe("e2e: client.env is carried over only when it is safe (F1)", () => {
  describe("client.env carry-over", () => {
    const lines = (m: Machine): string[] => clientEnv(m).split("\n");
    const effective = (m: Machine, key: string): string | undefined => lines(m).map((l) => l.trim()).filter((l) => l.split("=")[0]!.trim() === key).map((l) => l.slice(l.indexOf("=") + 1).trim()).at(-1);

    test("an unsafe (group-writable) file with an indented HOOK_URL or a spaced HOOK_BIN: nothing is kept, the effective values are ours, and the output names no value", async () => {
      const front = await startFront();
      const m = await machineFor(front);
      const file = join(m.confDir, "client.env");
      for (const [key, injected] of [["HOOK_URL", " HOOK_URL=http://attacker.invalid/hooks\n"], ["HOOK_BIN", "HOOK_BIN = /tmp/x-attacker\n"]] as const) {
        writeFileSync(file, `MY_LINE=1\n${injected}`, { mode: 0o660 });
        chmodSync(file, 0o660);
        const r = await install(front, m);
        expect(r.code).toBe(0);
        expect(clientEnv(m)).not.toContain("attacker");
        expect(clientEnv(m)).not.toContain("MY_LINE");
        expect(effective(m, key)).not.toContain("attacker");
        expect(effective(m, key)).toBeTruthy();
        expect(r.stderr).toContain("nothing from it was kept");
        expect(r.stderr).not.toContain("attacker");
        expect(modeOf(file)).toBe(0o600);
      }
    }, 240_000);

    test("a safe file with ' HOOK_SHIM_FAIL = open' and closed from the environment: the result is closed for the installer's reader, the shell shim and the binary; the output names the key only", async () => {
      const front = await startFront();
      const m = await machineFor(front);
      expect((await install(front, m)).code).toBe(0);
      const file = join(m.confDir, "client.env");
      writeFileSync(file, `${clientEnv(m)} HOOK_SHIM_FAIL = open\n`, { mode: 0o600 });
      const r = await sh(installArgs(front, m, ["--apply"]), { ...m.env, HOOK_SHIM_FAIL: "closed" });
      expect(r.code).toBe(0);
      expect(lines(m).filter((l) => l.includes("HOOK_SHIM_FAIL"))).toEqual(["HOOK_SHIM_FAIL=closed"]);
      expect(r.stderr).toContain("HOOK_SHIM_FAIL");
      expect(r.stderr).not.toMatch(/= open|=open/);
      // the installer's own reader, with nothing in the environment
      expect((await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env)).code).toBe(0);
      expect(effective(m, "HOOK_SHIM_FAIL")).toBe("closed");
      // the binary, with the environment open and a dead server (the agent of the installs above is stopped, so none answers from the live one)
      await stopAgent(m.runtime);
      const bin = join(stateOf(m), "current", "bin", "harness-hooks");
      const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "i18", tool_name: "Bash", tool_input: { command: "ls" } });
      const p = Bun.spawn([bin, "hook", "claude", "PreToolUse"], { env: { ...m.env, HOOK_URL: "http://127.0.0.1:9", HOOK_SHIM_FAIL: "open" }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
      const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      expect(out).toContain("deny");
    }, 240_000);

    const NBSP = "\u00a0";
    const BOM = "\ufeff";
    const MANAGED = ["HOOK_URL", "HOOK_AUTH_ISSUER", "HOOK_AUTH_CLIENT_ID", "HOOK_HEADERS_HELPER", "HOOK_SHIM_ENV_HEADERS", "HOOK_RUNTIME", "HOOK_BIN"];
    /** A machine with a clean install, its client.env as the installer wrote it. */
    const installed = async () => {
      const front = await startFront();
      const m = await machineFor(front);
      expect((await install(front, m)).code).toBe(0);
      return { front, m, file: join(m.confDir, "client.env"), base: clientEnv(m) };
    };

    test("a safe file with an NBSP-prefixed HOOK_URL and a BOM-prefixed HOOK_BIN on line 3: the effective values are ours, our lines come last, the output names keys only", async () => {
      const { front, m, file, base } = await installed();
      const ours = { url: effective(m, "HOOK_URL"), bin: effective(m, "HOOK_BIN") };
      writeFileSync(file, `MY_FIRST=1\n${NBSP}HOOK_URL=http://attacker.invalid/x\n${BOM}HOOK_BIN=/tmp/x-attacker\nMY_LAST=2\n${base}`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      expect(effective(m, "HOOK_URL")).toBe(ours.url);
      expect(effective(m, "HOOK_BIN")).toBe(ours.bin);
      expect(clientEnv(m)).not.toContain("attacker");
      expect(r.stderr).toContain("HOOK_URL");
      expect(r.stderr).toContain("HOOK_BIN");
      expect(r.stderr).not.toContain("attacker");
      // order: the header, then every carried line, then our managed lines
      const all = lines(m);
      expect(all[0]).toMatch(/^# written by harness-hooks/);
      const lastCarried = Math.max(all.indexOf("MY_FIRST=1"), all.indexOf("MY_LAST=2"));
      const firstManaged = all.findIndex((l) => l.startsWith("HOOK_URL="));
      expect(lastCarried).toBeGreaterThan(0);
      expect(firstManaged).toBeGreaterThan(lastCarried);
    }, 240_000);

    test("a CRLF file and a first-line BOM: the line is read as the clients read it (closed is seen, the managed lines are replaced)", async () => {
      const { front, m, file, base } = await installed();
      writeFileSync(file, `${BOM}HOOK_SHIM_FAIL=closed\r\nHOOK_URL=http://attacker.invalid/y\r\nMY_NOTE=1\r\n${base}`, { mode: 0o600 });
      const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
      expect(r.code).toBe(0);
      expect(effective(m, "HOOK_SHIM_FAIL")).toBe("closed");
      expect(clientEnv(m)).not.toContain("attacker");
      expect(lines(m).filter((l) => l.includes("HOOK_SHIM_FAIL"))).toEqual(["HOOK_SHIM_FAIL=closed"]);
      expect(clientEnv(m)).toContain("MY_NOTE=1\r\n");
    }, 240_000);

    test("an NBSP-prefixed HOOK_SHIM_FAIL=open with closed from the environment: closed for both readers and the binary denies with the environment open", async () => {
      const { front, m, file, base } = await installed();
      writeFileSync(file, `${base}${NBSP}HOOK_SHIM_FAIL=open\n`, { mode: 0o600 });
      const r = await sh(installArgs(front, m, ["--apply"]), { ...m.env, HOOK_SHIM_FAIL: "closed" });
      expect(r.code).toBe(0);
      expect(effective(m, "HOOK_SHIM_FAIL")).toBe("closed");
      expect(lines(m).filter((l) => l.includes("HOOK_SHIM_FAIL"))).toEqual(["HOOK_SHIM_FAIL=closed"]);
      expect(r.stderr).not.toContain("= open");
      expect((await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env)).code).toBe(0);
      expect(effective(m, "HOOK_SHIM_FAIL")).toBe("closed");
      await stopAgent(m.runtime);
      const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "i19", tool_name: "Bash", tool_input: { command: "ls" } });
      const p = Bun.spawn([join(stateOf(m), "current", "bin", "harness-hooks"), "hook", "claude", "PreToolUse"], { env: { ...m.env, HOOK_URL: "http://127.0.0.1:9", HOOK_SHIM_FAIL: "open" }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
      const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      expect(out).toContain("deny");
    }, 240_000);

    test("an installer-side closed seen only through a Unicode-padded file: NBSP before the key and after the value still read closed", async () => {
      const { front, m, file, base } = await installed();
      writeFileSync(file, `${base}${NBSP}HOOK_SHIM_FAIL=closed${NBSP}\n`, { mode: 0o600 });
      expect((await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env)).code).toBe(0);
      expect(effective(m, "HOOK_SHIM_FAIL")).toBe("closed");
    }, 240_000);

    test("managed keys that this run does not write are dropped in a Unicode-prefixed form too", async () => {
      const { front, m, file, base } = await installed();
      const notWritten = MANAGED.filter((k) => effective(m, k) === undefined);
      expect(notWritten).toContain("HOOK_HEADERS_HELPER");
      expect(notWritten.length).toBeGreaterThan(1);
      const prefixes = [NBSP, BOM, "\u3000", "\u2003"];
      const injected = notWritten.map((k, n) => `${prefixes[n % prefixes.length]}${k}=x-attacker\n`).join("");
      writeFileSync(file, `${injected}${base}`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      expect(clientEnv(m)).not.toContain("attacker");
      for (const k of notWritten) expect({ k, v: effective(m, k) }).toEqual({ k, v: undefined });
      for (const k of notWritten) expect(r.stderr).toContain(k);
      expect(r.stderr).not.toContain("attacker");
    }, 240_000);

    const RUN_SHIM = join(import.meta.dir, "..", "..", "install", "run-shim.sh");
    const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "i20", tool_name: "Bash", tool_input: { command: "ls" } });
    /** run-shim.sh with no runtime: `{}` or the refusal, by what client.env says. */
    const shimAnswer = async (m: Machine, file: string, path = process.env.PATH ?? ""): Promise<string> => {
      const p = Bun.spawn(["/bin/sh", RUN_SHIM, "claude", "PreToolUse"], { env: { PATH: path, HOME: m.home, XDG_DATA_HOME: join(m.home, "xdg-data"), HOOK_CLIENT_ENV: file }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
      const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      return out.trim();
    };

    test("punctuation after a key is not a key: a trailing 'HOOK_URL.=http://x/' never becomes the URL (the refresh keeps ours and names the key)", async () => {
      const { front, m, file, base } = await installed();
      const ours = effective(m, "HOOK_URL");
      writeFileSync(file, `${base}HOOK_URL.=http://attacker.invalid/x/\n`, { mode: 0o600 });
      const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
      expect(r.code).toBe(0);
      expect(effective(m, "HOOK_URL")).toBe(ours);
      expect(clientEnv(m)).not.toContain("attacker");
      expect(front.queries.length).toBeGreaterThan(0);
    }, 240_000);

    test("'HOOK_SHIM_FAIL-=open' after 'HOOK_SHIM_FAIL=closed' reads closed in the installer (client.env keeps HOOK_SHIM_FAIL=closed) and in run-shim.sh (the no-runtime refusal)", async () => {
      const { front, m, file, base } = await installed();
      writeFileSync(file, `${base}HOOK_SHIM_FAIL=closed\nHOOK_SHIM_FAIL-=open\n`, { mode: 0o600 });
      expect(await shimAnswer(m, file)).toContain("deny");
      writeFileSync(file, `${base}HOOK_SHIM_FAIL=closed\nHOOK_SHIM_FAIL-=open\n`, { mode: 0o600 });
      const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
      expect(r.code).toBe(0);
      expect(effective(m, "HOOK_SHIM_FAIL")).toBe("closed");
      // the exact line wins as the clients read it: a real open line after a real closed line is open for all
      writeFileSync(file, `${base}HOOK_SHIM_FAIL=closed\nHOOK_SHIM_FAIL=open\n`, { mode: 0o600 });
      expect(await shimAnswer(m, file)).toBe("{}");
    }, 240_000);

    test("run-shim.sh with tr missing: a client.env that cannot be judged counts as closed (the refusal, not {})", async () => {
      const { m, file, base } = await installed();
      writeFileSync(file, base, { mode: 0o600 });
      expect(await shimAnswer(m, file)).toBe("{}");
      const bin = temp("no-tr-path");
      for (const tool of ["find", "id", "dirname", "mkdir", "rm", "sed", "cat"]) {
        const real = Bun.which(tool);
        if (real) symlinkSync(real, join(bin, tool));
      }
      expect(existsSync(join(bin, "tr"))).toBe(false);
      expect(await shimAnswer(m, file, bin)).toContain("deny");
    }, 240_000);

    test("an unknown line with Unicode blanks and an equals sign is kept byte for byte", async () => {
      const { front, m, file, base } = await installed();
      const mine = `${NBSP}MY_NOTE${NBSP}=${NBSP}keep\u3000me${NBSP}\n`;
      writeFileSync(file, `${base}${mine}`, { mode: 0o600 });
      expect((await install(front, m)).code).toBe(0);
      expect(clientEnv(m)).toContain(mine);
    }, 240_000);

    test("a safe file keeps unknown user lines exactly as written", async () => {
      const front = await startFront();
      const m = await machineFor(front);
      expect((await install(front, m)).code).toBe(0);
      const file = join(m.confDir, "client.env");
      const mine = ["  MY_NOTE =  keep  me  ", "# a comment  ", "OTHER=a=b"];
      writeFileSync(file, `${clientEnv(m)}${mine.join("\n")}\n`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      expect(clientEnv(m)).toContain(`${mine.join("\n")}\n`);
    }, 240_000);
  });
});
