import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { findOpenCode } from "../../../src/opencode/engines/sdk/install.ts";
import { childBaseUrl, childEnvOf, childProgramFile, nodeProgram } from "../../../src/opencode/engines/sdk/launch.ts";

function installed(version: string): { readonly root: string; readonly entry: string } {
  const root = mkdtempSync(join(tmpdir(), "opencode-install-"));
  const pkg = join(root, "node_modules", "@opencode", "sdk");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@opencode/sdk", version, exports: { ".": { import: "./dist/index.js" } } }));
  writeFileSync(join(pkg, "dist", "index.js"), "");
  return { root, entry: pathToFileURL(join(pkg, "dist", "index.js")).href };
}

describe("where OpenCode is", () => {
  test("the install directory the consumer gives", async () => {
    const at = installed("2.5.1");
    expect(await findOpenCode(at.root)).toEqual({ ok: true, value: { entry: at.entry } });
    rmSync(at.root, { recursive: true, force: true });
  });

  test("another version is refused, with the version that is expected", async () => {
    const at = installed("2.5.2");
    const found = await findOpenCode(at.root);
    expect(found).toMatchObject({ ok: false, failure: { kind: "unavailable", reason: "spawn-failed" } });
    expect(found.ok ? "" : found.failure.message).toContain("2.5.1");
    expect(found.ok ? "" : found.failure.message).toContain("2.5.2");
    rmSync(at.root, { recursive: true, force: true });
  });

  test("nothing installed, or a package file that cannot be read", async () => {
    const at = installed("2.5.1");
    writeFileSync(join(at.root, "node_modules", "@opencode", "sdk", "package.json"), "{");
    for (const dir of [at.root, dirname(at.root)]) {
      const found = await findOpenCode(dir);
      expect(found).toMatchObject({ ok: false, failure: { kind: "unavailable", reason: "spawn-failed" } });
      expect(found.ok ? "" : found.failure.message).toContain("2.5.1");
    }
    rmSync(at.root, { recursive: true, force: true });
  });
});

describe("how the child is started", () => {
  test("the named Node program, or the one the consumer runs on when that is Node", () => {
    expect(nodeProgram({ path: "/usr/bin/node", runtime: null }, { execPath: "/bin/bun", bun: true })).toEqual({ ok: true, value: "/usr/bin/node" });
    expect(nodeProgram(undefined, { execPath: "/bin/node", bun: false })).toEqual({ ok: true, value: "/bin/node" });
    expect(nodeProgram({ path: null, runtime: "node" }, { execPath: "/bin/node", bun: false })).toEqual({ ok: true, value: "/bin/node" });
  });

  test("a Bun consumer with no Node program, and a child on Bun, are refused", () => {
    for (const [binary, bun] of [[undefined, true], [{ path: null, runtime: null }, true], [{ path: "/bin/bun", runtime: "bun" }, false]] as const) {
      expect(nodeProgram(binary, { execPath: "/bin/bun", bun })).toMatchObject({ ok: false, failure: { kind: "invalid-config", field: "binary.path" } });
    }
  });

  test("no key, no bearer and no setting of OpenCode is in the environment of the child", () => {
    const key = randomUUID();
    const bearer = randomUUID();
    const env = { HOME: "/h", A_KEY: key, A_HEADER: `Bearer ${bearer}`, OPENCODE_CONFIG_CONTENT: "{}", PATH: "/usr/bin" };
    expect(childEnvOf(env, [key, bearer, ""])).toEqual({ HOME: "/h", PATH: "/usr/bin" });
  });

  test("the endpoint of the credential gets the path the library expects", () => {
    expect(childBaseUrl("https://models.example/")).toBe("https://models.example/v1");
    expect(childBaseUrl("http://127.0.0.1:1//")).toBe("http://127.0.0.1:1/v1");
  });

  test("the child is the file beside the engine, with the same ending", () => {
    expect(childProgramFile("file:///a/sdk/launch.ts")).toBe("/a/sdk/child/main.ts");
    expect(childProgramFile("file:///a/sdk/launch.js")).toBe("/a/sdk/child/main.js");
  });
});
