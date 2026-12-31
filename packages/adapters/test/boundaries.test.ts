import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Harness } from "@stateforge-labs/harness-hooks";
import { edgesOf, reachable, sourceFiles } from "./support/module-graph.ts";

const pkg = join(import.meta.dir, "..");
const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as {
  exports: Record<string, { "stateforge-source": string; types: string; default: string }>;
};

describe("the exports map", () => {
  const entries = Object.entries(manifest.exports);

  test("every subpath has a source file for the stateforge-source condition", () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const [, target] of entries) expect(existsSync(join(pkg, target["stateforge-source"]))).toBe(true);
  });

  test("the default condition points into dist/ and mirrors the source file", () => {
    for (const [, target] of entries) {
      expect(target.default.startsWith("./dist/")).toBe(true);
      expect(target.default).toBe(target["stateforge-source"].replace("./src/", "./dist/src/").replace(/\.ts$/, ".js"));
    }
  });

  test("every type condition points into dist/", () => {
    for (const [, target] of entries) expect(target.types.startsWith("./dist/")).toBe(true);
  });
});

const SRC = join(pkg, "src");
const CATCH = /\bcatch\b|\.catch\(/;
const SDK = /@anthropic-ai\/|@openai\/codex|@opencode-ai\//;
const HARNESSES = new Set(["claude", "codex", "opencode", "antigravity"]);
/** The screen helpers: one table over the harness folders, which no harness folder and no shared layer imports. */
const SCREEN = "tui";
const OFF_LIMITS = new Set([...HARNESSES, SCREEN]);
const ENTRIES = ["index.ts", "claude/index.ts", "codex/index.ts", "opencode/index.ts", "antigravity/index.ts", "tui/index.ts", "jsonl/index.ts", "text/index.ts", "telemetry/index.ts"];
const CATCH_FILES = [
  "antigravity/store.ts",
  "claude/locate.ts",
  "claude/sessions.ts",
  "codex/exec.ts",
  "codex/rollout.ts",
  "codex/tools.ts",
  "core/fs.ts",
  "core/rows.ts",
  "driver/execute.ts",
  "driver/node-defaults.ts",
  "opencode/catalogue.ts",
  "opencode/launch.ts",
  "opencode/store.ts",
];
const FORBIDDEN_BARE = new Set(["node:sqlite", "node:child_process"]);

const sorted = (values: Iterable<string>): string[] => [...values].sort();
const topFolder = (rel: string): string => rel.split("/")[0]!;
const inDriver = (rel: string): boolean => rel.startsWith("driver/");
const isSdk = (spec: string): boolean => SDK.test(spec);

function forbiddenInGraph(entry: string): string[] {
  const { files, bare } = reachable([entry]);
  const out: string[] = [];
  for (const rel of files) {
    if (rel === "drivers.ts" || inDriver(rel) || rel === "core/secret.ts" || rel.startsWith("runtime/") || rel.startsWith("testing/")) out.push(rel);
  }
  for (const spec of bare) if (FORBIDDEN_BARE.has(spec) || isSdk(spec)) out.push(spec);
  return out;
}

describe("module graph from the public entries", () => {
  for (const entry of ENTRIES) {
    test(`${entry} reaches no runtime, driver, secret, testing or sqlite code`, () => {
      expect(forbiddenInGraph(entry)).toEqual([]);
    });
  }

  test("every */store.ts is isolated to its own export and is the sole importer of node:sqlite", () => {
    const storeFiles = sorted(sourceFiles().filter((rel) => /^[^/]+\/store\.ts$/.test(rel)));
    expect(storeFiles.length).toBeGreaterThan(0);
    const exportTargets = new Map(Object.entries(manifest.exports).map(([key, target]) => [key, target["stateforge-source"].replace("./src/", "")]));
    const storeSubpaths = new Set(storeFiles.map((f) => `./${f.replace(/\.ts$/, "")}`));
    for (const storeFile of storeFiles) {
      const storeSubpath = `./${storeFile.replace(/\.ts$/, "")}`;
      expect(exportTargets.get(storeSubpath)).toBe(storeFile);
      expect(reachable([storeFile]).files.has(storeFile)).toBe(true);
      for (const [subpath, target] of exportTargets) {
        if (subpath === storeSubpath) continue;
        expect(reachable([target]).files.has(storeFile)).toBe(false);
        if (!storeSubpaths.has(subpath)) expect(reachable([target]).bare.has("node:sqlite")).toBe(false);
      }
    }
    const sqliteImporters = sourceFiles()
      .flatMap(edgesOf)
      .filter((e) => e.spec === "node:sqlite")
      .map((e) => e.from);
    expect(sorted(sqliteImporters)).toEqual(storeFiles);
  });

  test("testing does not reach driver/node-defaults.ts", () => {
    const testingFiles = sourceFiles().filter((rel) => rel.startsWith("testing/"));
    expect(testingFiles.length).toBeGreaterThan(0);
    for (const rel of testingFiles) {
      const { files } = reachable([rel]);
      expect(files.has("driver/node-defaults.ts")).toBe(false);
    }
  });
});

describe("layering", () => {
  const files = sourceFiles();
  const edges = (dirs: readonly string[]) => files.filter((f) => dirs.includes(topFolder(f))).flatMap(edgesOf);

  test("core and driver import no harness folder", () => {
    const bad = edges(["core", "driver"]).filter((e) => e.to !== null && OFF_LIMITS.has(topFolder(e.to)));
    expect(bad.map((e) => `${e.from} -> ${e.spec}`)).toEqual([]);
  });

  test("core imports nothing from driver", () => {
    const bad = edges(["core"]).filter((e) => e.to !== null && inDriver(e.to));
    expect(bad.map((e) => `${e.from} -> ${e.spec}`)).toEqual([]);
  });

  test("harness folders import no other harness folder", () => {
    const bad = files
      .filter((f) => HARNESSES.has(topFolder(f)))
      .flatMap(edgesOf)
      .filter((e) => e.to !== null && OFF_LIMITS.has(topFolder(e.to)) && topFolder(e.to) !== topFolder(e.from));
    expect(bad.map((e) => `${e.from} -> ${e.spec}`)).toEqual([]);
  });

  test("harness folders import driver only through type-only port.ts", () => {
    const bad = files
      .filter((f) => HARNESSES.has(topFolder(f)))
      .flatMap(edgesOf)
      .filter((e) => e.to !== null && inDriver(e.to) && !(e.typeOnly && e.to === "driver/port.ts"));
    expect(bad.map((e) => `${e.from} -> ${e.spec}`)).toEqual([]);
  });

  test("drivers.ts is imported only by runtime/index.ts and the fake runtime", () => {
    const importers = files.flatMap(edgesOf).filter((e) => e.to === "drivers.ts").map((e) => e.from);
    expect(sorted(importers)).toEqual(["runtime/index.ts", "testing/fake-runtime.ts"]);
  });
});

describe("try/catch and reveal allowlists", () => {
  test("only the allowlisted files contain catch", () => {
    const withCatch = sourceFiles().filter((f) => CATCH.test(readFileSync(join(SRC, f), "utf8")));
    expect(sorted(withCatch)).toEqual(sorted(CATCH_FILES));
  });

  test("reveal is called only in driver/env-plan.ts and defined in core/secret.ts", () => {
    const withReveal = sourceFiles().filter((f) => /\breveal\(/.test(readFileSync(join(SRC, f), "utf8")));
    expect(sorted(withReveal)).toEqual(["core/secret.ts", "driver/env-plan.ts"]);
  });
});

const HARNESS_FOLDERS: ReadonlySet<string> = new Set(Object.values(Harness));
const DRIVER_LIST = "drivers.ts";
const RUN_ENTRY = "runtime/index.ts";

/** Public names of the built-in three that are not behaviour: no file may join this list without a reason here. */
const MAY_MENTION_A_HARNESS = [
  "constants.ts", // the public path constants (Dir, TranscriptPath, CodexUse)
  "core/credential.ts", // the public credential types of the built-in three
  "env.ts", // the one place every environment variable name is written
  "runtime/index.ts", // re-exports those public types
];

const picksByName: readonly string[] = Object.entries(Harness).flatMap(([key, word]) => [`Harness.${key}`, `"${word}"`, `'${word}'`]);

function sharedFilesOfARun(): string[] {
  return sorted(reachable([RUN_ENTRY]).files).filter((rel) => rel !== DRIVER_LIST && !HARNESS_FOLDERS.has(topFolder(rel)));
}

const sourceOf = (rel: string): string => readFileSync(join(SRC, rel), "utf8");

describe("a driver is one folder and one line", () => {
  test("no shared file of a run picks a harness by name", () => {
    const bad = sharedFilesOfARun().flatMap((rel) => {
      const source = sourceOf(rel);
      return picksByName.filter((needle) => source.includes(needle)).map((needle) => `${rel}: ${needle}`);
    });
    expect(bad).toEqual([]);
  });

  test("only the listed files of a run mention a harness at all", () => {
    const mentioning = sharedFilesOfARun().filter((rel) => {
      const source = sourceOf(rel).toLowerCase();
      return [...HARNESS_FOLDERS].some((word) => source.includes(word));
    });
    expect(mentioning).toEqual(MAY_MENTION_A_HARNESS);
  });
});
