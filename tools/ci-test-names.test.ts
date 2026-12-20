import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// e2e check of ci/test-names.ts on real junit reports: a tiny project is run with the real `bun test`, a listing and two "shards" are made,
// and the compare and skip checks are run as the CI jobs run them.

const root = join(import.meta.dir, "..");
const script = join(root, "ci", "test-names.ts");
let dir = "";
afterAll(() => {
  if (dir.startsWith(join(tmpdir(), "ci-test-names-"))) rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, text: string): string => {
  const path = join(dir, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
};

const bun = (args: string[], cwd: string) => Bun.spawnSync([process.execPath, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
const junit = (out: string, ...extra: string[]): string => {
  const path = join(dir, out);
  bun(["test", "--reporter=junit", `--reporter-outfile=${path}`, ...extra], join(dir, "proj"));
  return path;
};
const tool = (...args: string[]) => {
  const r = bun([script, ...args], dir);
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

describe("ci/test-names.ts on real bun junit reports", () => {
  let listing = "";
  let shardA = "";
  let shardB = "";
  let allowed = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-test-names-"));
    write("proj/a.test.ts", `import { describe, expect, test } from "bun:test";
describe("outer", () => { describe("inner", () => { test("one & <two>", () => expect(1).toBe(1)); }); test("three", () => expect(1).toBe(1)); });
`);
    write("proj/b.test.ts", `import { describe, expect, test } from "bun:test";
describe.skipIf(true)("gated", () => { test("never", () => expect(1).toBe(1)); });
test("four", () => expect(1).toBe(1));
`);
    listing = junit("listing.xml", "-t", "(?!)");
    shardA = junit("shard-a.xml", "a.test.ts");
    shardB = junit("shard-b.xml", "b.test.ts");
    allowed = write("allowed.txt", "# a comment\nb.test.ts | gated > never | the gate is closed here\n");
  });

  test("the listing names every test, with its describe path, and the skipIf test as skipped", () => {
    const r = tool("names", listing);
    expect(r.out).toContain("a.test.ts | outer > inner > one & <two> | skipped");
    expect(r.out).toContain("a.test.ts | outer > three | skipped");
    expect(r.out).toContain("b.test.ts | gated > never | skipped");
    expect(r.out).toContain("b.test.ts | four | skipped");
  });

  test("shards that together hold the listing: 0 missing, 0 extra, 0 duplicate", () => {
    const r = tool("compare", "--expected", listing, shardA, shardB);
    expect({ code: r.code, out: r.out }).toEqual({ code: 0, out: expect.stringContaining("0 missing, 0 extra, 0 duplicate") });
  });

  test("a missing shard and a shard run twice are named", () => {
    const missing = tool("compare", "--expected", listing, shardA);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("b.test.ts | four");
    expect(missing.err).toContain("b.test.ts | gated > never");
    const twice = tool("compare", "--expected", listing, shardA, shardA, shardB);
    expect(twice.code).toBe(1);
    expect(twice.err).toContain("run more than once: 2");
  });

  test("a skipped test that is not in the list fails and is named; the listed one passes", () => {
    expect(tool("skips", "--allowed", allowed, shardA).code).toBe(0);
    const ok = tool("skips", "--allowed", allowed, shardB);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("1 skipped");
    const bad = tool("skips", "--allowed", write("empty.txt", "# nothing allowed\n"), shardB);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("b.test.ts | gated > never");
    expect(tool("skips", "--allowed", "none", shardB).code).toBe(1);
  });

  test("a list entry that names no test is stale; a malformed line is refused", () => {
    const stale = write("stale.txt", "b.test.ts | gated > never | reason\nb.test.ts | gone > test | reason\n");
    const r = tool("skips", "--allowed", stale, "--known", listing, shardB);
    expect(r.code).toBe(1);
    expect(r.err).toContain("b.test.ts | gone > test");
    expect(tool("skips", "--allowed", write("bad.txt", "b.test.ts | no reason\n"), shardB).code).toBe(2);
  });
});
