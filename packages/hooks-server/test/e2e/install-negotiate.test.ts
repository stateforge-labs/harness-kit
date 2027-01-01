import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { EnvVar, MATRIX, matrixSha256 } from "@stateforge-labs/harness-hooks";
import { startGatewayProxy, type GatewayProxy } from "./gateway-proxy.ts";
import { startServer, type RunningServer } from "./harness.ts";
import { makeNegotiateBundle, MIB, PLATFORM_LIST, sha, TEXT_FILES, type TestBundle } from "./negotiate-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

const manifestOf = async (res: Response): Promise<Record<string, any>> => (await res.json()) as Record<string, any>;

const cleanups: Array<() => unknown> = [];
afterAll(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

interface Served {
  srv: RunningServer;
  gw: GatewayProxy;
  bundle: TestBundle;
  get: (path: string, headers?: Record<string, string>) => Promise<Response>;
  /** Straight to the server with the identity header, so hop-by-hop framing (content-length) is the server's own. */
  direct: (path: string, method?: string) => Promise<Response>;
}

async function serve(bundle: TestBundle = makeNegotiateBundle()): Promise<Served> {
  const srv = await startServer({ [EnvVar.HookAdmission]: "trusted-proxy", [EnvVar.HookInstallDir]: bundle.dir });
  const gw = startGatewayProxy({ target: srv.base });
  cleanups.push(() => gw.stop(), () => srv.stop(), () => bundle.cleanup());
  return {
    srv,
    gw,
    bundle,
    get: (path, headers) => fetch(`${gw.base}/hooks/install/${path}`, { headers }),
    direct: (path, method = "GET") => fetch(`${srv.base}/install/${path}`, { method, headers: { "x-eng-uid": "00000000-0000-4000-8000-000000000001" } }),
  };
}

const EVENTS = ["SessionStart", "SubagentStart", "PreToolUse", "PostToolUse", "SubagentStop"];
const OPENCODE_EVENTS = ["session.created", "tool.execute.before", "tool.execute.after", "session.experimental.idle"];
const query = (q: Record<string, string>): string => `manifest?${new URLSearchParams(q)}`;

interface Wanted {
  transport: string;
  row: string;
}
// ADR 0008: the binary for every Claude event; the shim when the version or the platform does not fit.
const claudeWants = (current: boolean, hasBinary: boolean): Record<string, Wanted> =>
  Object.fromEntries(
    EVENTS.map((event): [string, Wanted] => {
      if (current && hasBinary) {
        if (event === "SessionStart") return [event, { transport: "aot", row: "claude-sessionstart-aot" }];
        return [event, { transport: "aot", row: "claude-tools-aot" }];
      }
      return [event, { transport: "shim", row: "claude-shim" }];
    }),
  );
const codexWants = (current: boolean, hasBinary: boolean): Record<string, Wanted> =>
  Object.fromEntries(EVENTS.map((event): [string, Wanted] => [event, current && hasBinary ? { transport: "aot", row: "codex-aot" } : { transport: "shim", row: "codex-shim" }]));
const opencodeWants = (current: boolean): Record<string, Wanted> =>
  Object.fromEntries(OPENCODE_EVENTS.map((event): [string, Wanted] => [event, current ? { transport: "plugin", row: "opencode-plugin" } : { transport: "shim", row: "opencode-shim" }]));

// `current` is whether the version is at or above the matrix row's minVersion.
const CLAUDE = [
  ["2.1.353", true],
  ["2.1.354", true],
  ["2.2.0", true],
  ["10.0", true],
  ["2.1.352", false],
  ["2.1.353-beta.1", false],
  ["1.0.0", false],
] as const;
const CODEX = [
  ["0.177.4", true],
  ["0.178.0", true],
  ["0.177.3", false],
  ["0.177.4-rc.1", false],
] as const;
const OPENCODE = [
  ["1.18.30", true],
  ["1.19.0", true],
  ["1.18.29", false],
] as const;
const MANAGERS = ["systemd", "none", undefined, "systemd", "launchd"] as const;
const PLATFORM_CASES: Array<[string, string, string | null]> = [
  ...PLATFORM_LIST.map((p): [string, string, string | null] => [p.split("-")[0]!, p.split("-")[1]!, p]),
  ["freebsd", "x64", null],
  ["linux", "riscv64", null],
  ["linux", "ia32", null],
];

const expectedPaths = (platform: string | null, harnesses: { claude?: Record<string, Wanted>; codex?: Record<string, Wanted>; opencode?: Record<string, Wanted> }): string[] => {
  const uses = (w: Record<string, Wanted> | undefined, transport: string): boolean => Object.values(w ?? {}).some((x) => x.transport === transport);
  const paths = ["install.sh"];
  const shim = uses(harnesses.claude, "shim") || uses(harnesses.codex, "shim");
  if (platform !== null) paths.push(`bin/${platform}/harness-hooks.gz`);
  else {
    paths.push("install/helper.mjs");
    if (shim || harnesses.opencode !== undefined) paths.push("bin/harness-hooks", "agent/harness-hooks.mjs");
  }
  if (shim) paths.push("shim/run-shim.sh", "shim/hook-shim.mjs");
  if (harnesses.opencode !== undefined) paths.push("opencode/harness-hooks.js", "opencode/loader.js");
  if (harnesses.codex !== undefined) paths.push("codex/hooks.json.tmpl");
  if (harnesses.claude !== undefined) {
    paths.push("claude-marketplace/.claude-plugin/marketplace.json", "claude-marketplace/harness-hooks/.claude-plugin/plugin.json", "claude-marketplace/harness-hooks/hooks/hooks.json");
    if (uses(harnesses.claude, "shim")) paths.push("claude-marketplace/harness-hooks/shim/run-shim.sh", "claude-marketplace/harness-hooks/shim/hook-shim.mjs");
  }
  return paths.sort();
};

describe("e2e: /install/manifest negotiation", () => {
  test("every harness x version x platform gets the transports and files the matrix gives", async () => {
    const { get, bundle } = await serve();
    let cases = 0;
    for (const [os, arch, platform] of PLATFORM_CASES) {
      // Claude and Codex versions walk their lists in step (the longer list sets the count); OpenCode takes every value with each pair.
      for (let i = 0; i < Math.max(CLAUDE.length, CODEX.length); i++) {
        const [claude, claudeCurrent] = CLAUDE[i % CLAUDE.length]!;
        const [codex, codexCurrent] = CODEX[i % CODEX.length]!;
        for (const [opencode, opencodeCurrent] of OPENCODE) {
          const manager = MANAGERS[cases % MANAGERS.length]!;
          const res = await get(query({ os, arch, claude, codex, opencode, ...(manager === undefined ? {} : { manager }) }));
          expect(res.status).toBe(200);
          const doc = await manifestOf(res);
          const hasBinary = platform !== null;
          const want = {
            claude: claudeWants(claudeCurrent, hasBinary),
            codex: codexWants(codexCurrent, hasBinary),
            opencode: opencodeWants(opencodeCurrent),
          };
          const got = Object.fromEntries(Object.entries(doc.harnesses as Record<string, any>).map(([h, v]) => [h, Object.fromEntries(Object.entries(v.events).map(([e, c]: [string, any]) => [e, { transport: c.transport, row: c.row }]))]));
          expect({ os, arch, claude, codex, opencode, got }).toEqual({ os, arch, claude, codex, opencode, got: want });
          expect(doc.harnesses.claude.version).toBe(claude);
          expect(doc.platform).toBe(platform);
          expect(doc.matrix).toBe(matrixSha256());
          expect(doc.files.map((f: { path: string }) => f.path)).toEqual(expectedPaths(platform, want));
          for (const f of doc.files) {
            const bytes = f.path.startsWith("bin/linux") || f.path.startsWith("bin/darwin") ? bundle.binaries.get(f.path.split("/")[1]!)!.gz : Buffer.from(TEXT_FILES[f.path]!);
            expect(f.sha256).toBe(sha(bytes));
            expect(f.size).toBe(bytes.length);
          }
          cases++;
        }
      }
    }
    expect(cases).toBeGreaterThan(100);
  });

  test("a harness that is absent is left out, and no harness at all gives install.sh and the binary", async () => {
    const { get } = await serve();
    const only = await manifestOf(await get(query({ os: "linux", arch: "x64", codex: "0.177.4" })));
    expect(Object.keys(only.harnesses)).toEqual(["codex"]);
    expect(only.files.map((f: { path: string }) => f.path)).toEqual(["bin/linux-x64/harness-hooks.gz", "codex/hooks.json.tmpl", "install.sh"]);
    const agy = await manifestOf(await get(query({ os: "linux", arch: "x64", antigravity: "1.6.7" })));
    expect(Object.keys(agy.harnesses)).toEqual(["antigravity"]);
    expect(agy.files.map((f: { path: string }) => f.path)).toEqual(["bin/linux-x64/harness-hooks.gz", "install.sh"]);
    const none = await manifestOf(await get(query({ os: "linux", arch: "x64" })));
    expect(none.harnesses).toEqual({});
    expect(none.files.map((f: { path: string }) => f.path)).toEqual(["bin/linux-x64/harness-hooks.gz", "install.sh"]);
    const noneUnknown = await manifestOf(await get("manifest"));
    expect(noneUnknown.platform).toBeNull();
    expect(noneUnknown.files.map((f: { path: string }) => f.path)).toEqual(["install.sh", "install/helper.mjs"]);
    const emptyValue = await manifestOf(await get("manifest?os=linux&arch=x64&claude=&codex=0.177.4"));
    expect(Object.keys(emptyValue.harnesses)).toEqual(["codex"]);
  });

  test("an unknown platform gives platform null, the shim everywhere, and no binary", async () => {
    const { get } = await serve();
    const doc = await manifestOf(await get(query({ os: "plan9", arch: "mips", claude: "2.1.353", codex: "0.177.4" })));
    expect(doc.platform).toBeNull();
    for (const harness of Object.values(doc.harnesses as Record<string, any>)) for (const c of Object.values(harness.events as Record<string, any>)) expect(c.transport).toBe("shim");
    expect(doc.files.some((f: { path: string }) => f.path.startsWith("bin/") && f.path.endsWith(".gz"))).toBe(false);
    expect(doc.files.map((f: { path: string }) => f.path)).toContain("shim/hook-shim.mjs");
  });

  test("a bundle without a platform's binary serves that platform the shim", async () => {
    const { get } = await serve(makeNegotiateBundle({ platforms: ["linux-x64"] }));
    const arm = await manifestOf(await get(query({ os: "darwin", arch: "arm64", claude: "2.1.353" })));
    expect(arm.platform).toBeNull();
    expect(arm.harnesses.claude.events.PreToolUse.transport).toBe("shim");
    expect(arm.harnesses.claude.events.PreToolUse.reason).toContain("no client binary");
    const x64 = await manifestOf(await get(query({ os: "linux", arch: "x64", claude: "2.1.353", manager: "systemd" })));
    expect(x64.harnesses.claude.events.PreToolUse.transport).toBe("aot");
  });

  test("ADR 0008: the tool events use the binary for every client, whatever the manager; the manager only decides the activation", async () => {
    const { get } = await serve();
    const tool = async (q: Record<string, string>) => (await manifestOf(await get(query({ claude: "2.1.353", ...q })))).harnesses.claude.events.PreToolUse;
    const all: Array<Record<string, string>> = [{ os: "linux", arch: "x64", manager: "systemd" }, { os: "linux", arch: "x64", manager: "none" }, { os: "linux", arch: "x64" }, { os: "darwin", arch: "arm64", manager: "systemd" }, { os: "linux", arch: "x64", manager: "launchd" }];
    for (const q of all) {
      const c = await tool(q);
      expect([q, c.transport, c.row]).toEqual([q, "aot", "claude-tools-aot"]);
      expect(c.reason).toContain("claude-tools-aot");
    }
    const doc = await manifestOf(await get(query({ os: "darwin", arch: "arm64", claude: "2.1.353", manager: "systemd" })));
    expect(doc.activation).toBe("none");
    const systemd = await manifestOf(await get(query({ os: "linux", arch: "x64", claude: "2.1.353", manager: "systemd" })));
    expect(systemd.activation).toBe("systemd");
    const text = await (await get("manifest.txt?os=linux&arch=x64&claude=2.1.353&manager=none")).text();
    expect(text.split("\n")).toContain("activation none");
    expect(text.split("\n")).toContain("choice claude PreToolUse aot claude-tools-aot");
    expect(text).not.toContain(" http ");
    expect((await get("manifest?os=linux&arch=x64&manager=systemd&manager=none")).status).toBe(400);
    expect((await get("manifest?os=linux&arch=x64&manager=SYSTEMD")).status).toBe(400);
  });

  test("an old installer's fail=closed changes nothing: the binary for every event (fail-closed Claude installs use the command), no http row exists", async () => {
    const { get } = await serve();
    for (const fail of ["closed", "open"]) {
      const doc = await manifestOf(await get(query({ os: "linux", arch: "x64", claude: "2.1.353", manager: "systemd", fail })));
      expect(doc.activation).toBe("systemd");
      for (const [event, c] of Object.entries(doc.harnesses.claude.events) as Array<[string, { transport: string }]>) {
        expect([event, c.transport]).toEqual([event, "aot"]);
      }
    }
  });

  test("a version below the matrix minimum says why", async () => {
    const { get } = await serve();
    const doc = await manifestOf(await get(query({ os: "linux", arch: "x64", claude: "2.1.352" })));
    expect(doc.harnesses.claude.events.SessionStart.reason).toContain("is older than claude-sessionstart-aot");
  });

  test("a bad value is 400, a good one 200", async () => {
    const { get } = await serve();
    const bad = [
      "claude=latest",
      "claude=2.1.353;rm",
      "claude=2..1",
      "claude=.2",
      "claude=1.2.3.4.5",
      `claude=${"1".repeat(41)}`,
      "claude=2.1.353-%0A",
      "claude=2.1.353&claude=2.1.354",
      "codex=v0.177.4",
      "antigravity=1.6.7&antigravity=1.6.7",
      "opencode=1.0%20",
      "os=li nux",
      `os=${"a".repeat(25)}`,
      "arch=x64&arch=arm64",
      "arch=..%2F..",
    ];
    for (const q of bad) {
      for (const path of ["manifest", "manifest.txt"]) {
        const res = await get(`${path}?${q}`);
        expect([path, q, res.status]).toEqual([path, q, 400]);
      }
    }
    for (const q of ["claude=2", "claude=2.1.353-beta.1", "claude=2.1.353%2Bbuild.5", "claude=1.2.3.4", `claude=${"1".repeat(40)}`]) {
      expect([q, (await get(`manifest?${q}`)).status]).toEqual([q, 200]);
    }
  });

  test("the text form is one record per line and says what the JSON says", async () => {
    const { get } = await serve();
    const q = { os: "linux", arch: "arm64", claude: "2.1.353", codex: "0.177.3", opencode: "1.18.30", antigravity: "1.6.7", manager: "systemd" };
    const json = await manifestOf(await get(query(q)));
    const res = await get(`manifest.txt?${new URLSearchParams(q)}`);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const text = await res.text();
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.slice(0, -1).split("\n");
    const records = { schema: "", version: "", serial: "", platform: "", activation: "", matrix: "" };
    const choices: Record<string, Record<string, { transport: string; row: string }>> = {};
    const files: Array<{ path: string; sha256: string; size: number; unpacked_sha256?: string; unpacked_size?: number }> = [];
    for (const line of lines) {
      let m: RegExpExecArray | null;
      if ((m = /^(schema|version|serial|platform|activation|matrix) ([^ ]+)$/.exec(line))) records[m[1] as keyof typeof records] = m[2]!;
      else if ((m = /^choice (claude|codex|opencode|antigravity) ([A-Za-z.]+) (http|aot|plugin|shim) ([a-z0-9-]+)$/.exec(line))) (choices[m[1]!] ??= {})[m[2]!] = { transport: m[3]!, row: m[4]! };
      else if ((m = /^file ([0-9a-f]{64}) ([0-9]+) ([A-Za-z0-9._\/-]+)$/.exec(line))) files.push({ sha256: m[1]!, size: Number(m[2]), path: m[3]! });
      else if ((m = /^unpacked ([0-9a-f]{64}) ([0-9]+) ([A-Za-z0-9._\/-]+)$/.exec(line))) {
        const f = files.find((x) => x.path === m![3]);
        expect(f).toBeDefined();
        f!.unpacked_sha256 = m[1];
        f!.unpacked_size = Number(m[2]);
      } else throw new Error(`unparseable line: ${line}`);
    }
    expect(records).toEqual({ schema: "2", version: json.version, serial: String(json.serial), platform: json.platform, activation: json.activation, matrix: json.matrix });
    expect(json.activation).toBe("systemd");
    expect(choices.antigravity?.PreInvocation).toEqual({ transport: "aot", row: "antigravity-aot" });
    expect(choices).toEqual(Object.fromEntries(Object.entries(json.harnesses as Record<string, any>).map(([h, v]) => [h, Object.fromEntries(Object.entries(v.events).map(([e, c]: [string, any]) => [e, { transport: c.transport, row: c.row }]))])));
    expect(files).toEqual(json.files);
    expect(files.find((f) => f.path === "bin/linux-arm64/harness-hooks.gz")?.unpacked_size).toBeGreaterThan(0);
    const unknown = await (await get("manifest.txt?os=sunos&arch=sparc&codex=0.177.4")).text();
    expect(unknown.split("\n")).toContain("platform none");
    expect(unknown.split("\n")).toContain("activation none");
  });

  test("activation: systemd for Linux with a binary and a detected user manager, none for darwin (on demand until tested on a Mac) and for no binary", async () => {
    const { get } = await serve();
    const activation = async (os: string, arch: string, manager = "systemd") => (await manifestOf(await get(query({ os, arch, claude: "2.1.353", manager })))).activation;
    expect(await activation("linux", "x64")).toBe("systemd");
    expect(await activation("linux", "arm64")).toBe("systemd");
    expect(await activation("linux", "x64", "none")).toBe("none");
    expect(await activation("darwin", "arm64")).toBe("none");
    expect(await activation("darwin", "x64")).toBe("none");
    expect(await activation("freebsd", "x64")).toBe("none");
  });

  test("the JSON carries the bundle's identity and unpacked fields only for .gz files", async () => {
    const { get } = await serve();
    const doc = await manifestOf(await get(query({ os: "darwin", arch: "x64", claude: "2.1.353" })));
    expect(doc).toMatchObject({ schema: 2, name: "harness-hooks", version: "0.4.0", serial: 161, commit: "0".repeat(40), built_at: "2026-12-18T00:00:00Z", platform: "darwin-x64" });
    for (const f of doc.files) expect("unpacked_sha256" in f).toBe(f.path.endsWith(".gz"));
  });

  test("the reply has the cache headers of the other install files, answers HEAD and If-None-Match, and needs the gateway identity", async () => {
    const { get, gw } = await serve();
    const path = query({ os: "linux", arch: "x64", claude: "2.1.353" });
    for (const p of [path, `manifest.txt?os=linux&arch=x64`]) {
      const res = await get(p);
      expect(res.headers.get("cache-control")).toBe("private, no-cache");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const tag = res.headers.get("etag") ?? "";
      expect(tag).toBe(`"${sha(await res.text())}"`);
      const head = await get(p).then(() => fetch(`${gw.base}/hooks/install/${p}`, { method: "HEAD" }));
      expect(head.status).toBe(200);
      expect(head.headers.get("etag")).toBe(tag);
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      const again = await get(p, { "if-none-match": tag });
      expect(again.status).toBe(304);
      expect(again.headers.get("cache-control")).toBe("private, no-cache");
    }
    gw.identity = null;
    expect((await get(path)).status).toBe(401);
    expect((await get("manifest.txt")).status).toBe(401);
    expect((await fetch(`${gw.base}/hooks/install/${path}`, { method: "POST", body: "{}" })).status).toBe(405);
  });

  test("the old /install/manifest.json is the bundle file without the bin/<platform> entries, and its listed files are served", async () => {
    const { get, bundle } = await serve();
    const res = await get("manifest.json");
    const doc = JSON.parse(await res.text()) as { files: { path: string; platform?: string }[] };
    const full = JSON.parse(readFileSync(join(bundle.dir, "manifest.json"), "utf8")) as { files: { path: string; platform?: string }[] };
    expect(full.files.some((f) => f.platform !== undefined)).toBe(true);
    expect(doc.files.map((f) => f.path)).toEqual(full.files.filter((f) => f.platform === undefined).map((f) => f.path));
    for (const f of doc.files) expect((await get(f.path)).status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect((await get("manifest.json?os=linux&arch=x64&claude=2.1.353")).headers.get("etag")).toBe(res.headers.get("etag"));
  });

  test("a binary streams with its sha256 and size, HEAD and If-None-Match work, and unpacking gives the declared hash", async () => {
    const { get, direct, bundle } = await serve();
    const path = "bin/linux-arm64/harness-hooks.gz";
    const binary = bundle.binaries.get("linux-arm64")!;
    const res = await direct(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe(`"${sha(binary.gz)}"`);
    expect(res.headers.get("content-length")).toBe(String(binary.gz.length));
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.length).toBe(binary.gz.length);
    expect(sha(bytes)).toBe(sha(binary.gz));
    expect(sha(gunzipSync(bytes))).toBe(sha(binary.unpacked));
    const head = await direct(path, "HEAD");
    expect(head.headers.get("content-length")).toBe(String(binary.gz.length));
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    const cached = await get(path, { "if-none-match": `"${sha(binary.gz)}"` });
    expect(cached.status).toBe(304);
    expect((await cached.arrayBuffer()).byteLength).toBe(0);
    expect((await get(path, { "if-none-match": '"other"' })).status).toBe(200);
  });

  test("a binary larger than the in-memory cap loads and streams in full", async () => {
    const big = 33 * MIB;
    const bundle = makeNegotiateBundle({ platforms: ["linux-x64"], binaryBytes: MIB, rawBinaryBytes: big });
    const { direct } = await serve(bundle);
    const path = "bin/linux-x64/harness-hooks.gz";
    expect(statSync(join(bundle.dir, path)).size).toBe(big);
    const res = await direct(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(big));
    const reader = res.body!.getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
    }
    expect(total).toBe(big);
    // A text file over the cap still refuses the whole bundle: the cap holds for in-memory files.
    const refusing = makeNegotiateBundle({ platforms: ["linux-x64"], binaryBytes: MIB });
    writeFileSync(join(refusing.dir, "opencode", "loader.js"), Buffer.alloc(33 * MIB));
    const refused = await startServer({ [EnvVar.HookAdmission]: "trusted-proxy", [EnvVar.HookInstallDir]: refusing.dir });
    cleanups.push(() => refused.stop(), () => refusing.cleanup());
    const gw = startGatewayProxy({ target: refused.base });
    cleanups.push(() => gw.stop());
    expect((await fetch(`${gw.base}/hooks/install/manifest?claude=2.1.353`)).status).toBe(404);
  });

  test("a binary that differs from its manifest entry, or has no unpacked fields, stops the bundle from being served", async () => {
    const wrong = makeNegotiateBundle({ platforms: ["linux-x64"] });
    writeFileSync(join(wrong.dir, "bin", "linux-x64", "harness-hooks.gz"), Buffer.from("changed"));
    const noUnpacked = makeNegotiateBundle({ platforms: ["linux-x64"] });
    const manifestFile = join(noUnpacked.dir, "manifest.json");
    const doc = JSON.parse(readFileSync(manifestFile, "utf8"));
    for (const f of doc.files) delete f.unpacked_sha256, delete f.unpacked_size;
    writeFileSync(manifestFile, JSON.stringify(doc));
    for (const bundle of [wrong, noUnpacked]) {
      const { get } = await serve(bundle);
      expect((await get("manifest.json")).status).toBe(404);
      expect((await get("manifest")).status).toBe(404);
    }
    rmSync(wrong.dir, { recursive: true, force: true });
  });

  test("the log line for a negotiation holds labels only", async () => {
    const { get, srv } = await serve();
    await get(query({ os: "linux", arch: "x64", claude: "2.1.353", codex: "0.177.3", manager: "systemd" }));
    await get(`manifest?claude=bad`);
    const lines = await waitForLog(srv.logFile, 2);
    const ok = lines.find((l) => l.status === 200 && l.file === "manifest");
    expect(ok).toMatchObject({ route: "install", method: "GET", platform: "linux-x64", harness_versions: { claude: "2.1.353", codex: "0.177.3" }, transports: ["aot", "shim"] });
    expect(lines.find((l) => l.status === 400)).toMatchObject({ route: "install", file: "manifest" });
    expect(JSON.stringify(lines)).not.toContain("authorization");
  });

  test("the matrix rows carry source, checked version, token path, failure text and latency", () => {
    for (const row of MATRIX) {
      expect(row.source.url).toMatch(/^https:\/\//);
      expect(row.source.accessed).toBe("2026-12-18");
      expect(row.checkedVersion).toMatch(/^[0-9]+(\.[0-9]+)+$/);
      expect(row.token.length).toBeGreaterThan(10);
      expect(row.failure.length).toBeGreaterThan(10);
      expect(row.latency.p95Ms).toBeGreaterThanOrEqual(row.latency.p50Ms);
      expect(row.latency.study).toContain("R-2026-12-18-03");
      expect(["measured", "derived"]).toContain(row.latency.kind);
    }
    expect(new Set(MATRIX.map((r) => r.id)).size).toBe(MATRIX.length);
  });
});

async function waitForLog(file: string, count: number): Promise<Array<Record<string, any>>> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    let lines: Array<Record<string, any>> = [];
    try {
      lines = readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      // not written yet
    }
    if (lines.length >= count || Date.now() > deadline) return lines;
    await Bun.sleep(50);
  }
}
