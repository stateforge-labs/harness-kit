import { afterAll, describe, expect, test } from "bun:test";
import { EnvVar } from "@stateforge-labs/harness-hooks";
import { ASSERTION_TYPE, CLIENT_ID, FakeAuthentik } from "./fake-authentik.ts";
import { eventually, refusesToStart, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { FakePolicyService, SHA_A, policyDoc, startCapturingServer, uidOf, USAGE_PATH } from "./policy-kit.ts";

const PROXY = { [EnvVar.HookAdmission]: "trusted-proxy" };
const CALLS = 20;
const ANSWER_CEILING_MS = 5_000;
const NEAR_EXP_TTL_S = 62;
const NEAR_EXP_WAIT_MS = 2_200;
const SHORT_TIMEOUT_MS = "300";
const HUNG_ENDPOINT_MS = 20_000;
const SERVICE_TTL_S = 300;
const LOADED_REFUSAL_TIMEOUT_MS = 120_000;
const LEAD = { "x-hook-role": "lead", "x-hook-project": "p1" };

const started: RunningServer[] = [];
const services: FakePolicyService[] = [];
const issuers: FakeAuthentik[] = [];

afterAll(async () => {
  await Promise.all(started.map((s) => s.stop()));
  for (const s of services) s.stop();
  for (const a of issuers) a.stop();
});

const authentik = (ttlS?: number): FakeAuthentik => {
  const a = new FakeAuthentik({ ttlS });
  issuers.push(a);
  return a;
};

async function ohs(idp: FakeAuthentik): Promise<FakePolicyService> {
  const service = await new FakePolicyService(idp).start();
  services.push(service);
  return service;
}

async function server(service: FakePolicyService, idp: FakeAuthentik, extra: Record<string, string> = {}): Promise<RunningServer> {
  const srv = await startServer({ ...PROXY, ...idp.env(), [EnvVar.PolicyUrl]: service.url, ...extra });
  started.push(srv);
  return srv;
}

const hook = (base: string, uid: string, body: unknown): Promise<Response> =>
  fetch(`${base}/hook/claude`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-eng-uid": uid, "x-eng-user": "ohs-user", ...LEAD },
    body: JSON.stringify(body),
  });

const sessionStart = (): Record<string, unknown> => variant(fixture("claude", "SessionStart"), {}, `ohs-${crypto.randomUUID()}`) as Record<string, unknown>;

const agentCall = (): Record<string, any> => {
  const payload = variant(fixture("claude", "PreToolUse", "agent"), {}, `ohs-${crypto.randomUUID()}`) as Record<string, any>;
  payload.tool_input = { ...payload.tool_input, model: "opus", subagent_type: "reader" };
  return payload;
};

async function contextOf(base: string, uid: string): Promise<string | undefined> {
  const res = await hook(base, uid, sessionStart());
  expect(res.status).toBe(200);
  return ((await res.json()) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
}

const bearerOf = (headers: Record<string, string> | undefined): string => headers?.authorization?.replace(/^Bearer /, "") ?? "";
const resolves = (service: FakePolicyService) => service.requests.filter((r) => r.path.endsWith("resolve"));

describe("e2e: the OHS leg uses an Authentik token", () => {
  test("the OHS sees a bearer JWT and the caller header, and no static token; the token request is a client_credentials grant with the assertion", async () => {
    const idp = authentik();
    const service = await ohs(idp);
    const uid = uidOf("ohs-headers");
    service.documents.set(uid, policyDoc({ sessionText: "Header rules." }));
    const srv = await server(service, idp);
    expect(await contextOf(srv.base, uid)).toBe(`Header rules.\n\npolicy sha256: ${SHA_A}`);
    const [resolve] = resolves(service);
    const token = bearerOf(resolve?.headers);
    expect(token.split(".")).toHaveLength(3);
    expect(idp.isValid(token)).toBe(true);
    expect(resolve?.headers["x-eng-internal-caller"]).toBe("hooks-server");
    expect(resolve?.headers["x-eng-internal-token"]).toBeUndefined();
    expect(idp.requests).toHaveLength(1);
    const [request] = idp.requests;
    expect(request?.method).toBe("POST");
    expect(request?.contentType).toBe("application/x-www-form-urlencoded");
    expect(request?.form).toEqual({
      grant_type: "client_credentials",
      client_id: CLIENT_ID,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: (await Bun.file(idp.assertionFile).text()).trim(),
      scope: "openid ohs-caller",
    });
  });

  test("the token request carries HOOK_POLICY_TOKEN_SCOPE, and openid ohs-caller by default", async () => {
    const idp = authentik();
    const service = await ohs(idp);
    const uid = uidOf("ohs-scope");
    service.documents.set(uid, policyDoc({ sessionText: "Scope rules." }));
    await contextOf((await server(service, idp)).base, uid);
    expect(idp.scopes).toEqual(["openid ohs-caller"]);
    const custom = authentik();
    const other = await ohs(custom);
    other.documents.set(uid, policyDoc({ sessionText: "Scope rules." }));
    await contextOf((await server(other, custom, { [EnvVar.PolicyTokenScope]: "openid other-scope" })).base, uid);
    expect(custom.scopes).toEqual(["openid other-scope"]);
  });

  test(`${CALLS} hook calls, and the usage report, cause one token request`, async () => {
    const idp = authentik();
    const service = await ohs(idp);
    const uids = Array.from({ length: CALLS }, (_, i) => uidOf(`ohs-many-${i}`));
    for (const uid of uids) service.documents.set(uid, policyDoc({ sessionText: `User ${uid}.` }));
    const srv = await server(service, idp, { [EnvVar.UsageFlushMs]: "100" });
    const answers = await Promise.all(uids.map((uid) => contextOf(srv.base, uid)));
    expect(answers.every((a) => a?.startsWith("User "))).toBe(true);
    expect(resolves(service)).toHaveLength(CALLS);
    const deny = await hook(srv.base, uids[0]!, agentCall());
    expect(deny.status).toBe(200);
    const usage = await eventually(async () => service.requests.find((r) => r.path === USAGE_PATH));
    expect(idp.isValid(bearerOf(usage.headers))).toBe(true);
    expect(usage.headers["x-eng-internal-caller"]).toBe("hooks-server");
    expect(usage.headers["x-eng-internal-token"]).toBeUndefined();
    expect(idp.requests).toHaveLength(1);
    expect(new Set(service.requests.map((r) => bearerOf(r.headers))).size).toBe(1);
  });

  test("a token near its exp is refreshed before use, and the next request carries the new one", async () => {
    const idp = authentik(NEAR_EXP_TTL_S);
    const service = await ohs(idp);
    const uid = uidOf("ohs-near-exp");
    service.documents.set(uid, policyDoc({ sessionText: "Fresh rules.", ttl_s: 0 }));
    const srv = await server(service, idp);
    await contextOf(srv.base, uid);
    await contextOf(srv.base, uid);
    expect(resolves(service)).toHaveLength(2);
    expect(idp.requests).toHaveLength(1);
    await Bun.sleep(NEAR_EXP_WAIT_MS);
    await contextOf(srv.base, uid);
    expect(idp.requests).toHaveLength(2);
    const [first, , third] = resolves(service);
    expect(bearerOf(third?.headers)).toBe(idp.issued[1]!);
    expect(bearerOf(third?.headers)).not.toBe(bearerOf(first?.headers));
  });

  test("a rewritten assertion file is used for the next token request", async () => {
    const idp = authentik(30);
    const service = await ohs(idp);
    const uid = uidOf("ohs-rotate");
    service.documents.set(uid, policyDoc({ sessionText: "Rotate rules.", ttl_s: 0 }));
    const original = (await Bun.file(idp.assertionFile).text()).trim();
    const srv = await server(service, idp);
    await contextOf(srv.base, uid);
    const rotated = idp.writeAssertion(`rotated-assertion-${crypto.randomUUID()}`);
    await contextOf(srv.base, uid);
    expect(idp.requests.map((r) => r.form.client_assertion)).toEqual([original, rotated]);
  });

  test("a 401 from the OHS gives exactly one new token request and one retry", async () => {
    const idp = authentik();
    const service = await ohs(idp);
    const uid = uidOf("ohs-401");
    service.documents.set(uid, policyDoc({ sessionText: "Retry rules." }));
    service.unauthorizedNext = 1;
    const srv = await server(service, idp);
    expect(await contextOf(srv.base, uid)).toBe(`Retry rules.\n\npolicy sha256: ${SHA_A}`);
    const sent = resolves(service);
    expect(sent).toHaveLength(2);
    expect(idp.requests).toHaveLength(2);
    expect(bearerOf(sent[0]?.headers)).toBe(idp.issued[0]!);
    expect(bearerOf(sent[1]?.headers)).toBe(idp.issued[1]!);
  });

  test("a second 401 is not retried again: the hook answers without the policy", async () => {
    const idp = authentik();
    const service = await ohs(idp);
    const uid = uidOf("ohs-401-twice");
    service.documents.set(uid, policyDoc({ sessionText: "Never rules." }));
    service.unauthorizedNext = 2;
    const srv = await server(service, idp);
    const context = await contextOf(srv.base, uid);
    expect(context ?? "").not.toContain("Never rules.");
    expect(resolves(service)).toHaveLength(2);
    expect(idp.requests).toHaveLength(2);
  });

  test("a 401 from the usage endpoint also gives one new token request and one retry", async () => {
    const idp = authentik();
    const service = await ohs(idp);
    const uid = uidOf("ohs-usage-401");
    service.documents.set(uid, policyDoc());
    const srv = await server(service, idp, { [EnvVar.UsageFlushMs]: "3600000" });
    const res = await hook(srv.base, uid, agentCall());
    expect(res.status).toBe(200);
    expect(resolves(service)).toHaveLength(1);
    service.unauthorizedNext = 1;
    expect(await srv.stop()).toBe(0);
    const reports = service.requests.filter((r) => r.path === USAGE_PATH);
    expect(reports).toHaveLength(2);
    expect(idp.requests).toHaveLength(2);
    expect(bearerOf(reports[0]?.headers)).toBe(idp.issued[0]!);
    expect(bearerOf(reports[1]?.headers)).toBe(idp.issued[1]!);
    expect(reports[1]?.body.records[0].decision).toBe("deny");
  });

  test("with the token endpoint down, hooks answer within the budget with the last good policy", async () => {
    const idp = authentik(30);
    const service = await ohs(idp);
    const uid = uidOf("ohs-down");
    service.documents.set(uid, policyDoc({ sessionText: "Last good rules.", ttl_s: 0 }));
    const srv = await server(service, idp);
    expect(await contextOf(srv.base, uid)).toBe(`Last good rules.\n\npolicy sha256: ${SHA_A}`);
    idp.stop();
    const started = performance.now();
    expect(await contextOf(srv.base, uid)).toBe(`Last good rules.\n\npolicy sha256: ${SHA_A}`);
    expect(performance.now() - started).toBeLessThan(ANSWER_CEILING_MS);
    expect(resolves(service)).toHaveLength(1);
  });

  test("with no good policy and the token endpoint failing, the hook answers without rules, and a missing assertion file does the same", async () => {
    const idp = authentik();
    const service = await ohs(idp);
    const uid = uidOf("ohs-no-good");
    service.documents.set(uid, policyDoc({ sessionText: "Unreached rules." }));
    idp.failStatus = 500;
    const srv = await server(service, idp);
    const started = performance.now();
    const context = await contextOf(srv.base, uid);
    expect(context ?? "").not.toContain("Unreached rules.");
    expect(performance.now() - started).toBeLessThan(ANSWER_CEILING_MS);
    expect(resolves(service)).toHaveLength(0);
    const lone = await ohs(idp);
    const broken = await server(lone, idp, { [EnvVar.PolicyAssertionFile]: `${idp.assertionFile}.missing` });
    expect((await contextOf(broken.base, uid)) ?? "").not.toContain("Unreached rules.");
    expect(lone.requests).toHaveLength(0);
  });

  test("a token endpoint that hangs does not hold the hook beyond the policy timeout", async () => {
    const idp = authentik(30);
    const service = await ohs(idp);
    const uid = uidOf("ohs-hung");
    service.documents.set(uid, policyDoc({ sessionText: "Hung rules.", ttl_s: 0 }));
    const srv = await server(service, idp, { [EnvVar.PolicyTimeoutMs]: SHORT_TIMEOUT_MS });
    expect(await contextOf(srv.base, uid)).toBe(`Hung rules.\n\npolicy sha256: ${SHA_A}`);
    idp.delayMs = HUNG_ENDPOINT_MS;
    const started = performance.now();
    expect(await contextOf(srv.base, uid)).toBe(`Hung rules.\n\npolicy sha256: ${SHA_A}`);
    expect(performance.now() - started).toBeLessThan(ANSWER_CEILING_MS);
  });

  test("the assertion never reaches the OHS, and no log line holds a token or the assertion", async () => {
    const idp = authentik(30);
    const service = await ohs(idp);
    const uid = uidOf("ohs-secrets");
    service.documents.set(uid, policyDoc({ sessionText: "Secret rules.", ttl_s: 0 }));
    const captured = await startCapturingServer({ ...PROXY, ...idp.env(), [EnvVar.HookLogFile]: "-", [EnvVar.PolicyUrl]: service.url, [EnvVar.UsageFlushMs]: "100" });
    await contextOf(captured.base, uid);
    service.unauthorizedNext = 1;
    await contextOf(captured.base, uid);
    idp.failStatus = 500;
    await contextOf(captured.base, uid);
    idp.failStatus = null;
    idp.delayMs = 0;
    await hook(captured.base, uid, agentCall());
    await eventually(async () => service.requests.find((r) => r.path === USAGE_PATH));
    const out = await captured.stop();
    const assertion = (await Bun.file(idp.assertionFile).text()).trim();
    expect(idp.issued.length).toBeGreaterThan(1);
    expect(out.stderr).toContain("token request failed: HTTP 500");
    for (const secret of [...idp.issued, assertion]) expect(out.stdout + out.stderr).not.toContain(secret);
    expect(JSON.stringify(service.requests)).not.toContain(assertion);
  });
});

describe("e2e: OHS token settings", () => {
  const SETTINGS = [EnvVar.PolicyTokenUrl, EnvVar.PolicyClientId, EnvVar.PolicyAssertionFile] as const;

  test("with HOOK_POLICY_URL set, each missing token setting stops the server at start (exit 2) and names itself", async () => {
    const idp = authentik();
    for (const missing of SETTINGS) {
      const env: Record<string, string> = { ...PROXY, ...idp.env(), [EnvVar.PolicyUrl]: "http://127.0.0.1:9" };
      delete env[missing];
      const r = await refusesToStart(env);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(missing);
      for (const other of SETTINGS.filter((n) => n !== missing)) expect(r.stderr.includes(`${other}, `) || r.stderr.includes(`, ${other}`)).toBe(false);
    }
  }, LOADED_REFUSAL_TIMEOUT_MS);

  test("with none of the three set, the refusal names all three", async () => {
    const r = await refusesToStart({ ...PROXY, [EnvVar.PolicyUrl]: "http://127.0.0.1:9" });
    expect(r.code).toBe(2);
    for (const name of SETTINGS) expect(r.stderr).toContain(name);
  });

  test("HOOK_POLICY_TOKEN is refused (exit 2) and named, with or without HOOK_POLICY_URL", async () => {
    const idp = authentik();
    for (const extra of [{}, { [EnvVar.PolicyUrl]: "http://127.0.0.1:9", ...idp.env() }]) {
      const r = await refusesToStart({ ...PROXY, ...extra, HOOK_POLICY_TOKEN: "a-fixed-secret-value" });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("HOOK_POLICY_TOKEN is no longer supported");
      expect(r.stderr + r.stdout).not.toContain("a-fixed-secret-value");
    }
  }, LOADED_REFUSAL_TIMEOUT_MS);

  test("a token URL that is not a URL, or an assertion path that is not absolute, is refused with the setting named", async () => {
    const idp = authentik();
    for (const [name, value] of [[EnvVar.PolicyTokenUrl, "not a url"], [EnvVar.PolicyAssertionFile, "relative/assertion"]] as const) {
      const r = await refusesToStart({ ...PROXY, ...idp.env(), [EnvVar.PolicyUrl]: "http://127.0.0.1:9", [name]: value });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(name);
    }
  }, LOADED_REFUSAL_TIMEOUT_MS);

  test("without HOOK_POLICY_URL the token settings are not needed and the server starts", async () => {
    const srv = await startServer({ ...PROXY });
    started.push(srv);
    expect((await fetch(`${srv.base}/healthz`)).status).toBe(200);
  });
});
