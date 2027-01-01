import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { antigravityHooksConfigPaths } from "../src/adapters/antigravity/install.ts";
import { schemas } from "../src/adapters/antigravity/schemas.ts";

const cli = join(import.meta.dir, "../clients/install/cli.ts");
const run = (...args: string[]) => Bun.spawnSync([process.execPath, cli, ...args], { stdout: "pipe", stderr: "pipe" });
function helper(...args: string[]): string {
  const result = run(...args);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

const read = (file: string) => readFileSync(file, "utf8");
const manifest = (transport: string) => [...schemas.keys()].map((event) => `choice antigravity ${event} ${transport} antigravity-${transport}\n`).join("");
let home: string, file: string, rendered: string, choices: string;

describe("Antigravity install helper", () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "harness-hooks-agy-"));
    file = antigravityHooksConfigPaths(home).global;
    rendered = join(home, "render.json");
    choices = join(home, "manifest.txt");
    writeFileSync(choices, manifest("shim"));
    helper("antigravity-render", rendered, "/state", choices);
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("renders all six native event shapes with the negotiated transport per event", () => {
    writeFileSync(choices, "choice codex Stop aot codex-aot\n" + manifest("shim").replace("PreToolUse shim", "PreToolUse aot"));
    helper("antigravity-render", rendered, "/state", choices);
    const spec = JSON.parse(read(rendered))["harness-hooks"];
    expect(Object.keys(spec).sort()).toEqual([...schemas.keys()].sort());
    for (const event of schemas.keys()) {
      const command = event === "PreToolUse" ? "/state/current/bin/harness-hooks hook antigravity PreToolUse" : `sh /state/current/shim/run-shim.sh antigravity ${event}`;
      const hooks = [{ type: "command", command, timeout: 10 }];
      expect(spec[event]).toEqual(event.endsWith("ToolUse") ? [{ matcher: "*", hooks }] : hooks);
    }
    expect(helper("antigravity-install", file, rendered, "/state", "-", "check")).toBe("wrote");
    expect(existsSync(dirname(file))).toBe(false);
    expect(helper("antigravity-install", file, rendered, "/state")).toBe("wrote");
    expect(read(file)).toBe(read(rendered));
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    expect(helper("antigravity-install", file, rendered, "/state", "-", "check")).toBe("unchanged");
    expect(helper("antigravity-unmerge", file, rendered, "/state")).toEndWith("\nremoved");
    expect(JSON.parse(read(file))).toEqual({});
  });

  test("preserves unrelated entries, backs up changes and leaves checks and repeated operations read-only", () => {
    mkdirSync(dirname(file), { recursive: true });
    const other = { personal: { enabled: false, Stop: [{ command: "echo done" }] } };
    const original = JSON.stringify(other);
    writeFileSync(file, original);
    chmodSync(file, 0o666);
    const installed = helper("antigravity-install", file, rendered, "/state");
    expect(installed).toEndWith("\nwrote");
    expect(read(installed.split("\n")[0]!.slice("backup ".length))).toBe(original);
    expect(lstatSync(file).mode & 0o777).toBe(0o644);
    expect(JSON.parse(read(file))).toEqual({ ...other, ...JSON.parse(read(rendered)) });
    const inode = lstatSync(file).ino;
    expect(helper("antigravity-install", file, rendered, "/state")).toBe("unchanged");
    expect(helper("antigravity-unmerge", file, rendered, "/state", "check")).toBe("removed");
    expect(lstatSync(file).ino).toBe(inode);
    expect(readdirSync(dirname(file))).toHaveLength(2);
    expect(helper("antigravity-unmerge", file, rendered, "/state")).toEndWith("\nremoved");
    expect(JSON.parse(read(file))).toEqual(other);
    expect(helper("antigravity-unmerge", file, rendered, "/state")).toBe("unchanged");
    expect(readdirSync(dirname(file))).toHaveLength(3);
  });

  test("changes transport only for a matching prior render and refuses edits even if copied into the saved render", () => {
    helper("antigravity-install", file, rendered, "/state");
    const next = join(home, "next.json");
    writeFileSync(choices, manifest("aot"));
    helper("antigravity-render", next, "/state", choices);
    expect(helper("antigravity-install", file, next, "/state")).toBe("differs");
    expect(helper("antigravity-install", file, next, "/state", rendered, "check")).toBe("wrote");
    expect(read(file)).toBe(read(rendered));
    expect(helper("antigravity-install", file, next, "/state", rendered)).toEndWith("\nwrote");
    expect(read(file)).toBe(read(next));
    const edited = read(file).replace("hook antigravity Stop", "my-custom-command");
    writeFileSync(file, edited);
    expect(helper("antigravity-install", file, rendered, "/state", next)).toBe("differs");
    expect(helper("antigravity-unmerge", file, next, "/state")).toBe("differs");
    writeFileSync(next, edited);
    expect(helper("antigravity-unmerge", file, next, "/state")).toBe("differs");
    expect(read(file)).toBe(edited);
  });

  test("a record copied from another installation cannot authorize a write, upgrade or removal", () => {
    const copied = join(home, "copied.json");
    helper("antigravity-render", copied, "/other-state", choices);
    expect(helper("antigravity-install", file, copied, "/state")).toBe("differs");
    expect(existsSync(dirname(file))).toBe(false);
    expect(helper("antigravity-install", file, copied, "/other-state")).toBe("wrote");
    for (const mode of [["check"], []]) {
      expect(helper("antigravity-install", file, rendered, "/state", copied, ...mode)).toBe("differs");
      expect(helper("antigravity-unmerge", file, copied, "/state", ...mode)).toBe("differs");
    }
    expect(read(file)).toBe(read(copied));
    expect(readdirSync(dirname(file))).toEqual(["hooks.json"]);
  });

  test("refuses symlinks, malformed profiles and non-object JSON without writing or backing up", () => {
    const real = join(home, "real");
    mkdirSync(real);
    symlinkSync(real, join(home, ".gemini"));
    const linked = join(home, "linked.json");
    symlinkSync(rendered, linked);
    const dangling = join(home, "dangling.json");
    symlinkSync(join(real, "absent"), dangling);
    const bad = join(home, "malformed.json");
    for (const target of [file, linked, dangling, real, bad]) {
      writeFileSync(bad, "{broken");
      expect(helper("antigravity-install", target, rendered, "/state")).toBe("differs");
      expect(helper("antigravity-unmerge", target, rendered, "/state")).toBe("differs");
    }
    writeFileSync(bad, "[]");
    expect(helper("antigravity-install", bad, rendered, "/state")).toBe("differs");
    expect(helper("antigravity-unmerge", rendered, linked, "/state")).toBe("differs");
    expect(run("antigravity-render", linked, "/state", choices).exitCode).not.toBe(0);
    expect(readdirSync(real)).toEqual([]);
    expect(readdirSync(home).some((name) => name.includes("backup"))).toBe(false);
  });

  test("rejects incomplete or ambiguous choices and unsafe shell paths before changing the render", () => {
    const original = read(rendered);
    const valid = manifest("aot");
    for (const invalid of ["", valid + valid, valid.replace("Stop", "Unknown"), manifest("plugin")]) {
      writeFileSync(choices, invalid);
      expect(run("antigravity-render", rendered, "/state", choices).exitCode).not.toBe(0);
    }
    writeFileSync(choices, valid);
    expect(run("antigravity-render", rendered, "/state; echo unsafe", choices).exitCode).not.toBe(0);
    expect(read(rendered)).toBe(original);
  });
});
