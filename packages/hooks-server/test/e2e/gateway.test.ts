import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { EnvVar } from "@stateforge-labs/harness-hooks";
import { eventually, refusesToStart, startServer, type RunningServer } from "./harness.ts";
import { sharedAuthentik, stopSharedAuthentik } from "./fake-authentik.ts";
import { fixture, variant } from "./kit.ts";
import { FakePolicyService, SHA_A, closedUrl, policyDoc, startCapturingServer, uidOf } from "./policy-kit.ts";

const UID = uidOf("gateway-1");
const LOADED_REFUSAL_TIMEOUT_MS = 120_000;
const BUDGET_MS = 150;
const LATE_LAYER_MS = 20_000;
const BUDGET_CEILING_MS = 12_000;
const SERVICE_DOWN_CEILING_MS = 5_000;
const USAGE_PATH = "/internal/v1/agent-usage";
const PROXY = { [EnvVar.HookAdmission]: "trusted-proxy" };
const started: RunningServer[] = [];
const authFor = (env: Record<string, string>): Record<string, string> => (env[EnvVar.PolicyUrl] === undefined ? {} : sharedAuthentik().env());
const services: FakePolicyService[] = [];

afterAll(async () => {
  await Promise.all(started.map((s) => s.stop()));
  for (const s of services) s.stop();
  stopSharedAuthentik();
});

const via = (headers: Record<string, string>) => (base: string, body: unknown, harness = "claude") =>
  fetch(`${base}/hook/${harness}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

const asUid = via({ "x-eng-uid": UID, "x-eng-user": "gateway-user", "x-hook-role": "lead", "x-hook-project": "p1" });
const agentCall = (model: string, subagentType: string) => {
  const payload = variant(fixture("claude", "PreToolUse", "agent"), {}, `gw-${crypto.randomUUID()}`) as Record<string, any>;
  payload.tool_input = { ...payload.tool_input, model, subagent_type: subagentType };
  return payload;
};

async function gateway(env: Record<string, string>): Promise<RunningServer> {
  const srv = await startServer({ ...PROXY, ...authFor(env), ...env });
  started.push(srv);
  return srv;
}

describe("e2e: behind a gateway (trusted-proxy)", () => {
  test("a request needs the uid header and a JSON content type, and any Host is accepted", async () => {
    const srv = await gateway({});
    const body = variant(fixture("claude", "SessionStart"), {}, "gw-s1");
    const bare = await fetch(`${srv.base}/hook/claude`, { method: "POST", headers: { "content-type": "application/json", host: "gateway.example" }, body: JSON.stringify(body) });
    expect(bare.status).toBe(401);
    const empty = await via({ "x-eng-uid": "  " })(srv.base, body);
    expect(empty.status).toBe(401);
    const noJson = await fetch(`${srv.base}/hook/claude`, { method: "POST", headers: { "x-eng-uid": UID, "content-type": "text/plain" }, body: "{}" });
    expect(noJson.status).toBe(415);
    const ok = await fetch(`${srv.base}/hook/claude`, { method: "POST", headers: { "x-eng-uid": UID, "content-type": "application/json", host: "gateway.example" }, body: JSON.stringify(body) });
    expect(ok.status).toBe(200);
  });

  test("/healthz is ready with the policy service down", async () => {
    const srv = await gateway({ [EnvVar.PolicyUrl]: await closedUrl() });
    expect(await (await fetch(`${srv.base}/healthz`)).text()).toBe("ok");
  });

  test("a PreToolUse Agent call is denied from the policy, with a fix text, and the decision is reported as usage", async () => {
    const service = await new FakePolicyService().start();
    services.push(service);
    service.documents.set(UID, policyDoc());
    const srv = await gateway({
      [EnvVar.PolicyUrl]: service.url,
      [EnvVar.UsageFlushMs]: "100",
    });
    const res = await asUid(srv.base, agentCall("opus", "reader"));
    expect(res.status).toBe(200);
    const out = (await res.json()) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain("Fix:");
    const resolve = service.requests.find((r) => r.path.endsWith("resolve"));
    expect(resolve?.headers["x-eng-internal-caller"]).toBe("hooks-server");
    expect(service.authentik.isValid(resolve?.headers.authorization?.replace(/^Bearer /, "") ?? "")).toBe(true);
    expect(resolve?.headers["x-eng-internal-token"]).toBeUndefined();
    expect(resolve?.body.principal.uid).toBe(UID);
    expect(resolve?.body.role).toBe("lead");
    expect(resolve?.body.project).toBe("p1");
    const usage = await eventually(async () => service.requests.find((r) => r.path === USAGE_PATH));
    expect(usage.body.records[0].decision).toBe("deny");
    expect(usage.body.records[0].uid).toBe(UID);
    expect(JSON.stringify(usage.body)).not.toContain("PLACEHOLDER-prompt");
  });

  test("SIGTERM flushes the queued usage records before the server exits", async () => {
    const service = await new FakePolicyService().start();
    services.push(service);
    service.documents.set(UID, policyDoc());
    const srv = await startServer({ ...PROXY, ...sharedAuthentik().env(), [EnvVar.PolicyUrl]: service.url, [EnvVar.UsageFlushMs]: "3600000" });
    const res = await asUid(srv.base, agentCall("opus", "reader"));
    expect(res.status).toBe(200);
    expect(service.requests.some((r) => r.path === USAGE_PATH)).toBe(false);
    expect(await srv.stop()).toBe(0);
    const usage = service.requests.find((r) => r.path === USAGE_PATH);
    expect(usage?.body.records[0].decision).toBe("deny");
  });

  test("session start injects the policy text with its sha256, and an allowed Agent call passes", async () => {
    const service = await new FakePolicyService().start();
    services.push(service);
    service.documents.set(UID, policyDoc());
    const srv = await gateway({ [EnvVar.PolicyUrl]: service.url });
    const start = (await (await asUid(srv.base, variant(fixture("claude", "SessionStart"), {}, "gw-s2"))).json()) as { hookSpecificOutput?: { additionalContext?: string } };
    expect(start.hookSpecificOutput?.additionalContext).toContain(SHA_A);
    const allowed = await (await asUid(srv.base, agentCall("haiku", "reader"))).json();
    expect(allowed).toEqual({});
  });

  test("a claim outside HOOK_CLAIMS is not seen by the policy request", async () => {
    const service = await new FakePolicyService().start();
    services.push(service);
    service.documents.set(UID, policyDoc());
    const srv = await gateway({ [EnvVar.PolicyUrl]: service.url, [EnvVar.HookClaims]: "project" });
    await asUid(srv.base, variant(fixture("claude", "SessionStart"), {}, "gw-s3"));
    const resolve = service.requests.find((r) => r.path.endsWith("resolve"));
    expect(resolve?.body.project).toBe("p1");
    expect(resolve?.body.role).toBeNull();
  });

  test("the budget answers {} when a layer is slow, and the shutdown does not wait for it", async () => {
    const srv = await gateway({ [EnvVar.HookBudgetMs]: String(BUDGET_MS), [EnvVar.HookMiddleware]: join(import.meta.dir, "middleware-modules", "late.ts"), [EnvVar.HookMiddlewareTimeoutMs]: String(LATE_LAYER_MS) });
    const started = performance.now();
    const res = await asUid(srv.base, variant(fixture("claude", "SessionStart"), {}, "gw-s4"));
    expect(await res.json()).toEqual({});
    expect(performance.now() - started).toBeLessThan(BUDGET_CEILING_MS);
  });

  test("with the policy service down the hook answers {} at once", async () => {
    const srv = await gateway({ [EnvVar.PolicyUrl]: await closedUrl() });
    const started = performance.now();
    const res = await asUid(srv.base, variant(fixture("claude", "SessionStart"), {}, "gw-s5"));
    expect(await res.json()).toEqual({});
    expect(performance.now() - started).toBeLessThan(SERVICE_DOWN_CEILING_MS);
  });

  test("HOOK_LOG_FILE=- writes the log lines to stdout and no token or assertion reaches the output", async () => {
    const service = await new FakePolicyService().start();
    services.push(service);
    service.documents.set(UID, policyDoc());
    const srv = await startCapturingServer({ ...PROXY, ...service.authentik.env(), [EnvVar.HookLogFile]: "-", [EnvVar.PolicyUrl]: service.url });
    await asUid(srv.base, variant(fixture("claude", "SessionStart"), {}, "gw-s6"));
    const out = await srv.stop();
    expect(out.stdout).toContain('"event":"SessionStart"');
    expect(service.authentik.issued.length).toBeGreaterThan(0);
    const assertion = (await Bun.file(service.authentik.assertionFile).text()).trim();
    for (const secret of [...service.authentik.issued, assertion]) expect(out.stdout + out.stderr).not.toContain(secret);
  });
});

describe("e2e: admission settings", () => {
  test("an unknown HOOK_ADMISSION is refused", async () => {
    const r = await refusesToStart({ [EnvVar.HookAdmission]: "open" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(EnvVar.HookAdmission);
  });

  test("token admission without a token is refused", async () => {
    const r = await refusesToStart({ [EnvVar.HookAdmission]: "token" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(EnvVar.HookToken);
  });

  test("a non-loopback address is refused unless the mode is trusted-proxy", async () => {
    const refused = await refusesToStart({ [EnvVar.HookHost]: "0.0.0.0" });
    expect(refused.code).toBe(2);
    const srv = await gateway({ [EnvVar.HookHost]: "0.0.0.0" });
    expect((await fetch(`${srv.base}/healthz`)).status).toBe(200);
  });

  test("a bad HOOK_POLICY_URL, HOOK_CLAIMS or HOOK_BUDGET_MS is refused with the variable named", async () => {
    for (const [name, value] of [[EnvVar.PolicyUrl, "not a url"], [EnvVar.HookClaims, "Bad Name"], [EnvVar.HookBudgetMs, "-1"]] as const) {
      const r = await refusesToStart({ ...PROXY, [name]: value });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(name);
    }
  }, LOADED_REFUSAL_TIMEOUT_MS);
});
