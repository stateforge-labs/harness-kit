import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLAUDE_SDK_VERSION } from "../packages/adapters/src/claude/engines/sdk.ts";

// ci/claude-program.sh fetches the Claude Code program for the test:claude-program job. It is run here against a registry that is a
// folder, so nothing is downloaded.

const script = join(import.meta.dir, "..", "ci", "claude-program.sh");
const PACKAGE = "claude-agent-sdk-linux-x64";
const root = mkdtempSync(join(tmpdir(), "ci-claude-program-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const valueOf = (name: string): string | undefined =>
  readFileSync(script, "utf8")
    .split("\n")
    .find((line) => line.startsWith(`${name}=`))
    ?.slice(name.length + 1);

/** A registry folder that holds some other program under the name and version the script asks for. */
function registryWithAnotherProgram(): string {
  const contents = join(root, "contents");
  mkdirSync(join(contents, "package"), { recursive: true });
  writeFileSync(join(contents, "package", "claude"), "#!/bin/sh\n");
  const folder = join(root, "registry", "@anthropic-ai", PACKAGE, "-");
  mkdirSync(folder, { recursive: true });
  const packed = Bun.spawnSync(["tar", "-czf", join(folder, `${PACKAGE}-${CLAUDE_SDK_VERSION}.tgz`), "-C", contents, "package"]);
  if (packed.exitCode !== 0) throw new Error(packed.stderr.toString());
  return pathToFileURL(join(root, "registry")).href;
}

describe("ci/claude-program.sh", () => {
  test("fetches the version of the program that the engine is written against", () => {
    expect(valueOf("version")).toBe(CLAUDE_SDK_VERSION);
  });

  test("refuses a package whose checksum is not the one written in it, and names no program", () => {
    const target = join(root, "out");
    const run = Bun.spawnSync(["bash", script, target], { env: { PATH: process.env.PATH ?? "", CLAUDE_PROGRAM_REGISTRY: registryWithAnotherProgram() } });
    expect(run.exitCode).not.toBe(0);
    expect(run.stdout.toString()).toBe("");
    expect(run.stderr.toString()).toContain("checksum");
    expect(existsSync(join(target, "package", "claude"))).toBe(false);
  });
});
