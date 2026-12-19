import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const SCRIPT = join(import.meta.dir, "check-boundaries.ts");
const BUN_CODE = "export const out = () => Bun.write(Bun.stdout, \"{}\");\n";
const EXCLUDING = JSON.stringify({ include: ["src", "clients"], exclude: ["clients/bin"] });
const made: string[] = [];

function tree(files: Readonly<Record<string, string>>, tsconfigBuild: string | null = EXCLUDING): string {
  const root = mkdtempSync(join(tmpdir(), "boundaries-bun-"));
  made.push(root);
  const pkg = join(root, "packages", "hooks");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@stateforge-labs/harness-hooks", exports: {} }));
  if (tsconfigBuild !== null) writeFileSync(join(pkg, "tsconfig.build.json"), `// the npm build\n${tsconfigBuild}\n`);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(pkg, rel)), { recursive: true });
    writeFileSync(join(pkg, rel), text);
  }
  return root;
}

async function check(root: string): Promise<{ readonly code: number; readonly text: string }> {
  const child = Bun.spawn(["bun", SCRIPT, "--root", root], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env["PATH"] ?? "" } });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code: await child.exited, text: stdout + stderr };
}

afterAll(() => {
  for (const root of made) rmSync(root, { recursive: true, force: true });
});

describe("check-boundaries: Bun APIs in harness-hooks", () => {
  test("the binary's two entry files may use Bun while the npm build excludes clients/bin", async () => {
    const r = await check(tree({ "clients/bin/hook.ts": BUN_CODE, "clients/bin/main.ts": BUN_CODE }));
    expect(r.text).toContain("boundaries clean");
    expect(r.code).toBe(0);
  }, 30_000);

  test("any other file under clients/bin is a violation", async () => {
    const r = await check(tree({ "clients/bin/direct.ts": BUN_CODE }));
    expect(r.code).not.toBe(0);
    expect(r.text).toContain("clients/bin/direct.ts: Bun API in shipped library code");
  }, 30_000);

  test("src and the other clients are violations", async () => {
    const r = await check(tree({ "src/endpoint/x.ts": BUN_CODE, "clients/agent/x.ts": BUN_CODE }));
    expect(r.code).not.toBe(0);
    expect(r.text).toContain("src/endpoint/x.ts: Bun API in shipped library code");
    expect(r.text).toContain("clients/agent/x.ts: Bun API in shipped library code");
  }, 30_000);

  test("the entry files are violations when the npm build stops excluding clients/bin", async () => {
    for (const tsconfig of [JSON.stringify({ include: ["src", "clients"] }), null]) {
      const r = await check(tree({ "clients/bin/main.ts": BUN_CODE }, tsconfig));
      expect(r.code).not.toBe(0);
      expect(r.text).toContain("clients/bin/main.ts: Bun API in a binary entry that the npm build does not exclude (clients/bin)");
    }
  }, 30_000);
});
