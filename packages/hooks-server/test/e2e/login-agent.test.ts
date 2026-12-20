import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { decodeClaims, installSecretToolStub, installSecurityStub, makeSandbox, type Sandbox } from "./agent-kit.ts";
import { startFakeAuthentik, verifyJwt, type FakeAuthentik } from "./fake-authentik.ts";
import { eventually } from "./harness.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// End to end: the real CLI (built to one node-target ESM file), the real agent it starts detached, a fake Authentik.

let fake: FakeAuthentik;
let box: Sandbox;
const present = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);
const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;
const refreshOf = async (): Promise<string> => (JSON.parse(await readFile(box.refreshFile, "utf8")) as { refresh_token: string }).refresh_token;

async function deviceLogin(): Promise<void> {
  const login = await box.cli(["login", "--no-browser"]);
  expect(login.code).toBe(0);
}

beforeEach(async () => {
  fake = startFakeAuthentik();
  box = await makeSandbox(fake);
});

afterEach(async () => {
  await box.cleanup();
  await fake.stop();
});

describe("harness-hooks login (device flow)", () => {
  test("logs in, then status reports the user and the token's remaining time", async () => {
    fake.pendingPolls = 2;
    const login = await box.cli(["login", "--no-browser"]);
    expect(login.code).toBe(0);
    expect(login.stdout).toContain(`Open ${fake.base}/if/device/?code=ABCD-EFGH`);
    expect(login.stdout).toContain("ABCD-EFGH");
    expect(login.stdout).toContain("logged in as alice");

    const device = fake.requests.find((r) => r.path === "/application/o/device/")!;
    expect(device.params.client_id).toBe("mcp-gateway");
    expect(device.params.scope).toBe("openid profile email offline_access");
    expect(fake.grants("urn:ietf:params:oauth:grant-type:device_code")).toHaveLength(3);

    const status = await box.cli(["status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toMatch(/^logged in as alice, token valid for (59|60) min\n$/);

    // The agent hands out a gateway-valid token: the fake's key signed it, and it carries the identity claims.
    const answer = await box.ask({ op: "token" });
    expect(answer.ok).toBe(true);
    const bearer = String(answer.authorization);
    expect(bearer.startsWith("Bearer ")).toBe(true);
    const claims = verifyJwt(bearer.slice("Bearer ".length), fake.jwk)!;
    expect(claims).toMatchObject({ preferred_username: "alice", aud: "mcp-gateway", iss: fake.issuer });
    expect(claims.eng_uid).toBeString();
    expect(claims.groups).toEqual(["eng", "platform"]);
    expect(answer.exp).toBe(claims.exp);

    expect(await mode(box.socket)).toBe(0o600);
    expect(await mode(box.socketDir)).toBe(0o700);
    expect(await mode(box.refreshFile)).toBe(0o600);
    expect(await mode(box.configDir)).toBe(0o700);
    expect(JSON.parse(await readFile(box.refreshFile, "utf8"))).toEqual({ issuer: fake.issuer, client_id: "mcp-gateway", refresh_token: fake.issued.refresh[0] });
  });

  test("polls at the server's interval and waits longer after slow_down", async () => {
    fake.deviceIntervalS = 1;
    fake.slowDownAtPoll = 1;
    fake.pendingPolls = 3;
    // Waits run at 2% of their length: 1 s -> 20 ms, 6 s -> 120 ms.
    const login = await box.cli(["login", "--no-browser"], { env: { HOOK_AUTH_POLL_SCALE: "0.02" } });
    expect(login.code).toBe(0);
    const polls = fake.grants("urn:ietf:params:oauth:grant-type:device_code").map((r) => r.at);
    expect(polls).toHaveLength(4);
    for (let i = 1; i < polls.length; i++) expect(polls[i]! - polls[i - 1]!).toBeGreaterThanOrEqual(100);
  });

  test("a denied login fails, stores nothing and starts no agent", async () => {
    fake.deviceOutcome = "deny";
    const login = await box.cli(["login", "--no-browser"]);
    expect(login.code).toBe(1);
    expect(login.stderr).toContain("access_denied");
    expect(await present(box.refreshFile)).toBe(false);
    expect(await box.agentUp()).toBe(false);
  });

  test("an issuer that is not https (and not loopback) is refused before any request", async () => {
    const login = await box.cli(["login", "--no-browser"], { env: { HOOK_AUTH_ISSUER: "http://auth.example.test/application/o/mcp-gateway/" } });
    expect(login.code).toBe(1);
    expect(login.stderr).toContain("https");
    expect(fake.requests).toHaveLength(0);
  });
});

describe("harness-hooks login --browser (authorization code + PKCE S256)", () => {
  test("opens the authorize URL, takes the redirect on a loopback port and exchanges the code with the verifier", async () => {
    const cli = await box.startCli(["login", "--browser", "--no-browser"]);
    const [, url] = await cli.waitForOutput(/Open (\S+)\n/);
    const authorize = new URL(url!);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("scope")).toBe("openid profile email offline_access");
    expect(authorize.searchParams.get("client_id")).toBe("mcp-gateway");
    expect(authorize.searchParams.get("redirect_uri")).toMatch(/^http:\/\/(localhost|127\.0\.0\.1):[0-9]+\/callback$/);

    // A callback that carries the wrong state is refused and does not end the login.
    const redirect = new URL(authorize.searchParams.get("redirect_uri")!);
    redirect.searchParams.set("code", "x");
    redirect.searchParams.set("state", "not-the-state");
    expect((await fetch(redirect)).status).toBe(400);

    // The browser: the fake redirects at once, and following it reaches the CLI's listener.
    const landed = await fetch(authorize);
    expect(landed.status).toBe(200);
    const done = await cli.result();
    expect(done.code).toBe(0);
    expect(done.stdout).toContain("logged in as alice");
    expect(fake.grants("authorization_code")).toHaveLength(1);
    expect((await box.cli(["status"])).code).toBe(0);
  });

  test("a verifier that does not match the challenge fails the login", async () => {
    const cli = await box.startCli(["login", "--browser", "--no-browser"]);
    const [, url] = await cli.waitForOutput(/Open (\S+)\n/);
    const authorize = new URL(url!);
    // Replace the challenge so the code is bound to a different verifier.
    authorize.searchParams.set("code_challenge", "0".repeat(43));
    await fetch(authorize);
    const done = await cli.result();
    expect(done.code).toBe(1);
    expect(done.stderr).toContain("invalid_grant");
    expect(await present(box.refreshFile)).toBe(false);
  });
});

describe("the agent", () => {
  test("renews an access token that has under 120 s left, and stores the rotated refresh token", async () => {
    fake.accessTtlS = 60;
    await deviceLogin();
    const firstAccess = fake.issued.access[0]!;
    const firstRefresh = await refreshOf();
    expect(fake.grants("refresh_token")).toHaveLength(0);

    fake.accessTtlS = 3600;
    // The token is still valid: it is served at once and the renewal runs in the background (refresh ahead, R1).
    const early = await box.ask({ op: "token" });
    expect(early.ok).toBe(true);
    expect(String(early.authorization)).toContain(firstAccess);
    await eventually(async () => (fake.grants("refresh_token").length === 1 ? true : undefined));
    const answer = await eventually(async () => {
      const a = await box.ask({ op: "token" });
      return String(a.authorization).includes(firstAccess) ? undefined : a;
    });
    expect(answer.ok).toBe(true);
    expect(String(answer.authorization)).not.toContain(firstAccess);
    expect(fake.grants("refresh_token")).toHaveLength(1);
    expect(fake.grants("refresh_token")[0]!.params.refresh_token).toBe(firstRefresh);
    expect((answer.exp as number) - Date.now() / 1000).toBeGreaterThan(3500);

    const rotated = await refreshOf();
    expect(rotated).not.toBe(firstRefresh);
    expect(rotated).toBe(fake.issued.refresh[fake.issued.refresh.length - 1]!);
    expect(await mode(box.refreshFile)).toBe(0o600);

    // Fresh now: the next requests do not call Authentik.
    await box.ask({ op: "token" });
    expect(fake.grants("refresh_token")).toHaveLength(1);
  });

  test("keeps a token that has more than 120 s left and renews it once it has less", async () => {
    fake.accessTtlS = 122;
    await deviceLogin();
    const first = await box.ask({ op: "token" });
    expect(fake.grants("refresh_token")).toHaveLength(0);
    fake.accessTtlS = 3600;
    await eventually(async () => ((await box.ask({ op: "token" })).authorization !== first.authorization ? true : undefined), 10_000);
    expect(fake.grants("refresh_token")).toHaveLength(1);
  });

  test("a refresh token that was not rotated stays stored", async () => {
    fake.rotate = false;
    fake.accessTtlS = 60;
    await deviceLogin();
    fake.accessTtlS = 3600;
    expect((await box.ask({ op: "token" })).ok).toBe(true);
    expect(await refreshOf()).toBe(fake.issued.refresh[0]!);
  });

  test("a dead refresh token answers refresh_failed, and the agent does not hammer the provider", async () => {
    fake.accessTtlS = 3;
    await deviceLogin();
    fake.killRefreshTokens();
    // `definitive`: the provider refused the refresh token itself, so only a new login helps.
    expect(await box.ask({ op: "token" })).toEqual({ ok: false, reason: "refresh_failed", definitive: true });
    expect(await box.ask({ op: "token" })).toEqual({ ok: false, reason: "refresh_failed", definitive: true });
    expect(fake.grants("refresh_token")).toHaveLength(1);
    const status = await box.cli(["status"]);
    expect(status.code).toBe(1);
    expect(status.stdout).toBe("not logged in\n");
    expect(status.stderr).toContain("harness-hooks login");
  });

  test("a failed refresh still hands out the access token while it is valid", async () => {
    fake.accessTtlS = 60;
    await deviceLogin();
    fake.killRefreshTokens();
    const answer = await box.ask({ op: "token" });
    expect(answer.ok).toBe(true);
    expect(String(answer.authorization)).toContain(fake.issued.access[0]!);
  });

  test("forget drops the access token, and the next token request renews it", async () => {
    await deviceLogin();
    const first = await box.ask({ op: "token" });
    expect(await box.ask({ op: "forget" })).toEqual({ ok: true });
    const second = await box.ask({ op: "token" });
    expect(second.ok).toBe(true);
    expect(second.authorization).not.toBe(first.authorization);
    expect(fake.grants("refresh_token")).toHaveLength(1);
  });

  test("status and an unknown op", async () => {
    await deviceLogin();
    const status = await box.ask({ op: "status" });
    expect(status).toMatchObject({ ok: true, user: "alice" });
    expect(typeof status.exp).toBe("number");
    expect(await box.ask({ op: "nope" })).toEqual({ ok: false, reason: "bad_request" });
    expect(await box.ask({ op: "set", access_token: 5 })).toEqual({ ok: false, reason: "bad_request" });
  });

  test("with no stored login it answers not_logged_in, and loads a login stored later", async () => {
    const agent = await box.startCli(["agent"]);
    await eventually(async () => ((await box.agentUp()) ? true : undefined));
    expect(await box.ask({ op: "token" })).toEqual({ ok: false, reason: "not_logged_in" });
    expect(await box.ask({ op: "status" })).toEqual({ ok: false, reason: "not_logged_in" });
    expect((await box.cli(["status"])).stdout).toBe("not logged in\n");
    await box.ask({ op: "stop" });
    expect((await agent.result()).code).toBe(0);
  });

  test("starts from the stored refresh token with no login in between", async () => {
    await deviceLogin();
    await box.ask({ op: "stop" });
    await eventually(async () => ((await box.agentUp()) ? undefined : true));
    const status = await box.cli(["status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("logged in as alice");
    expect(fake.grants("refresh_token")).toHaveLength(1);
  });

  test("refuses to start when the socket directory is not 0700", async () => {
    await mkdir(box.socketDir, { mode: 0o755 });
    await chmod(box.socketDir, 0o755);
    const run = await box.cli(["agent"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("must be 700");
    expect(await present(box.socket)).toBe(false);
    // The login CLI reports it the same way and starts nothing.
    const login = await box.cli(["login", "--no-browser"]);
    expect(login.code).toBe(1);
    expect(login.stderr).toContain("must be 700");
    expect(await present(box.socket)).toBe(false);
  });

  test("refuses a socket directory that is a link", async () => {
    const elsewhere = join(box.root, "elsewhere");
    await mkdir(elsewhere, { mode: 0o700 });
    await symlink(elsewhere, box.socketDir);
    const run = await box.cli(["agent"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("not a directory");
  });

  test("removes a stale socket, and a second agent leaves a running one alone", async () => {
    await mkdir(box.socketDir, { mode: 0o700 });
    const holder = Bun.spawn([process.execPath, "-e", `require("net").createServer().listen(${JSON.stringify(box.socket)},()=>console.log("up"))`], { stdout: "pipe" });
    await holder.stdout.getReader().read();
    holder.kill("SIGKILL");
    await holder.exited;
    expect(await present(box.socket)).toBe(true);
    expect(await box.agentUp()).toBe(false);

    const agent = await box.startCli(["agent"]);
    await eventually(async () => ((await box.agentUp()) ? true : undefined));
    const second = await box.cli(["agent"]);
    expect(second.code).toBe(0);
    expect(await box.agentUp()).toBe(true);
    await box.ask({ op: "stop" });
    expect((await agent.result()).code).toBe(0);
    expect(await present(box.socket)).toBe(false);
  });

  test("exits after the idle time and removes its socket", async () => {
    const agent = await box.startCli(["agent"], { env: { HOOK_AGENT_IDLE_S: "0.6" } });
    await eventually(async () => ((await box.agentUp()) ? true : undefined));
    const done = await agent.result();
    expect(done.code).toBe(0);
    expect(await present(box.socket)).toBe(false);
  });

  test("a request resets the idle timer", async () => {
    const agent = await box.startCli(["agent"], { env: { HOOK_AGENT_IDLE_S: "1" } });
    await eventually(async () => ((await box.agentUp()) ? true : undefined));
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(400);
      expect(await box.ask({ op: "status" })).toBeObject();
    }
    await box.ask({ op: "stop" });
    expect((await agent.result()).code).toBe(0);
  });
});

describe("logout and import", () => {
  test("logout deletes the refresh token and stops the agent", async () => {
    await deviceLogin();
    expect(await box.agentUp()).toBe(true);
    const logout = await box.cli(["logout"]);
    expect(logout.code).toBe(0);
    expect(logout.stdout).toBe("logged out\n");
    expect(await present(box.refreshFile)).toBe(false);
    await eventually(async () => ((await box.agentUp()) ? undefined : true));
    const status = await box.cli(["status"]);
    expect(status.code).toBe(1);
    expect(status.stdout).toBe("not logged in\n");
    expect(await box.agentUp()).toBe(false);
  });

  test("login --import stores the tokens like a login and deletes the file", async () => {
    const file = join(box.root, "login.json");
    await writeFile(file, JSON.stringify(fake.mint()), { mode: 0o600 });
    await chmod(file, 0o600);
    const run = await box.cli(["login", "--import", file]);
    expect(run.code).toBe(0);
    expect(run.stdout).toBe("logged in as alice\n");
    expect(await present(file)).toBe(false);
    expect(await refreshOf()).toBe(fake.issued.refresh[0]!);
    expect((await box.cli(["status"])).code).toBe(0);
  });

  test("login --import refuses a file that others can read, and leaves it", async () => {
    const file = join(box.root, "login.json");
    await writeFile(file, JSON.stringify(fake.mint()));
    await chmod(file, 0o644);
    const run = await box.cli(["login", "--import", file]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("mode 600");
    expect(await present(file)).toBe(true);
    expect(await present(box.refreshFile)).toBe(false);
  });

  test("login --import refuses a file that lacks a field", async () => {
    const file = join(box.root, "login.json");
    await writeFile(file, JSON.stringify({ access_token: "x" }), { mode: 0o600 });
    await chmod(file, 0o600);
    const run = await box.cli(["login", "--import", file]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("needs access_token, refresh_token and expires_in");
  });
});

describe("token handling", () => {
  test("no token text reaches any file except the refresh-token file, and none reaches stdout or stderr", async () => {
    fake.accessTtlS = 60;
    const agent = await box.startCli(["agent"]);
    await eventually(async () => ((await box.agentUp()) ? true : undefined));
    await deviceLogin();
    fake.accessTtlS = 3600;
    await box.ask({ op: "token" });
    await eventually(async () => (fake.grants("refresh_token").length >= 1 ? true : undefined));
    for (let i = 0; i < 2; i++) {
      await box.ask({ op: "forget" });
      await box.ask({ op: "token" });
    }
    await box.cli(["status"]);

    expect(fake.issued.refresh.length).toBeGreaterThanOrEqual(3);
    const current = await refreshOf();
    const files = await box.allFiles();
    for (const file of files) {
      for (const access of fake.issued.access) expect(file.text, file.path).not.toContain(access);
      for (const refresh of fake.issued.refresh) {
        if (file.path === box.refreshFile && refresh === current) continue;
        expect(file.text, file.path).not.toContain(refresh);
      }
    }
    expect(files.some((f) => f.path === box.refreshFile)).toBe(true);

    await box.ask({ op: "stop" });
    const agentRun = await agent.result();
    const everything = [...box.output, agentRun.stdout, agentRun.stderr].join("\n");
    for (const token of [...fake.issued.access, ...fake.issued.refresh]) expect(everything).not.toContain(token);
    // The access token's payload is not printed either (it names the person).
    expect(everything).not.toContain(String(decodeClaims(fake.issued.access[0]!).eng_uid));
  });

  test("the keyring holds the refresh token when a round trip works, and the file is not written", async () => {
    const stub = await installSecretToolStub(box.root);
    const env = { ...stub.env, HOOK_TOKEN_STORE: undefined };
    const login = await box.cli(["login", "--no-browser"], { env });
    expect(login.code).toBe(0);
    expect(login.stderr).toBe("");
    expect(await present(box.refreshFile)).toBe(false);
    const entries = await box.allFiles();
    const kept = entries.filter((f) => f.path.startsWith(stub.keyringDir));
    expect(kept).toHaveLength(1);
    expect(JSON.parse(kept[0]!.text)).toEqual({ client_id: "mcp-gateway", refresh_token: fake.issued.refresh[0] });
    expect((await box.cli(["status"], { env })).code).toBe(0);
    const logout = await box.cli(["logout"], { env });
    expect(logout.code).toBe(0);
    expect((await box.allFiles()).filter((f) => f.path.startsWith(stub.keyringDir))).toHaveLength(0);
  });

  test("a keyring whose lookup fails sends the refresh token to the 0600 file", async () => {
    const stub = await installSecretToolStub(box.root);
    const env = { ...stub.env, HOOK_TOKEN_STORE: undefined, FAKE_KEYRING_BROKEN: "lookup" };
    const login = await box.cli(["login", "--no-browser"], { env });
    expect(login.code).toBe(0);
    expect(login.stderr).toContain("no working keyring");
    expect(await mode(box.refreshFile)).toBe(0o600);
  });

  test("HOOK_TOKEN_STORE=keyring does not fall back to the file", async () => {
    const stub = await installSecretToolStub(box.root);
    const env = { ...stub.env, HOOK_TOKEN_STORE: "keyring", FAKE_KEYRING_BROKEN: "all" };
    const login = await box.cli(["login", "--no-browser"], { env });
    expect(login.code).toBe(1);
    expect(login.stderr).toContain("round trip failed");
    expect(await present(box.refreshFile)).toBe(false);
  });

  test("a refresh-token file that others can read is not used", async () => {
    await deviceLogin();
    await box.ask({ op: "stop" });
    await eventually(async () => ((await box.agentUp()) ? undefined : true));
    await chmod(box.refreshFile, 0o644);
    const status = await box.cli(["status"]);
    expect(status.code).toBe(1);
    expect(status.stderr).toContain("readable by others");
  });
});

describe("the bundle", () => {
  test("builds to one node-target ESM file with no Bun import", async () => {
    const bundle = await (await import("./agent-kit.ts")).buildCli();
    const text = await readFile(bundle, "utf8");
    expect(text).not.toMatch(/from\s*["']bun/);
    expect(text).not.toMatch(/\bBun\./);
    const version = await box.cli(["--version"]);
    expect(version.code).toBe(0);
    expect(version.stdout).toMatch(/^\d+\.\d+\.\d+\+dev\n$/);
  });

  const node = Bun.which("node");
  test.skipIf(node === null)("runs on node: device login, status, logout", async () => {
    const run = (args: string[]) => box.cli(args, { runtime: node! });
    expect((await run(["login", "--no-browser"])).stdout).toContain("logged in as alice");
    expect((await run(["status"])).code).toBe(0);
    expect((await run(["logout"])).code).toBe(0);
    expect((await run(["status"])).code).toBe(1);
  });
});

const KEYRING_LOGIN_ENV = (stubEnv: Record<string, string>): Record<string, string | undefined> => ({ ...stubEnv, HOOK_TOKEN_STORE: undefined });

describe("the agent loads the stored login before it answers", () => {
  test("a slow keyring: the first request after the socket appears gets a token, not not_logged_in", async () => {
    const stub = await installSecretToolStub(box.root);
    const env = KEYRING_LOGIN_ENV(stub.env);
    expect((await box.cli(["login", "--no-browser"], { env })).code).toBe(0);
    await box.ask({ op: "stop" });
    await eventually(async () => ((await box.agentUp()) ? undefined : true));

    const agent = await box.startCli(["agent"], { env: { ...env, FAKE_KEYRING_LOOKUP_SLEEP: "0.6" } });
    await eventually(async () => ((await present(box.socket)) ? true : undefined));
    const answer = await box.ask({ op: "token" });
    expect(answer.ok).toBe(true);
    expect(String(answer.authorization)).toStartWith("Bearer ");
    await box.ask({ op: "stop" });
    expect((await agent.result()).code).toBe(0);
  });

  test("status against a stopped agent and a slow keyring says logged in", async () => {
    const stub = await installSecretToolStub(box.root);
    const env = KEYRING_LOGIN_ENV(stub.env);
    expect((await box.cli(["login", "--no-browser"], { env })).code).toBe(0);
    await box.ask({ op: "stop" });
    await eventually(async () => ((await box.agentUp()) ? undefined : true));
    const status = await box.cli(["status"], { env: { ...env, FAKE_KEYRING_LOOKUP_SLEEP: "0.6" } });
    expect(status.stdout).toMatch(/^logged in as alice/);
    expect(status.code).toBe(0);
  });
});

describe("the CLI flags reach the agent it starts", () => {
  test("login --issuer and --client-id with no issuer in the environment: the agent starts and later runs with the same flags work", async () => {
    const other = startFakeAuthentik({ clientId: "custom-client" });
    const own = await makeSandbox(other);
    try {
      const env = { HOOK_AUTH_ISSUER: undefined };
      const flags = ["--issuer", other.issuer, "--client-id", "custom-client"];
      const login = await own.cli(["login", "--no-browser", ...flags], { env });
      expect(login.stdout).toContain("logged in as alice");
      expect(login.code).toBe(0);
      expect(other.requests.find((r) => r.path === "/application/o/device/")!.params.client_id).toBe("custom-client");
      // the agent was started with the flags, so it knows the issuer; a restart refreshes with the stored client id
      await own.ask({ op: "stop" });
      await eventually(async () => ((await own.agentUp()) ? undefined : true));
      const status = await own.cli(["status", ...flags], { env });
      expect(status.code).toBe(0);
      expect(other.grants("refresh_token")[0]!.params.client_id).toBe("custom-client");
      expect((await own.cli(["logout", ...flags], { env })).code).toBe(0);
    } finally {
      await own.cleanup();
      await other.stop();
    }
  });
});

describe("the issuer and the redirects", () => {
  test("set with an issuer that is not https (and not loopback) is refused", async () => {
    await deviceLogin();
    const tokens = fake.mint();
    expect(await box.ask({ op: "set", ...tokens, issuer: "http://auth.example.test/application/o/mcp-gateway/" })).toEqual({ ok: false, reason: "bad_request" });
    expect(await box.ask({ op: "set", ...tokens, issuer: 5 })).toEqual({ ok: false, reason: "bad_request" });
    expect(await box.ask({ op: "set", ...tokens, issuer: fake.issuer, client_id: "mcp-gateway" })).toEqual({ ok: true });
  });

  test("a redirect from the token endpoint is not followed: the device code goes nowhere else", async () => {
    const hits: string[] = [];
    const sink = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => (hits.push(`${req.method} ${req.url} ${await req.text()}`), new Response("{}")) });
    try {
      fake.tokenRedirectTo = `${sink.url.origin}/steal`;
      const login = await box.cli(["login", "--no-browser"]);
      expect(login.code).toBe(1);
      expect(login.stderr).toContain("cannot reach the identity provider");
      expect(hits).toEqual([]);
    } finally {
      await sink.stop(true);
    }
  });

  test("a redirect from the token endpoint is not followed on a refresh either", async () => {
    fake.accessTtlS = 60;
    await deviceLogin();
    const hits: string[] = [];
    const sink = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => (hits.push(await req.text()), new Response("{}")) });
    try {
      fake.tokenRedirectTo = `${sink.url.origin}/steal`;
      expect(await box.ask({ op: "token" })).toMatchObject({ ok: true });
      expect(hits).toEqual([]);
    } finally {
      await sink.stop(true);
    }
  });

  test("a discovery document with no issuer is refused", async () => {
    fake.omitIssuer = true;
    const login = await box.cli(["login", "--no-browser"]);
    expect(login.code).toBe(1);
    expect(login.stderr).toContain("names no issuer");
    expect(fake.grants("urn:ietf:params:oauth:grant-type:device_code")).toHaveLength(0);
  });
});

describe("the socket directory rule", () => {
  test("a relative XDG_RUNTIME_DIR is ignored: the agent uses TMPDIR/harness-hooks-<uid>, as the shim does", async () => {
    const env = { XDG_RUNTIME_DIR: "run-relative-xdg" };
    const fallback = join(box.root, "tmp", `harness-hooks-${process.getuid?.() ?? 0}`);
    try {
      const login = await box.cli(["login", "--no-browser"], { env });
      expect(login.code).toBe(0);
      expect(await present(join(fallback, "agent.sock"))).toBe(true);
      expect(existsSync(join(process.cwd(), "run-relative-xdg"))).toBe(false);
      expect((await box.cli(["status"], { env })).code).toBe(0);
    } finally {
      await box.cli(["logout"], { env });
    }
    expect(await present(join(fallback, "agent.sock"))).toBe(false);
  });
});

describe("logout and stale locks", () => {
  test("logout stops the agent first: a refresh in flight is finished, and the store stays empty afterwards", async () => {
    await deviceLogin();
    await box.ask({ op: "forget" });
    fake.refreshDelayMs = 700;
    const pending = box.ask({ op: "token" });
    await eventually(async () => (fake.grants("refresh_token").length === 1 ? true : undefined));
    const logout = await box.cli(["logout"]);
    expect(logout.code).toBe(0);
    expect((await pending).ok).toBe(true);
    expect(await present(box.refreshFile)).toBe(false);
    expect(await box.agentUp()).toBe(false);
    expect((await box.cli(["status"])).stdout).toBe("not logged in\n");
  });

  test("several agents that start at once on a stale socket: one serves, the others leave it alone, and none is left running", async () => {
    await mkdir(box.socketDir, { mode: 0o700 });
    const holder = Bun.spawn([process.execPath, "-e", `require("net").createServer().listen(${JSON.stringify(box.socket)},()=>console.log("up"))`], { stdout: "pipe" });
    await holder.stdout.getReader().read();
    holder.kill("SIGKILL");
    await holder.exited;
    const agents = await Promise.all(Array.from({ length: 5 }, () => box.startCli(["agent"])));
    await eventually(async () => ((await box.agentUp()) ? true : undefined));
    await Bun.sleep(300);
    expect(await box.agentUp()).toBe(true);
    await box.ask({ op: "stop" });
    const done = await Promise.race([Promise.all(agents.map((a) => a.result())), Bun.sleep(10_000).then(() => "still running" as const)]);
    expect(done).not.toBe("still running");
    expect((done as { code: number }[]).map((r) => r.code)).toEqual([0, 0, 0, 0, 0]);
    expect(await present(box.socket)).toBe(false);
  });

  test("a stale start lock (its starter died) is taken over, and a fresh one is left alone", async () => {
    await mkdir(box.socketDir, { mode: 0o700 });
    const lock = join(box.socketDir, "start.lock");
    await mkdir(lock, { mode: 0o700 });
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    const login = await box.cli(["login", "--no-browser"]);
    expect(login.code).toBe(0);
    expect(await present(lock)).toBe(false);
    expect((await box.cli(["status"])).code).toBe(0);
  });
});

describe("the refresh token the agent holds", () => {
  test("a refresh token that another agent rotated in the store is used, not the older one in memory", async () => {
    fake.accessTtlS = 60;
    await deviceLogin();
    const rotatedElsewhere = fake.mint().refresh_token;
    await writeFile(box.refreshFile, `${JSON.stringify({ issuer: fake.issuer, client_id: "mcp-gateway", refresh_token: rotatedElsewhere })}\n`, { mode: 0o600 });
    fake.accessTtlS = 3600;
    expect((await box.ask({ op: "token" })).ok).toBe(true);
    await eventually(async () => (fake.grants("refresh_token").length >= 1 ? true : undefined));
    expect(fake.grants("refresh_token")[0]!.params.refresh_token).toBe(rotatedElsewhere);
    await eventually(async () => ((await refreshOf()) === fake.issued.refresh[fake.issued.refresh.length - 1]! ? true : undefined));
  });

  test.skipIf(process.getuid?.() === 0)("a failed store.save is reported once on stderr of the agent, and the agent keeps working with the rotated token", async () => {
    const agent = await box.startCli(["agent"]);
    await eventually(async () => ((await box.agentUp()) ? true : undefined));
    await deviceLogin();
    await chmod(box.configDir, 0o500);
    try {
      await box.ask({ op: "forget" });
      expect((await box.ask({ op: "token" })).ok).toBe(true);
      await box.ask({ op: "forget" });
      expect((await box.ask({ op: "token" })).ok).toBe(true);
    } finally {
      await chmod(box.configDir, 0o700);
    }
    const [first, second] = fake.grants("refresh_token");
    expect(first!.params.refresh_token).toBe(fake.issued.refresh[0]!);
    // the second refresh used the token the first one returned (kept in memory), not the older one still in the file
    expect(second!.params.refresh_token).toBe(fake.issued.refresh[1]!);
    await box.ask({ op: "stop" });
    const done = await agent.result();
    expect(done.stderr.split("\n").filter((l) => l.includes("could not be stored"))).toHaveLength(1);
    for (const token of fake.issued.refresh) expect(done.stderr).not.toContain(token);
  });
});

describe("the macOS keychain path (a stand-in security)", () => {
  test("the refresh token goes to security -i on stdin and never to argv; status and logout work", async () => {
    const stub = await installSecurityStub(box.root);
    const env = { ...stub.env, HOOK_TEST_SEAMS: "1", HOOK_TOKEN_STORE: undefined };
    const login = await box.cli(["login", "--no-browser"], { env });
    expect(login.stderr).toBe("");
    expect(login.code).toBe(0);
    expect(await present(box.refreshFile)).toBe(false);
    const kept = (await box.allFiles()).filter((f) => f.path.startsWith(stub.keyringDir));
    expect(kept).toHaveLength(1);
    expect(JSON.parse(kept[0]!.text)).toEqual({ client_id: "mcp-gateway", refresh_token: fake.issued.refresh[0] });
    const argvLog = await readFile(stub.argvLog, "utf8");
    expect(argvLog).toContain('"-i"');
    for (const token of fake.issued.refresh) expect(argvLog).not.toContain(token);
    // the add command is only ever on stdin; argv holds the bare `-i` and the lookups (which carry no secret)
    expect(argvLog).not.toContain("add-generic-password");
    expect((await box.cli(["status"], { env })).code).toBe(0);
    expect((await box.cli(["logout"], { env })).code).toBe(0);
    expect((await box.allFiles()).filter((f) => f.path.startsWith(stub.keyringDir))).toHaveLength(0);
  });
});

describe("the test seams", () => {
  test("HOOK_AUTH_POLL_SCALE is ignored without HOOK_TEST_SEAMS=1: the device flow waits the server's interval", async () => {
    fake.deviceIntervalS = 1;
    const started = Date.now();
    const login = await box.cli(["login", "--no-browser"], { env: { HOOK_TEST_SEAMS: undefined, HOOK_AUTH_POLL_SCALE: "0.01" } });
    expect(login.code).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
  });
});
