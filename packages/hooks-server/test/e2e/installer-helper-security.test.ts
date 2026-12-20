import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { binary, prepareBinary } from "./installer-binary-kit.ts";
import { cleanupAll, temp } from "./installer-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// Review 10 (security), m1 and m2: the install helper (`harness-hooks install-helper ...`, the compiled binary) writes files by new temp files that it
// creates exclusively, and never gives a link's mode (0777) to a file it writes.

afterAll(cleanupAll);
let bin: string;
beforeAll(async () => {
  await prepareBinary();
  bin = join(temp("helper-security-bin"), "harness-hooks");
  writeFileSync(bin, binary, { mode: 0o755 });
  chmodSync(bin, 0o755);
}, 120_000);

const PLANTED = "planted";
const VICTIM_TEXT = "VICTIM, must stay as it is\n";
const KEY = "harness-hooks@harness-hooks";

function helper(args: string[], extraEnv: Record<string, string> = {}) {
  const p = Bun.spawnSync([bin, "install-helper", ...args], { env: { ...process.env, ...extraEnv }, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, stdout: p.stdout.toString().trim(), stderr: p.stderr.toString() };
}

/** A marketplace tree (hooks.json and plugin.json) with the given hooks. */
function marketplace(dir: string, hooks: unknown, version = "1.0.0"): string {
  mkdirSync(join(dir, "harness-hooks", "hooks"), { recursive: true });
  mkdirSync(join(dir, "harness-hooks", ".claude-plugin"), { recursive: true });
  writeFileSync(join(dir, "harness-hooks", "hooks", "hooks.json"), JSON.stringify({ hooks }, null, 2));
  writeFileSync(join(dir, "harness-hooks", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "harness-hooks", version }, null, 2));
  return dir;
}
const OLD_ENTRY = { type: "http", url: "http://127.0.0.1:8787/hook", timeout: 10 };
const modeOf = (path: string): number => lstatSync(path).mode & 0o777;

describe("m2: temp files are created exclusively; a symlink planted at the temp name is not followed", () => {
  const seam = { HOOK_TEST_SEAMS: "1", HOOK_TEST_TMP_SUFFIX: PLANTED };
  /** A victim file elsewhere, and a link to it at `<dir>/.<base>.tmp.planted`. */
  const plant = (dir: string, base: string): string => {
    const victim = join(temp("helper-victim"), "victim.txt");
    writeFileSync(victim, VICTIM_TEXT);
    symlinkSync(victim, join(dir, `.${base}.tmp.${PLANTED}`));
    return victim;
  };

  test("claude-merge, claude-unmerge and claude-drop-http (settings.json)", () => {
    const dir = temp("helper-m2-settings");
    const settings = join(dir, "settings.json");
    const rendered = marketplace(join(dir, "rendered"), { SubagentStart: [{ hooks: [{ type: "command", command: "x" }] }] });
    const victim = plant(dir, "settings.json");
    writeFileSync(settings, '{ "theme": "dark" }\n', { mode: 0o600 });
    const merge = helper(["claude-merge", settings, rendered, "-"], seam);
    expect(readFileSync(victim, "utf8")).toBe(VICTIM_TEXT);
    expect(merge.stdout).not.toBe("wrote");
    expect(readFileSync(settings, "utf8")).toBe('{ "theme": "dark" }\n');

    // unmerge: a settings file that merge wrote (without the planted name in the way), then the link is put back
    const clean = temp("helper-m2-settings2");
    const file = join(clean, "settings.json");
    writeFileSync(file, '{ "theme": "dark" }\n', { mode: 0o600 });
    expect(helper(["claude-merge", file, rendered, "-"]).stdout.split("\n").pop()).toBe("wrote");
    const victim2 = plant(clean, "settings.json");
    const unmerge = helper(["claude-unmerge", file, rendered, "-"], seam);
    expect(readFileSync(victim2, "utf8")).toBe(VICTIM_TEXT);
    expect(unmerge.stdout).not.toBe("removed");

    // drop-http
    const drop = temp("helper-m2-drop");
    const dropFile = join(drop, "settings.json");
    writeFileSync(dropFile, JSON.stringify({ enabledPlugins: { [KEY]: true }, extraKnownMarketplaces: { "harness-hooks": { source: { source: "directory", path: rendered } } }, hooks: { SubagentStart: [{ hooks: [OLD_ENTRY] }] } }), { mode: 0o600 });
    const victim3 = plant(drop, "settings.json");
    const dropped = helper(["claude-drop-http", dropFile, "apply", join(rendered, "harness-hooks", "hooks", "hooks.json"), "fresh", "http://127.0.0.1:8787"], seam);
    expect(readFileSync(victim3, "utf8")).toBe(VICTIM_TEXT);
    expect(dropped.code).not.toBe(0);
    expect(readFileSync(dropFile, "utf8")).toContain("8787");
  });

  test("claude-serve-old (hooks.json, plugin.json)", () => {
    const base = temp("helper-m2-serve");
    const rendered = marketplace(join(base, "rendered"), { SubagentStart: [{ hooks: [{ type: "command", command: "new" }] }] }, "2.0.0");
    const old = marketplace(join(base, "old"), { SubagentStart: [{ hooks: [{ type: "command", command: "old" }] }] }, "1.0.0");
    const victim = plant(join(old, "harness-hooks", "hooks"), "hooks.json");
    const r = helper(["claude-serve-old", rendered, old], seam);
    expect(readFileSync(victim, "utf8")).toBe(VICTIM_TEXT);
    expect(r.code).not.toBe(0);
    expect(readFileSync(join(old, "harness-hooks", "hooks", "hooks.json"), "utf8")).toContain('"old"');
  });
});

describe("m1: claude-serve-old never gives a link's mode to a file, and refuses a target that is not a regular file", () => {
  test("a symlinked hooks.json is refused and left a link to its own target; a 0666 file is written without group or world write", () => {
    const base = temp("helper-m1");
    const rendered = marketplace(join(base, "rendered"), { SubagentStart: [{ hooks: [{ type: "command", command: "new" }] }] }, "2.0.0");
    const old = marketplace(join(base, "old"), { SubagentStart: [{ hooks: [{ type: "command", command: "old" }] }] }, "1.0.0");
    const hooks = join(old, "harness-hooks", "hooks", "hooks.json");
    const real = join(base, "real-hooks.json");
    writeFileSync(real, readFileSync(hooks));
    chmodSync(real, 0o600);
    // replace the file by a link to `real`
    Bun.spawnSync(["mv", hooks, join(base, "moved.json")]);
    symlinkSync(real, hooks);
    const refused = helper(["claude-serve-old", rendered, old]);
    expect(refused.stdout).toContain("refused: not a regular file");
    expect(lstatSync(hooks).isSymbolicLink()).toBe(true);
    expect(readlinkSync(hooks)).toBe(real);
    expect(readFileSync(real, "utf8")).toContain('"old"');
    expect(modeOf(real)).toBe(0o600);
  });

  test("a regular 0666 target ends without group or world write", () => {
    const base = temp("helper-m1b");
    const rendered = marketplace(join(base, "rendered"), { SubagentStart: [{ hooks: [{ type: "command", command: "new" }] }] }, "2.0.0");
    const old = marketplace(join(base, "old"), { SubagentStart: [{ hooks: [{ type: "command", command: "old" }] }] }, "1.0.0");
    for (const file of [join(old, "harness-hooks", "hooks", "hooks.json"), join(old, "harness-hooks", ".claude-plugin", "plugin.json")]) chmodSync(file, 0o666);
    expect(helper(["claude-serve-old", rendered, old]).stdout).toBe("synced");
    for (const file of [join(old, "harness-hooks", "hooks", "hooks.json"), join(old, "harness-hooks", ".claude-plugin", "plugin.json")]) {
      expect(modeOf(file) & 0o022).toBe(0);
    }
    expect(readFileSync(join(old, "harness-hooks", "hooks", "hooks.json"), "utf8")).toContain('"new"');
  });
});

describe("MINOR-1: claude-serve-old masks group and other write on a target it does not rewrite", () => {
  test("equal content, 0666: the file ends without group or world write", () => {
    const base = temp("helper-m1-equal");
    const hooks = { SubagentStart: [{ hooks: [{ type: "command", command: "same" }] }] };
    const rendered = marketplace(join(base, "rendered"), hooks, "2.0.0");
    const old = marketplace(join(base, "old"), hooks, "2.0.0");
    const files = [join(old, "harness-hooks", "hooks", "hooks.json"), join(old, "harness-hooks", ".claude-plugin", "plugin.json")];
    for (const file of files) chmodSync(file, 0o666);
    expect(helper(["claude-serve-old", rendered, old]).stdout).toBe("unchanged");
    for (const file of files) expect(modeOf(file) & 0o022).toBe(0);
  });

  test("claude-merge and claude-drop-http rewrite settings.json without group or world write", () => {
    const dir = temp("helper-m1-settings");
    const rendered = marketplace(join(dir, "rendered"), { SubagentStart: [{ hooks: [{ type: "command", command: "x" }] }] });
    const file = join(dir, "settings.json");
    writeFileSync(file, '{ "theme": "dark" }\n');
    chmodSync(file, 0o666);
    expect(helper(["claude-merge", file, rendered, "-"]).stdout.split("\n").pop()).toBe("wrote");
    expect(modeOf(file) & 0o022).toBe(0);
    const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...doc, hooks: { SubagentStart: [{ hooks: [OLD_ENTRY] }] } }));
    chmodSync(file, 0o666);
    const dropped = helper(["claude-drop-http", file, "apply", join(rendered, "harness-hooks", "hooks", "hooks.json"), "fresh", "http://127.0.0.1:8787"]);
    expect(dropped.stdout.split("\n").pop()).toBe("removed");
    expect(modeOf(file) & 0o022).toBe(0);
  });
});

