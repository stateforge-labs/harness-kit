import { afterAll, describe, expect, test } from "bun:test";
import { EnvVar } from "@stateforge-labs/harness-hooks";
import { startGatewayProxy, type GatewayProxy } from "./gateway-proxy.ts";
import { eventually, refusesToStart, startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { FakePolicyService, LOGIN_HEADERS, policyDoc, uidOf } from "./policy-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

/**
 * The OHS leg: the gateway logs the person in and writes the identity headers; hooks-server forwards that identity to
 * the OHS as an internal call with the plain caller name and has no login of its own.
 */
const PROXY = { [EnvVar.HookAdmission]: "trusted-proxy" };
const USAGE_PATH = "/internal/v1/agent-usage";
const PERSON = uidOf("ohs-forward");
const CLIENT_JWT = "client-jwt-5c0e9a13";
const LOADED_REFUSAL_TIMEOUT_MS = 120_000;

const started: RunningServer[] = [];
const proxies: GatewayProxy[] = [];
const services: FakePolicyService[] = [];

afterAll(async () => {
  await Promise.all(started.map((s) => s.stop()));
  for (const p of proxies) await p.stop();
  for (const s of services) s.stop();
});

async function rig(): Promise<{ service: FakePolicyService; server: RunningServer; proxy: GatewayProxy }> {
  const service = await new FakePolicyService().start();
  services.push(service);
  service.documents.set(PERSON, policyDoc({ sessionText: "Forwarded rules." }));
  const server = await startServer({ ...PROXY, [EnvVar.PolicyUrl]: service.url, [EnvVar.UsageFlushMs]: "100" });
  started.push(server);
  const proxy = startGatewayProxy({
    target: server.base,
    identity: { uid: PERSON, user: "ana", groups: "ops,dev", locale: "fr-FR" },
    keepAuthorization: true,
  });
  proxies.push(proxy);
  return { service, server, proxy };
}

const post = (proxy: GatewayProxy, body: unknown): Promise<Response> =>
  fetch(`${proxy.base}/hooks/hook/claude`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${CLIENT_JWT}`, "x-hook-project": "acme/bracket", "x-hook-role": "lead", "x-hook-domain": "mechanical" },
    body: JSON.stringify(body),
  });

const agentCall = (): Record<string, any> => {
  const payload = variant(fixture("claude", "PreToolUse", "agent"), {}, `fwd-${crypto.randomUUID()}`) as Record<string, any>;
  payload.tool_input = { ...payload.tool_input, model: "opus", subagent_type: "reader" };
  return payload;
};

describe("e2e: the OHS receives the forwarded identity, never a login of hooks-server", () => {
  test("the policy call carries the person's identity headers, the caller name and the project, and no authorization or token header", async () => {
    const { service, proxy } = await rig();
    const res = await post(proxy, variant(fixture("claude", "SessionStart"), {}, `fwd-${crypto.randomUUID()}`));
    expect(res.status).toBe(200);
    const resolve = service.requests.find((r) => r.path.endsWith("resolve"));
    expect(resolve).toBeDefined();
    expect(resolve?.headers["x-eng-uid"]).toBe(PERSON);
    expect(resolve?.headers["x-eng-user"]).toBe("ana");
    expect(resolve?.headers["x-eng-groups"]).toBe("ops,dev");
    expect(resolve?.headers["x-eng-locale"]).toBe("fr-FR");
    expect(resolve?.headers["x-eng-internal-caller"]).toBe("hooks-server");
    expect(resolve?.body.principal).toEqual({ uid: PERSON, user: "ana", groups: ["ops", "dev"] });
    expect(resolve?.body.project).toBe("acme/bracket");
    expect(resolve?.body.role).toBe("lead");
    expect(resolve?.body.domain).toBe("mechanical");
    for (const name of LOGIN_HEADERS) expect(resolve?.headers[name]).toBeUndefined();
    expect(JSON.stringify(resolve?.headers)).not.toContain(CLIENT_JWT);
  });

  test("the usage report carries the caller name and no authorization or token header; the records name the person", async () => {
    const { service, proxy } = await rig();
    const res = await post(proxy, agentCall());
    expect(res.status).toBe(200);
    const usage = await eventually(async () => service.requests.find((r) => r.path === USAGE_PATH));
    expect(usage.headers["x-eng-internal-caller"]).toBe("hooks-server");
    for (const name of LOGIN_HEADERS) expect(usage.headers[name]).toBeUndefined();
    expect(JSON.stringify(usage.headers)).not.toContain(CLIENT_JWT);
    expect(usage.body.records[0].uid).toBe(PERSON);
  });

  test("a second person gets a call with their own identity, not the first person's", async () => {
    const { service, proxy } = await rig();
    const other = uidOf("ohs-forward-other");
    service.documents.set(other, policyDoc());
    await post(proxy, variant(fixture("claude", "SessionStart"), {}, `fwd-${crypto.randomUUID()}`));
    proxy.identity = { uid: other, user: "bo" };
    await post(proxy, variant(fixture("claude", "SessionStart"), {}, `fwd-${crypto.randomUUID()}`));
    const calls = service.requests.filter((r) => r.path.endsWith("resolve"));
    expect(calls.map((c) => c.headers["x-eng-uid"])).toEqual([PERSON, other]);
    expect(calls[1]?.headers["x-eng-user"]).toBe("bo");
    expect(calls[1]?.headers["x-eng-groups"]).toBeUndefined();
  });
});

describe("e2e: hooks-server holds no static token for the OHS", () => {
  test("HOOK_POLICY_TOKEN is refused (exit 2) and named, with or without HOOK_POLICY_URL, and the value is not echoed", async () => {
    const withUrl: Record<string, string> = { [EnvVar.PolicyUrl]: "http://127.0.0.1:9" };
    for (const extra of [{} as Record<string, string>, withUrl]) {
      const r = await refusesToStart({ ...PROXY, ...extra, HOOK_POLICY_TOKEN: "a-fixed-secret-value" });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("HOOK_POLICY_TOKEN is not supported");
      expect(r.stderr + r.stdout).not.toContain("a-fixed-secret-value");
    }
  }, LOADED_REFUSAL_TIMEOUT_MS);

  test("HOOK_POLICY_URL alone is enough: the server starts with no other OHS setting", async () => {
    const service = await new FakePolicyService().start();
    services.push(service);
    const srv = await startServer({ ...PROXY, [EnvVar.PolicyUrl]: service.url });
    started.push(srv);
    expect((await fetch(`${srv.base}/healthz`)).status).toBe(200);
  });
});
