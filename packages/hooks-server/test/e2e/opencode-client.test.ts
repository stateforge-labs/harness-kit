import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import plugin from "@stateforge-labs/harness-hooks/opencode-plugin";
import { EnvVar, opencodePluginPath, setEnv as setKnownEnv, type EnvVarName } from "@stateforge-labs/harness-hooks";
import { eventually, startServer, type RunningServer } from "./harness.ts";
import { uidOf } from "./policy-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

type Hook = (input: unknown) => Promise<void>;
const UID = uidOf("opencode-client");
const LOADER = join(import.meta.dir, "..", "..", "..", "hooks", "clients", "opencode", "loader.js");
const FAIL_OPEN_CEILING_MS = 5_000;
const setEnv = (values: Record<string, string | undefined>): (() => void) => setKnownEnv(values as Partial<Record<EnvVarName, string | undefined>>);
const DAY_S = 86_400;
const RETRY_S = 900;
const jwt = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.s`;

const root = mkdtempSync(join(tmpdir(), "oc-client-"));
const restores: Array<() => void> = [];
let proxy: RunningServer;

beforeAll(async () => {
  proxy = await startServer({ [EnvVar.HookAdmission]: "trusted-proxy" });
});
afterAll(async () => {
  await proxy.stop();
  while (restores.length) restores.pop()!();
  rmSync(root, { recursive: true, force: true });
});

function fakeCtx() {
  const hooks = new Map<string, Hook>();
  const area = (name: string) => ({ hook: (hookName: string, fn: Hook) => void hooks.set(`${name}.${hookName}`, fn) });
  const ctx = {
    tool: area("tool"),
    permission: area("permission"),
    session: area("session"),
    event: { subscribe: async () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => undefined); } }) },
  };
  return { ctx, hooks };
}

const fresh = (name: string): string => {
  const dir = mkdtempSync(join(root, `${name}-`));
  chmodSync(dir, 0o700);
  return dir;
};

/** Points every client setting at a private sandbox, so a developer's own install is never touched. */
function sandbox(env: Record<string, string | undefined> = {}): { data: string; cache: string } {
  const data = fresh("data");
  const cache = fresh("cache");
  restores.push(
    setEnv({
      [EnvVar.XdgDataHome]: data,
      [EnvVar.ClientEnvFile]: join(data, "none.env"),
      [EnvVar.HeadersCacheDir]: cache,
      [EnvVar.HookToken]: undefined,
      [EnvVar.HeadersHelper]: undefined,
      [EnvVar.ShimEnvHeaders]: undefined,
      [EnvVar.RefreshIntervalS]: undefined,
      [EnvVar.PluginTimeoutMs]: undefined,
      [EnvVar.HookUrl]: proxy.base,
      ...env,
    }),
  );
  return { data, cache };
}

function script(name: string, body: string): string {
  const file = join(root, `${name}-${crypto.randomUUID()}.sh`);
  writeFileSync(file, body, { mode: 0o700 });
  return `sh ${file}`;
}

const lines = (file: string): number => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0);

const logged = (id: string) =>
  eventually(async () => {
    const f = Bun.file(proxy.logFile);
    const line = ((await f.exists()) ? await f.text() : "").split("\n").find((l) => l.includes(`"session_id":"${id}"`));
    return line ? (JSON.parse(line) as Record<string, any>) : undefined;
  });

const toolCall = (hooks: Map<string, Hook>, sessionID: string) =>
  hooks.get("tool.execute.before")!({ tool: "shell", sessionID, agent: "build", messageID: "m", id: "c", input: { command: "echo hi" } });

describe("e2e: the opencode plugin with a header helper (trusted-proxy server)", () => {
  test("the helper's headers, the claim headers and the client version reach the server", async () => {
    const seen: Array<Record<string, string>> = [];
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (seen.push(Object.fromEntries(req.headers.entries())), Response.json({})) });
    try {
      sandbox({
        [EnvVar.HookUrl]: `http://127.0.0.1:${upstream.port}`,
        [EnvVar.HookToken]: "static-secret",
        [EnvVar.HeadersHelper]: script("h", `printf '%s' '{"x-eng-uid":"${UID}","authorization":"Bearer ${jwt}"}'\n`),
        [EnvVar.ShimEnvHeaders]: "OCC_PROJECT=project,OCC_ROLE=role",
        OCC_PROJECT: "p1",
        OCC_ROLE: "lead",
      });
      const { ctx, hooks } = fakeCtx();
      await plugin.setup(ctx as never);
      await toolCall(hooks, "occ-1");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ "x-eng-uid": UID, authorization: `Bearer ${jwt}`, "x-hook-project": "p1", "x-hook-role": "lead" });
      expect(seen[0]?.["x-hook-client"]).toMatch(/^harness-hooks\/\d+\.\d+\.\d+\+dev$/);
      expect(JSON.stringify(seen)).not.toContain("static-secret");
    } finally {
      restores.push(setEnv({ OCC_PROJECT: undefined, OCC_ROLE: undefined }));
      await upstream.stop(true);
    }
  });

  test("the real server admits the helper's identity and logs the client version", async () => {
    const counts = join(root, `count-${crypto.randomUUID()}`);
    sandbox({ [EnvVar.HeadersHelper]: script("h", `echo run >> ${counts}\nprintf '%s' '{"x-eng-uid":"${UID}","authorization":"Bearer ${jwt}"}'\n`) });
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    await toolCall(hooks, "occ-2");
    await toolCall(hooks, "occ-2b");
    const line = await logged("occ-2");
    expect(line.client_version).toMatch(/^\d+\.\d+\.\d+\+dev$/);
    await logged("occ-2b");
    expect(lines(counts)).toBe(1);
  });

  test("a 401 empties the cache, so the next call runs the helper again", async () => {
    const counts = join(root, `count-${crypto.randomUUID()}`);
    sandbox({ [EnvVar.HeadersHelper]: script("h", `echo run >> ${counts}\nprintf '%s' '{"authorization":"Bearer ${jwt}"}'\n`) });
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    await toolCall(hooks, "occ-3");
    expect(lines(counts)).toBe(1);
    await toolCall(hooks, "occ-3");
    expect(lines(counts)).toBe(2);
    expect(await Bun.file(proxy.logFile).text()).not.toContain("occ-3");
  });

  test("a helper that hangs gives a fail-open answer within HOOK_PLUGIN_TIMEOUT_MS", async () => {
    sandbox({ [EnvVar.HeadersHelper]: "sleep 30", [EnvVar.PluginTimeoutMs]: "300" });
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    const t = performance.now();
    await toolCall(hooks, "occ-4");
    expect(performance.now() - t).toBeLessThan(FAIL_OPEN_CEILING_MS);
    expect(await Bun.file(proxy.logFile).text()).not.toContain("occ-4");
  });
});

describe("e2e: the opencode loader", () => {
  const load = async () => (await import(pathToFileURL(LOADER).href)).default as { setup(ctx: unknown): Promise<void> };

  test("with current missing it sets up without an error and forwards nothing", async () => {
    sandbox();
    const { ctx, hooks } = fakeCtx();
    await expect((await load()).setup(ctx)).resolves.toBeUndefined();
    expect(hooks.size).toBe(0);
  });

  test("with current pointing at an empty directory it sets up without an error and forwards nothing", async () => {
    const { data } = sandbox();
    const state = join(data, "harness-hooks");
    mkdirSync(join(state, "versions", "1"), { recursive: true });
    symlinkSync(join(state, "versions", "1"), join(state, "current"));
    const { ctx, hooks } = fakeCtx();
    await expect((await load()).setup(ctx)).resolves.toBeUndefined();
    expect(hooks.size).toBe(0);
    expect(existsSync(join(proxy.logFile)) ? await Bun.file(proxy.logFile).text() : "").not.toContain("occ-l1");
  });

  test("a bundle that throws on load or in setup never throws into the host", async () => {
    const { data } = sandbox();
    const dir = join(data, "harness-hooks", "current", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "harness-hooks.js"), "throw new Error('bad bundle');\n");
    const { ctx, hooks } = fakeCtx();
    await expect((await load()).setup(ctx)).resolves.toBeUndefined();
    expect(hooks.size).toBe(0);
  });

  test("with the built bundle in current it registers the hooks and forwards a call", async () => {
    const { data } = sandbox();
    const version = join(data, "harness-hooks", "versions", "1");
    const built = await Bun.build({ entrypoints: [opencodePluginPath], outdir: join(version, "opencode"), target: "node", format: "esm", naming: "harness-hooks.js" });
    expect(built.success).toBe(true);
    symlinkSync(version, join(data, "harness-hooks", "current"));
    restores.push(setEnv({ [EnvVar.HeadersHelper]: script("h", `printf '%s' '{"x-eng-uid":"${UID}"}'\n`) }));
    const { ctx, hooks } = fakeCtx();
    await (await load()).setup(ctx);
    expect(hooks.has("tool.execute.before")).toBe(true);
    await toolCall(hooks, "occ-l2");
    expect((await logged("occ-l2")).client_version).toMatch(/\+dev$/);
  });
});

describe("e2e: the refresh trigger in the plugin setup", () => {
  function installAt(data: string, body: string): string {
    const current = join(data, "harness-hooks", "current");
    mkdirSync(current, { recursive: true });
    writeFileSync(join(current, "install.sh"), body, { mode: 0o600 });
    return join(data, "harness-hooks");
  }

  test("a missing stamp starts install.sh --refresh --apply --quiet detached, without waiting", async () => {
    const { data } = sandbox();
    const out = join(root, `refresh-${crypto.randomUUID()}`);
    const state = installAt(data, `sleep 2\necho "$@" > ${out}\n`);
    const { ctx } = fakeCtx();
    await plugin.setup(ctx as never);
    expect(existsSync(join(state, "refresh.attempt"))).toBe(true);
    expect(existsSync(join(state, "refresh.stamp"))).toBe(false);
    expect(existsSync(out)).toBe(false);
    await eventually(async () => (existsSync(out) ? true : undefined));
    expect(readFileSync(out, "utf8").trim()).toBe("--refresh --apply --quiet");
  });

  test("a refresh that reached the server (stamp) holds the interval; an attempt that did not holds only the short retry", async () => {
    const { data } = sandbox();
    const runs = join(root, `runs-${crypto.randomUUID()}`);
    const state = installAt(data, `echo run >> ${runs}\n`);
    const attempt = join(state, "refresh.attempt");
    const stamp = join(state, "refresh.stamp");
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
    const { ctx } = fakeCtx();
    await plugin.setup(ctx as never);
    await eventually(async () => (lines(runs) === 1 ? true : undefined));
    await plugin.setup(ctx as never);
    await Bun.sleep(400);
    expect(lines(runs)).toBe(1);
    // the refresh found no server: no stamp, so after the retry time it runs again, a day later or not
    utimesSync(attempt, ago(RETRY_S + 60), ago(RETRY_S + 60));
    await plugin.setup(ctx as never);
    await eventually(async () => (lines(runs) === 2 ? true : undefined));
    // a refresh that reached the server wrote the stamp: the retry time alone no longer starts one
    writeFileSync(stamp, "");
    utimesSync(attempt, ago(RETRY_S + 60), ago(RETRY_S + 60));
    await plugin.setup(ctx as never);
    await Bun.sleep(400);
    expect(lines(runs)).toBe(2);
    utimesSync(stamp, ago(DAY_S + 60), ago(DAY_S + 60));
    await plugin.setup(ctx as never);
    await eventually(async () => (lines(runs) === 3 ? true : undefined));
    restores.push(setEnv({ [EnvVar.RefreshIntervalS]: "0" }));
    await plugin.setup(ctx as never);
    await eventually(async () => (lines(runs) === 4 ? true : undefined));
  });

  test("with no install.sh in current it starts nothing and leaves no stamp", async () => {
    const { data } = sandbox();
    mkdirSync(join(data, "harness-hooks", "current"), { recursive: true });
    const { ctx } = fakeCtx();
    await plugin.setup(ctx as never);
    expect(existsSync(join(data, "harness-hooks", "refresh.stamp"))).toBe(false);
    expect(existsSync(join(data, "harness-hooks", "refresh.attempt"))).toBe(false);
  });
});
