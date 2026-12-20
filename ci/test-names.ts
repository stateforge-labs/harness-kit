// Checks on the junit reports of `bun test`, for the CI test jobs.
//
//   bun ci/test-names.ts names <junit.xml>...
//       prints "<file> | <describe > ... > test> | <passed|skipped|failed>", one line per test
//   bun ci/test-names.ts compare --expected <listing.xml> <shard.xml>...
//       fails when the tests of the shards are not exactly the tests of the listing: a missing, an extra or a duplicate name
//   bun ci/test-names.ts skips --allowed <ci/allowed-skips.txt> [--known <listing.xml>] <report.xml>...
//       fails on a skipped test that is not in the allowed list (and, with --known, on a list entry that names no test)
//
// The listing is an unsharded `bun test` run with a test-name pattern that matches nothing: it runs no test, and bun still
// writes every test it found as a skipped test case. A test is identified by its file and its full name.
import { readFileSync } from "node:fs";

export type Status = "passed" | "skipped" | "failed";
export interface Case {
  readonly key: string; // "<file> | <full name>"
  readonly status: Status;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s: string): string =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, e: string) => {
    if (e.startsWith("#x")) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? whole;
  });

const attrs = (text: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/([\w:.-]+)="([^"]*)"/g)) out[m[1]!] = unescapeXml(m[2]!);
  return out;
};

/** The test cases of one bun junit report. The first suite under the root is the file; the suites below it are describe blocks. */
export function parseJunit(xml: string): Case[] {
  const cases: Case[] = [];
  const suites: string[] = [];
  const tag = /<(\/?)(testsuite|testcase|skipped|failure|error)\b((?:[^>"]|"[^"]*")*?)(\/?)>/g;
  let open: { file: string; path: string; status: Status } | undefined;
  let depth = 0;
  for (const m of xml.matchAll(tag)) {
    const [, closing, name, body, selfClosing] = m;
    if (name === "testsuite") {
      if (closing) {
        suites.pop();
        depth--;
      } else {
        suites.push(attrs(body!).name ?? "");
        depth++;
        if (selfClosing) {
          suites.pop();
          depth--;
        }
      }
    } else if (name === "testcase") {
      if (closing) {
        cases.push({ key: `${open!.file} | ${open!.path}`, status: open!.status });
        open = undefined;
      } else {
        const a = attrs(body!);
        // suites[0] is the file; the rest are describe blocks
        const path = [...suites.slice(1), a.name ?? ""].join(" > ");
        open = { file: a.file ?? suites[0] ?? "", path, status: "passed" };
        if (selfClosing) {
          cases.push({ key: `${open.file} | ${open.path}`, status: "passed" });
          open = undefined;
        }
      }
    } else if (open && !closing) {
      if (name === "skipped") open.status = open.status === "failed" ? "failed" : "skipped";
      else open.status = "failed";
    }
  }
  if (depth !== 0 || open) throw new Error("the junit report is not well formed (unbalanced test suites)");
  return cases;
}

const readCases = (path: string): Case[] => parseJunit(readFileSync(path, "utf8"));

const countOf = (cases: readonly Case[]): Map<string, number> => {
  const m = new Map<string, number>();
  for (const c of cases) m.set(c.key, (m.get(c.key) ?? 0) + 1);
  return m;
};

export interface Comparison {
  readonly missing: string[];
  readonly extra: string[];
  readonly duplicate: string[];
}

/** A name counts as many times as the listing has it (two tests of one file may share a name); more in the shards is a duplicate. */
export function compareNames(expected: readonly Case[], actual: readonly Case[]): Comparison {
  const want = countOf(expected);
  const got = countOf(actual);
  const missing: string[] = [];
  const extra: string[] = [];
  const duplicate: string[] = [];
  for (const [key, n] of want) {
    const g = got.get(key) ?? 0;
    if (g < n) missing.push(...Array<string>(n - g).fill(key));
    else if (g > n) duplicate.push(...Array<string>(g - n).fill(key));
  }
  for (const key of got.keys()) if (!want.has(key)) extra.push(key);
  return { missing, extra, duplicate };
}

export interface AllowedSkip {
  readonly key: string;
  readonly reason: string;
}

/** Lines of "<file> | <full name> | <reason>"; a line that starts with # is a comment. */
export function parseAllowed(text: string): AllowedSkip[] {
  const out: AllowedSkip[] = [];
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const first = line.indexOf(" | ");
    const last = line.lastIndexOf(" | ");
    if (first < 0 || last === first) throw new Error(`allowed-skips line ${i + 1}: want "<file> | <full test name> | <reason>"`);
    const reason = line.slice(last + 3).trim();
    if (reason === "") throw new Error(`allowed-skips line ${i + 1}: the reason is empty`);
    out.push({ key: `${line.slice(0, first).trim()} | ${line.slice(first + 3, last).trim()}`, reason });
  }
  return out;
}

export function disallowedSkips(cases: readonly Case[], allowed: readonly AllowedSkip[]): string[] {
  const ok = new Set(allowed.map((a) => a.key));
  return [...new Set(cases.filter((c) => c.status === "skipped" && !ok.has(c.key)).map((c) => c.key))];
}

const flagValues = (args: string[], flag: string): { values: string[]; rest: string[] } => {
  const values: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) values.push(args[++i] ?? "");
    else rest.push(args[i]!);
  }
  return { values, rest };
};

const list = (title: string, items: readonly string[]): void => {
  console.error(`${title}: ${items.length}`);
  for (const i of items) console.error(`  ${i}`);
};

function main(argv: string[]): number {
  const [command, ...args] = argv;
  if (command === "names") {
    for (const f of args) for (const c of readCases(f)) console.log(`${c.key} | ${c.status}`);
    return 0;
  }
  if (command === "compare") {
    const { values, rest } = flagValues(args, "--expected");
    if (values.length !== 1 || rest.length === 0) throw new Error("usage: compare --expected <listing.xml> <shard.xml>...");
    const expected = readCases(values[0]!);
    const actual = rest.flatMap(readCases);
    const r = compareNames(expected, actual);
    console.log(`listing: ${expected.length} tests; shards (${rest.length} reports): ${actual.length} tests`);
    console.log(`${r.missing.length} missing, ${r.extra.length} extra, ${r.duplicate.length} duplicate`);
    if (r.missing.length + r.extra.length + r.duplicate.length === 0) return 0;
    list("missing from the shards", r.missing);
    list("in the shards but not in the listing", r.extra);
    list("run more than once", r.duplicate);
    return 1;
  }
  if (command === "skips") {
    const a = flagValues(args, "--allowed");
    const k = flagValues(a.rest, "--known");
    if (a.values.length !== 1 || k.rest.length === 0) throw new Error("usage: skips --allowed <file> [--known <listing.xml>] <report.xml>...");
    const allowed = parseAllowed(a.values[0] === "none" ? "" : readFileSync(a.values[0]!, "utf8"));
    const cases = k.rest.flatMap(readCases);
    const skipped = cases.filter((c) => c.status === "skipped").length;
    const bad = disallowedSkips(cases, allowed);
    let stale: string[] = [];
    if (k.values.length === 1) {
      const known = new Set(readCases(k.values[0]!).map((c) => c.key));
      stale = allowed.filter((e) => !known.has(e.key)).map((e) => e.key);
    }
    console.log(`${cases.length} tests, ${skipped} skipped, ${bad.length} skipped and not in the allowed list, ${stale.length} stale list entries`);
    if (bad.length + stale.length === 0) return 0;
    list("skipped but not in the allowed list (ci/allowed-skips.txt)", bad);
    list("in the allowed list but no such test", stale);
    return 1;
  }
  throw new Error("usage: bun ci/test-names.ts names|compare|skips ... (see the header of this file)");
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}
