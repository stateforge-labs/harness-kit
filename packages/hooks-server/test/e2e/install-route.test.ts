import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EnvVar } from "@stateforge-labs/harness-hooks";
import { startGatewayProxy, type GatewayProxy } from "./gateway-proxy.ts";
import { eventually, refusesToStart, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { startCapturingServer } from "./policy-kit.ts";

const PROXY_MODE = { [EnvVar.HookAdmission]: "trusted-proxy" };
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const cleanups: Array<() => unknown> = [];
afterAll(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

const FILES: Record<string, string> = {
  "install.sh": "#!/bin/sh\necho installing\n",
  "shim/run-shim.sh": "#!/bin/sh\nexec true\n",
  "shim/hook-shim.mjs": "export const shim = 1;\n",
  "codex/hooks.json.tmpl": '{"hooks":"@STATE@"}\n',
  "claude-marketplace/.claude-plugin/marketplace.json": '{"name":"harness-hooks"}\n',
};

/** A fixture bundle written to a temp dir: manifest per the G11 contract, plus a signature file with fixed bytes. */
function makeBundle(files: Record<string, string> = FILES): string {
  const dir = mkdtempSync(join(tmpdir(), "install-bundle-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  const manifest = {
    schema: 1,
    name: "harness-hooks",
    version: "0.4.0",
    serial: 12,
    commit: "0".repeat(40),
    built_at: "2026-12-18T00:00:00Z",
    not_after: "2027-03-18T00:00:00Z",
    files: Object.entries(files)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, body]) => ({ path, sha256: sha(body), size: Buffer.byteLength(body) })),
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(dir, "manifest.json.sig"), "-----BEGIN SSH SIGNATURE-----\nfixture\n-----END SSH SIGNATURE-----\n");
  return dir;
}

interface Served {
  srv: RunningServer;
  gw: GatewayProxy;
  dir: string;
  url: (path: string) => string;
}

async function serve(env: Record<string, string> = {}, dir = makeBundle()): Promise<Served> {
  const srv = await startServer({ ...PROXY_MODE, [EnvVar.HookInstallDir]: dir, ...env });
  const gw = startGatewayProxy({ target: srv.base });
  cleanups.push(() => gw.stop(), () => srv.stop());
  return { srv, gw, dir, url: (path) => `${gw.base}/hooks/install/${path}` };
}

const bytesOf = async (res: Response) => new Uint8Array(await res.arrayBuffer());

/** A request with the exact path given, which `fetch` would normalise away. */
function raw(base: string, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("e2e: /install through the gateway proxy", () => {
  test("each listed file, the manifest and the signature are served byte-equal, and HEAD gives the same headers without a body", async () => {
    const { url, dir } = await serve();
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    const paths = ["manifest.json", "manifest.json.sig", ...manifest.files.map((f: { path: string }) => f.path)];
    expect(paths).toHaveLength(Object.keys(FILES).length + 2);
    for (const path of paths) {
      const want = readFileSync(join(dir, path));
      const get = await fetch(url(path));
      expect(get.status).toBe(200);
      expect(Buffer.from(await bytesOf(get)).equals(want)).toBe(true);
      expect(get.headers.get("etag")).toBe(`"${sha(want)}"`);
      const head = await fetch(url(path), { method: "HEAD" });
      expect(head.status).toBe(200);
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      for (const name of ["etag", "cache-control", "content-type", "content-length"]) expect(head.headers.get(name)).toBe(get.headers.get(name));
      expect(head.headers.get("content-length")).toBe(String(want.byteLength));
    }
  });

  test("cache-control is private, no-cache on every file: authenticated, un-versioned paths are never stored by a shared cache", async () => {
    const { url } = await serve();
    for (const path of ["manifest.json", "manifest.json.sig", ...Object.keys(FILES)]) {
      const cache = (await fetch(url(path))).headers.get("cache-control");
      expect({ path, cache }).toEqual({ path, cache: "private, no-cache" });
    }
    const tag = (await fetch(url("install.sh"))).headers.get("etag") ?? "";
    const revalidated = await fetch(url("install.sh"), { headers: { "if-none-match": tag } });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get("cache-control")).toBe("private, no-cache");
  });

  test("If-None-Match with the ETag gets 304 and no body; another tag gets the file", async () => {
    const { url } = await serve();
    const tag = (await fetch(url("install.sh"))).headers.get("etag") ?? "";
    expect(tag).toMatch(/^"[0-9a-f]{64}"$/);
    for (const header of [tag, `W/${tag}`, `"other", ${tag}`, "*"]) {
      const res = await fetch(url("install.sh"), { headers: { "if-none-match": header } });
      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(tag);
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    }
    expect((await fetch(url("install.sh"), { headers: { "if-none-match": '"other"' } })).status).toBe(200);
  });

  test("a bodyless GET with the gateway identity headers and no content type gets 200", async () => {
    const { url } = await serve();
    const res = await fetch(url("install.sh"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(FILES["install.sh"]!);
  });

  test("without the identity a GET is refused like /hook, and nothing is read from a bearer header", async () => {
    const { srv, gw, url } = await serve();
    const hook = (base: string) => fetch(`${base}/hook/claude`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(variant(fixture("claude", "SessionStart"), {}, "ir-1")) });
    gw.identity = null;
    const refusedHook = await hook(`${gw.base}/hooks`);
    const refusedInstall = await fetch(url("install.sh"));
    expect(refusedHook.status).toBe(401);
    expect(refusedInstall.status).toBe(401);
    expect(await refusedInstall.text()).toBe(await refusedHook.text());
    expect((await fetch(url("manifest.json"), { method: "HEAD" })).status).toBe(401);

    const keeping = startGatewayProxy({ target: srv.base, identity: null, keepAuthorization: true });
    cleanups.push(() => keeping.stop());
    const bearer = await fetch(`${keeping.base}/hooks/install/install.sh`, { headers: { authorization: "Bearer anything-at-all" } });
    expect(bearer.status).toBe(401);
    const direct = await fetch(`${srv.base}/install/install.sh`, { headers: { authorization: "Bearer anything-at-all" } });
    expect(direct.status).toBe(401);
    const empty = await fetch(`${srv.base}/install/install.sh`, { headers: { "x-eng-uid": "  " } });
    expect(empty.status).toBe(401);
  });

  test("unknown paths, traversal, encoded traversal, absolute paths and unlisted files give 404", async () => {
    const dir = makeBundle();
    writeFileSync(join(dir, "stray.txt"), "not in the manifest\n");
    const { srv, url } = await serve({}, dir);
    for (const path of ["nope", "stray.txt", "shim", "shim/", "install.sh/", "Install.sh", "install.sh%00", "shim%2Frun-shim.sh"]) {
      expect((await fetch(url(path))).status).toBe(404);
    }
    const identity = { "x-eng-uid": "00000000-0000-4000-8000-000000000001" };
    for (const path of [
      "/install/../manifest.json",
      "/install/%2e%2e/etc/passwd",
      "/install/..%2f..%2fetc/passwd",
      "/install/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
      "/install/shim/..%5cinstall.sh",
      "/install//etc/passwd",
      "/install/%2Fetc%2Fpasswd",
      "/install/",
      "/install",
    ]) {
      const res = await raw(srv.base, path, identity);
      expect([path, res.status]).toEqual([path, 404]);
      expect(res.body).not.toContain("root:");
    }
    const viaProxy = new URL((await serve({}, dir)).gw.base);
    for (const path of ["/hooks/install/..%2f..%2fetc%2fpasswd", "/hooks/install/%2e%2e/%2e%2e/etc/passwd", "/hooks/install//etc/passwd"]) {
      const res = await raw(`http://${viaProxy.host}`, path);
      expect([path, res.status]).toEqual([path, 404]);
    }
  });

  test("other methods give 405", async () => {
    const { url } = await serve();
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await fetch(url("install.sh"), { method, headers: { "content-type": "application/json" }, body: "{}" });
      expect([method, res.status]).toEqual([method, 405]);
    }
    expect((await fetch(url("nope"), { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBe(405);
  });

  test("with HOOK_INSTALL_DIR unset /install answers 404 and /hook still works", async () => {
    const srv = await startServer(PROXY_MODE);
    const gw = startGatewayProxy({ target: srv.base });
    cleanups.push(() => gw.stop(), () => srv.stop());
    expect((await fetch(`${gw.base}/hooks/install/install.sh`)).status).toBe(404);
    expect((await fetch(`${gw.base}/hooks/install/manifest.json`)).status).toBe(404);
    const hook = await fetch(`${gw.base}/hooks/hook/claude`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(variant(fixture("claude", "SessionStart"), {}, "ir-2")) });
    expect(hook.status).toBe(200);
  });

  test("the loopback and token admissions serve /install too, with a GET that has no content type", async () => {
    const loopback = await startServer({ [EnvVar.HookInstallDir]: makeBundle() });
    const guarded = await startServer({ [EnvVar.HookInstallDir]: makeBundle(), [EnvVar.HookToken]: "ir-token-value" });
    cleanups.push(() => loopback.stop(), () => guarded.stop());
    expect((await fetch(`${loopback.base}/install/install.sh`)).status).toBe(200);
    expect((await fetch(`${loopback.base}/install/install.sh`, { headers: { host: "gateway.example" } })).status).toBe(403);
    expect((await fetch(`${guarded.base}/install/install.sh`)).status).toBe(401);
    expect((await fetch(`${guarded.base}/install/install.sh`, { headers: { authorization: "Bearer ir-token-value" } })).status).toBe(200);
  });
});

describe("e2e: the bundle check at start", () => {
  test("a changed bundle file gives 404 on /install, one error is logged, and /hook and /healthz keep working", async () => {
    const dir = makeBundle();
    writeFileSync(join(dir, "shim/hook-shim.mjs"), "export const shim = 2; // changed\n");
    const srv = await startCapturingServer({ ...PROXY_MODE, [EnvVar.HookInstallDir]: dir, [EnvVar.HookLogFile]: "-" });
    const gw = startGatewayProxy({ target: srv.base });
    const ask = (path: string) => fetch(`${gw.base}/hooks/install/${path}`);
    expect((await ask("manifest.json")).status).toBe(404);
    expect((await ask("install.sh")).status).toBe(404);
    expect((await ask("shim/hook-shim.mjs")).status).toBe(404);
    const hook = await fetch(`${gw.base}/hooks/hook/claude`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(variant(fixture("claude", "SessionStart"), {}, "ir-3")) });
    expect(hook.status).toBe(200);
    expect(await (await fetch(`${gw.base}/hooks/healthz`)).text()).toBe("ok");
    await gw.stop();
    const out = await srv.stop();
    const errors = out.stderr.split("\n").filter((line) => line.includes(EnvVar.HookInstallDir));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("shim/hook-shim.mjs");
    expect(out.stdout).not.toContain('"route":"install"');
  });

  test("a missing manifest, a missing file, a missing directory or a bad manifest gives the same refusal", async () => {
    const noManifest = makeBundle();
    rmSync(join(noManifest, "manifest.json"));
    const missingFile = makeBundle();
    rmSync(join(missingFile, "install.sh"));
    const missingDir = join(tmpdir(), `install-bundle-absent-${crypto.randomUUID()}`);
    const badManifest = makeBundle();
    writeFileSync(join(badManifest, "manifest.json"), JSON.stringify({ schema: 1, version: "0.4.0", serial: 1, files: [{ path: "../etc/passwd", sha256: "0".repeat(64), size: 1 }] }));
    for (const dir of [noManifest, missingFile, missingDir, badManifest]) {
      const { srv, gw, url } = await serve({}, dir);
      expect((await fetch(url("install.sh"))).status).toBe(404);
      expect((await fetch(url("manifest.json"))).status).toBe(404);
      expect((await fetch(`${gw.base}/hooks/healthz`)).status).toBe(200);
      expect(srv.port).toBeGreaterThan(0);
    }
  });

  test("a bundle that checks out is served", async () => {
    const { url } = await serve();
    expect((await fetch(url("install.sh"))).status).toBe(200);
  });

  test("a relative HOOK_INSTALL_DIR is refused at start", async () => {
    const r = await refusesToStart({ [EnvVar.HookInstallDir]: "install" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(EnvVar.HookInstallDir);
  });
});

describe("e2e: the log and the settings", () => {
  test("one log line per request, with no header value", async () => {
    const { srv, gw, url } = await serve();
    const secrets = ["ir-secret-bearer-1f9a", "ir-secret-cookie-77c1", "ir-secret-uid-0b3d", "ir-secret-agent-4e22"];
    await fetch(url("install.sh"), { headers: { cookie: secrets[1]!, "user-agent": secrets[3]!, "x-hook-client": secrets[3]! } });
    await fetch(url("shim/hook-shim.mjs"), { method: "HEAD" });
    await fetch(url("install.sh"), { headers: { "if-none-match": "*" } });
    await fetch(url("nope"));
    await fetch(url("install.sh"), { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    gw.identity = { uid: secrets[2]! };
    await fetch(url("manifest.json"), { headers: { authorization: `Bearer ${secrets[0]}` } });
    gw.identity = null;
    await fetch(url("install.sh"), { headers: { authorization: `Bearer ${secrets[0]}` } });
    const lines = await eventually(async () => {
      const text = await Bun.file(srv.logFile).text().catch(() => "");
      const found = text.split("\n").filter((l) => l !== "");
      return found.length >= 7 ? found : undefined;
    });
    expect(lines).toHaveLength(7);
    const entries = lines.map((l) => JSON.parse(l));
    expect(entries.map((e) => [e.method, e.file, e.status])).toEqual([
      ["GET", "install.sh", 200],
      ["HEAD", "shim/hook-shim.mjs", 200],
      ["GET", "install.sh", 304],
      ["GET", null, 404],
      ["POST", "install.sh", 405],
      ["GET", "manifest.json", 200],
      ["GET", "install.sh", 401],
    ]);
    for (const entry of entries) {
      expect(entry.route).toBe("install");
      expect(entry.version).toBe("0.4.0+12");
      expect(Object.keys(entry).sort()).toEqual(["file", "method", "route", "status", "ts", "version"]);
    }
    const all = lines.join("\n");
    for (const secret of secrets) expect(all).not.toContain(secret);
  });

  test("a request for an unlisted path logs a null file, not the path", async () => {
    const { srv, url } = await serve();
    const probe = "ir-attacker-chosen-path";
    await fetch(url(probe));
    const text = await eventually(async () => {
      const t = await Bun.file(srv.logFile).text().catch(() => "");
      return t.includes('"route":"install"') ? t : undefined;
    });
    expect(text).not.toContain(probe);
  });

  test("HOOK_ADMISSION=trusted-proxy with HOOK_TOKEN set exits 2 and names both settings", async () => {
    const r = await refusesToStart({ [EnvVar.HookAdmission]: "trusted-proxy", [EnvVar.HookToken]: "ir-static-token" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(EnvVar.HookAdmission);
    expect(r.stderr).toContain(EnvVar.HookToken);
    expect(r.stderr).not.toContain("ir-static-token");
  });
});
