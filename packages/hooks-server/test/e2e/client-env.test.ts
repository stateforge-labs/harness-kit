import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageVersion, shimPath } from "@stateforge-labs/harness-hooks";
import { eventually, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

const [MAJOR, MINOR] = packageVersion().split(".").map(Number) as [number, number];
const SAME_MINOR = `${MAJOR}.${MINOR}.9+12`;
const OLDER = `${MAJOR}.${MINOR + 1}.0+3`;
const KILL_DEADLINE_MS = 25_000;
const HELPER_JWT_EXP = Math.floor(Date.now() / 1000) + 3600;

const root = mkdtempSync(join(tmpdir(), "client-env-"));
let server: RunningServer;
beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server.stop();
  rmSync(root, { recursive: true, force: true });
});

const sessionStart = (id: string) => JSON.stringify(variant(fixture("claude", "SessionStart"), {}, id));

async function runShim(shim: string, env: Record<string, string>, stdin: string): Promise<{ stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, shim, "--harness", "claude"], { env, stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), KILL_DEADLINE_MS);
  await proc.exited;
  clearTimeout(timer);
  return { stdout: (await new Response(proc.stdout).text()).trim(), stderr: await new Response(proc.stderr).text() };
}

/** A fresh config home holding `client.env`, with the layout the contract names. */
function configHome(content: string, mode = 0o600): { home: string; file: string } {
  const home = mkdtempSync(join(root, "cfg-"));
  const dir = join(home, "harness-hooks");
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, "client.env");
  writeFileSync(file, content);
  chmodSync(file, mode);
  return { home, file };
}

const logged = (id: string) =>
  eventually(async () => {
    const f = Bun.file(server.logFile);
    const line = ((await f.exists()) ? await f.text() : "").split("\n").find((l) => l.includes(`"session_id":"${id}"`));
    return line ? (JSON.parse(line) as Record<string, unknown>) : undefined;
  });

const neverLogged = async (id: string) => {
  await Bun.sleep(300);
  const f = Bun.file(server.logFile);
  expect(((await f.exists()) ? await f.text() : "").includes(`"${id}"`)).toBe(false);
};

async function bundledShim(version: string): Promise<string> {
  const out = join(root, `shim-${crypto.randomUUID()}`);
  const built = await Bun.build({ entrypoints: [shimPath], outdir: out, target: "node", format: "esm", define: { __HARNESS_HOOKS_VERSION__: JSON.stringify(version) } });
  expect(built.success).toBe(true);
  return join(out, "hook-shim.js");
}

describe("e2e: client.env and the client version", () => {
  test("a shim with an empty environment and only client.env reaches the server; the log line has client_version", async () => {
    const id = `ce-${crypto.randomUUID()}`;
    const { home } = configHome(`# comment\n\nHOOK_URL=${server.base}\nHOOK_TOKEN=ignored\nOTHER=1\n`);
    const out = await runShim(shimPath, { XDG_CONFIG_HOME: home }, sessionStart(id));
    expect(JSON.parse(out.stdout)).toBeTypeOf("object");
    const line = await logged(id);
    expect(line.client_version).toBe(`${packageVersion()}+dev`);
    expect(line.client_skew).toBe(false);
  });

  test("HOOK_CLIENT_ENV names the file, and the process environment wins over it", async () => {
    const id = `ce-${crypto.randomUUID()}`;
    const { file } = configHome(`HOOK_URL=http://127.0.0.1:1\n`);
    await runShim(shimPath, { HOOK_CLIENT_ENV: file, HOOK_URL: server.base }, sessionStart(id));
    await logged(id);
  });

  test("a build-time version is sent; a different minor gives client_skew true, the same minor false", async () => {
    const older = `ce-${crypto.randomUUID()}`;
    const same = `ce-${crypto.randomUUID()}`;
    const env = { HOOK_URL: server.base };
    await runShim(await bundledShim(OLDER), env, sessionStart(older));
    await runShim(await bundledShim(SAME_MINOR), env, sessionStart(same));
    const a = await logged(older);
    expect(a.client_version).toBe(OLDER);
    expect(a.client_skew).toBe(true);
    const b = await logged(same);
    expect(b.client_version).toBe(SAME_MINOR);
    expect(b.client_skew).toBe(false);
  });

  test("a client header that is not a version is not logged", async () => {
    const id = `ce-${crypto.randomUUID()}`;
    const res = await fetch(`${server.base}/hook/claude`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hook-client": "harness-hooks/SECRET-prompt text" },
      body: sessionStart(id),
    });
    expect(res.status).toBe(200);
    const line = await logged(id);
    expect(line.client_version).toBeUndefined();
    expect(JSON.stringify(line)).not.toContain("SECRET");
  });

  test("a client.env that is a symlink is ignored, and the shim answers {}", async () => {
    const id = `ce-${crypto.randomUUID()}`;
    const real = configHome(`HOOK_URL=${server.base}\n`);
    const home = mkdtempSync(join(root, "cfg-"));
    mkdirSync(join(home, "harness-hooks"), { mode: 0o700 });
    symlinkSync(real.file, join(home, "harness-hooks", "client.env"));
    const out = await runShim(shimPath, { XDG_CONFIG_HOME: home }, sessionStart(id));
    expect(out.stdout).toBe("{}");
    await neverLogged(id);
  });

  test("a client.env that others can write is ignored, and the shim answers {}", async () => {
    const id = `ce-${crypto.randomUUID()}`;
    const { home } = configHome(`HOOK_URL=${server.base}\n`, 0o666);
    expect((await runShim(shimPath, { XDG_CONFIG_HOME: home }, sessionStart(id))).stdout).toBe("{}");
    const group = configHome(`HOOK_URL=${server.base}\n`, 0o620);
    expect((await runShim(shimPath, { XDG_CONFIG_HOME: group.home }, sessionStart(id))).stdout).toBe("{}");
    await neverLogged(id);
  });

  test("a client.env in a directory others can write is ignored, and the shim answers {}", async () => {
    const id = `ce-${crypto.randomUUID()}`;
    const { home } = configHome(`HOOK_URL=${server.base}\n`);
    chmodSync(join(home, "harness-hooks"), 0o777);
    expect((await runShim(shimPath, { XDG_CONFIG_HOME: home }, sessionStart(id))).stdout).toBe("{}");
    await neverLogged(id);
  });

  test("a value with $(...) stays a literal and is never run", async () => {
    const marker = join(root, `marker-${crypto.randomUUID()}`);
    const { home } = configHome(`HOOK_URL=${server.base}/$(touch ${marker})\nHOOK_RUNTIME=\`touch ${marker}\`\nHOOK_SHIM_ENV_HEADERS=A=$(touch ${marker})\n`);
    const out = await runShim(shimPath, { XDG_CONFIG_HOME: home }, sessionStart(`ce-${crypto.randomUUID()}`));
    expect(out.stdout).toBe("{}");
    await Bun.sleep(200);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("e2e: with a header helper, a static token never authenticates", () => {
  let upstream: ReturnType<typeof Bun.serve>;
  const seen: Array<Record<string, string>> = [];
  beforeAll(() => {
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seen.push(Object.fromEntries(req.headers.entries()));
        return Response.json({});
      },
    });
  });
  afterAll(() => upstream.stop(true));

  const helperWith = (json: string): string => `printf '%s' '${json}'`;
  const jwt = () => `h.${Buffer.from(JSON.stringify({ exp: HELPER_JWT_EXP })).toString("base64url")}.s`;

  test("only the helper's authorization is sent, the static token from the environment is not", async () => {
    seen.length = 0;
    const cache = mkdtempSync(join(root, "cache-"));
    chmodSync(cache, 0o700);
    await runShim(
      shimPath,
      { HOOK_URL: `http://127.0.0.1:${upstream.port}`, HOOK_TOKEN: "static-secret", HOOK_HEADERS_CACHE_DIR: cache, HOOK_HEADERS_HELPER: helperWith(`{"authorization":"Bearer ${jwt()}"}`) },
      sessionStart("ce-helper-auth"),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.authorization).toBe(`Bearer ${jwt()}`);
    expect(JSON.stringify(seen)).not.toContain("static-secret");
  });

  test("a helper that prints no authorization header leaves the call without one", async () => {
    seen.length = 0;
    const cache = mkdtempSync(join(root, "cache-"));
    chmodSync(cache, 0o700);
    await runShim(
      shimPath,
      { HOOK_URL: `http://127.0.0.1:${upstream.port}`, HOOK_TOKEN: "static-secret", HOOK_HEADERS_CACHE_DIR: cache, HOOK_HEADERS_HELPER: helperWith(`{"x-eng-uid":"u1"}`) },
      sessionStart("ce-helper-noauth"),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.authorization).toBeUndefined();
    expect(seen[0]?.["x-eng-uid"]).toBe("u1");
    expect(JSON.stringify(seen)).not.toContain("static-secret");
  });

  test("HOOK_TOKEN in client.env is not read: nothing authenticates the call", async () => {
    seen.length = 0;
    const { home } = configHome(`HOOK_URL=http://127.0.0.1:${upstream.port}\nHOOK_TOKEN=file-secret\n`);
    await runShim(shimPath, { XDG_CONFIG_HOME: home }, sessionStart("ce-file-token"));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.authorization).toBeUndefined();
  });

  test("without a helper the static token is still sent", async () => {
    seen.length = 0;
    await runShim(shimPath, { HOOK_URL: `http://127.0.0.1:${upstream.port}`, HOOK_TOKEN: "static-secret" }, sessionStart("ce-no-helper"));
    expect(seen[0]?.authorization).toBe("Bearer static-secret");
  });
});
