import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { EffectivePolicySchema } from "../../src/policy/index.ts";
import { POLICY_RESOLVE_PATH } from "../../src/policy/constants.ts";
import { stopSharedAuthentik } from "./fake-authentik.ts";
import { startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { answerOf, asUser, closedUrl, FakePolicyService, policyDoc, policyEnv, SHA_A, SHA_B, startCapturingServer, uidOf } from "./policy-kit.ts";

const sessionStart = (patch: Record<string, unknown>) => variant(fixture("claude", "SessionStart", "01-startup"), patch);
const contextOf = (body: Record<string, any>): string | undefined => body.hookSpecificOutput?.additionalContext;
const BUILT_IN = "Delegation rules";
const SERVICE_DOWN_CEILING_MS = 5_000;
const SLOW_SERVICE_MS = 20_000;
const SLOW_CEILING_MS = 12_000;

const service = new FakePolicyService();
const servers: RunningServer[] = [];
let main: RunningServer;

beforeAll(async () => {
  await service.start();
  main = await startServer(policyEnv(service));
});

afterAll(async () => {
  await main?.stop();
  await Promise.all(servers.map((s) => s.stop()));
  service.stop();
  stopSharedAuthentik();
});

describe("e2e: policy at session start", () => {
  test("the session start text is the policy text with its sha256 line, and the built-in text is not injected", async () => {
    service.documents.set(uidOf("text"), policyDoc({ sessionText: "Team A rules." }));
    const body = sessionStart(asUser(uidOf("text")));
    const json = await answerOf(main.base, "claude", body);
    expect(contextOf(json)).toBe(`Team A rules.\n\npolicy sha256: ${SHA_A}`);
    expect(JSON.stringify(json)).not.toContain(BUILT_IN);
  });

  test("two users with different documents each get their own text, and a second call by one user is served from the cache", async () => {
    service.documents.set(uidOf("cache-a"), policyDoc({ sessionText: "Cache A rules." }));
    service.documents.set(uidOf("cache-b"), policyDoc({ sessionText: "Cache B rules.", sha256: SHA_B }));
    const a1 = await answerOf(main.base, "claude", sessionStart(asUser(uidOf("cache-a"))));
    const b1 = await answerOf(main.base, "claude", sessionStart(asUser(uidOf("cache-b"))));
    const a2 = await answerOf(main.base, "claude", sessionStart(asUser(uidOf("cache-a"))));
    expect(contextOf(a1)).toBe(`Cache A rules.\n\npolicy sha256: ${SHA_A}`);
    expect(contextOf(b1)).toBe(`Cache B rules.\n\npolicy sha256: ${SHA_B}`);
    expect(contextOf(a2)).toBe(contextOf(a1));
    expect(JSON.stringify(b1)).not.toContain("Cache A");
    expect(service.countFor(uidOf("cache-a"))).toBe(1);
    expect(service.countFor(uidOf("cache-b"))).toBe(1);
  });

  test("an answer that carries explicit null for every unset optional field (as eng serialises it) is a valid policy", async () => {
    const doc = policyDoc({ sessionText: "Null rules." }) as Record<string, any>;
    doc.contexts.subagent_start = null;
    doc.origins = null;
    doc.roles = { reader: { models: null, efforts: null, subagent_types: null, max_brief_chars: null, needs_owner_ok: null } };
    doc.child_agents = [{ id: "rule-1", launcher: "claude", account: null, forbid: null, message: "no" }];
    service.documents.set(uidOf("nulls"), doc);
    const json = await answerOf(main.base, "claude", sessionStart(asUser(uidOf("nulls"))));
    expect(contextOf(json)).toBe(`Null rules.\n\npolicy sha256: ${SHA_A}`);
  });

  test("a request without identity does not call the service and keeps the built-in text", async () => {
    const before = service.requests.length;
    const json = await answerOf(main.base, "claude", sessionStart({}));
    expect(contextOf(json)?.startsWith(BUILT_IN)).toBe(true);
    expect(service.requests.length).toBe(before);
  });

  test("an identity whose uid is not a UUID is treated as no identity: no request, and the built-in text stays", async () => {
    const before = service.requests.length;
    const json = await answerOf(main.base, "claude", sessionStart(asUser("legacy-user-7")));
    expect(contextOf(json)?.startsWith(BUILT_IN)).toBe(true);
    expect(service.requests.length).toBe(before);
  });

  test("the request carries the caller, the token, the identity headers and the principal, and the claims", async () => {
    service.documents.set(uidOf("headers"), policyDoc({ sessionText: "Headers rules." }));
    const claims = { project: "acme/bracket", role: "lead", domain: "mechanical" };
    await answerOf(main.base, "claude", sessionStart({ ...asUser(uidOf("headers"), claims), __test_user: "ana", __test_groups: ["ops", "dev"], __test_locale: "fr-FR" }));
    const request = service.requests.find((r) => r.body.principal?.uid === uidOf("headers"));
    expect(request).toBeDefined();
    expect(request?.path).toBe("/internal/v1/agent-policy/resolve");
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.headers["x-eng-internal-caller"]).toBe("hooks-test");
    expect(service.authentik.isValid(request?.headers.authorization?.replace(/^Bearer /, "") ?? "")).toBe(true);
    expect(request?.headers["x-eng-internal-token"]).toBeUndefined();
    expect(request?.headers["x-eng-uid"]).toBe(uidOf("headers"));
    expect(request?.headers["x-eng-user"]).toBe("ana");
    expect(request?.headers["x-eng-groups"]).toBe("ops,dev");
    expect(request?.headers["x-eng-locale"]).toBe("fr-FR");
    expect(request?.body).toEqual({
      principal: { uid: uidOf("headers"), user: "ana", groups: ["ops", "dev"] },
      project: "acme/bracket",
      domain: "mechanical",
      role: "lead",
      agent_type: null,
    });
  });

  test("a domain kind that the server does not know still parses, and the text is served", async () => {
    service.documents.set(uidOf("kind"), policyDoc({ sessionText: "Kind rules.", domains: { audit: { route: "/eng/audit", tool_prefixes: ["aud_"], guides: [], kind: "auditor" } } }));
    const json = await answerOf(main.base, "claude", sessionStart(asUser(uidOf("kind"))));
    expect(contextOf(json)).toBe(`Kind rules.\n\npolicy sha256: ${SHA_A}`);
  });

  test("an empty tool prefix makes the policy invalid, so the call fails open with {}", async () => {
    service.documents.set(uidOf("empty-prefix"), policyDoc({ sessionText: "Empty prefix rules.", domains: { mechanical: { route: "/eng/mechanical", tool_prefixes: [""], guides: [], kind: "specialist" } } }));
    expect(EffectivePolicySchema.safeParse(policyDoc({ domains: { mechanical: { route: "/eng/mechanical", tool_prefixes: [""], guides: [], kind: "specialist" } } })).success).toBe(false);
    const json = await answerOf(main.base, "claude", sessionStart(asUser(uidOf("empty-prefix"))));
    expect(json).toEqual({});
  });

  test("a document without layers, or with a ttl_s over 86400, is invalid, so the call fails open with {}", async () => {
    const noLayers = uidOf("no-layers");
    const longTtl = uidOf("long-ttl");
    service.documents.set(noLayers, policyDoc({ sessionText: "No layers rules.", layers: undefined }));
    service.documents.set(longTtl, policyDoc({ sessionText: "Long ttl rules.", ttl_s: 86401 }));
    expect(await answerOf(main.base, "claude", sessionStart(asUser(noLayers)))).toEqual({});
    expect(await answerOf(main.base, "claude", sessionStart(asUser(longTtl)))).toEqual({});
  });

  test("a redirect from the policy service is not followed, so the target gets no request and the answer is {}", async () => {
    const target = await new FakePolicyService().start();
    target.documents.set(uidOf("redirect"), policyDoc({ sessionText: "Redirect rules." }));
    const redirector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 302, headers: { location: `${target.url}${POLICY_RESOLVE_PATH}` } }),
    });
    try {
      const redirected = await startServer(policyEnv(`http://127.0.0.1:${redirector.port}`));
      servers.push(redirected);
      const json = await answerOf(redirected.base, "claude", sessionStart(asUser(uidOf("redirect"))));
      expect(json).toEqual({});
      expect(target.requests.length).toBe(0);
    } finally {
      redirector.stop(true);
      target.stop();
    }
  });

  test("a service that is down at start answers {} quickly, with no built-in text", async () => {
    const down = await startServer(policyEnv(await closedUrl()));
    servers.push(down);
    const started = performance.now();
    const res = await fetch(`${down.base}/hook/claude`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sessionStart(asUser(uidOf("down")))),
    });
    const json = await res.json();
    expect(performance.now() - started).toBeLessThan(SERVICE_DOWN_CEILING_MS);
    expect(json).toEqual({});
  });

  test("when the service fails after a copy expired, the last good copy is served and the service is not asked again inside the retry window", async () => {
    service.documents.set(uidOf("stale"), policyDoc({ sessionText: "Stale-OK rules.", ttl_s: 1 }));
    const fresh = await answerOf(main.base, "claude", sessionStart(asUser(uidOf("stale"))));
    expect(contextOf(fresh)).toBe(`Stale-OK rules.\n\npolicy sha256: ${SHA_A}`);
    await Bun.sleep(1100);
    service.failStatus = 500;
    try {
      const failed = await answerOf(main.base, "claude", sessionStart(asUser(uidOf("stale"))));
      expect(contextOf(failed)).toBe(contextOf(fresh));
      const countAfterFailure = service.countFor(uidOf("stale"));
      const backedOff = await answerOf(main.base, "claude", sessionStart(asUser(uidOf("stale"))));
      expect(contextOf(backedOff)).toBe(contextOf(fresh));
      expect(service.countFor(uidOf("stale"))).toBe(countAfterFailure);
    } finally {
      service.failStatus = null;
    }
  });

  test("a policy response whose content-length is over the 1 MiB cap is refused, so the call fails open with {}", async () => {
    service.documents.set(uidOf("oversize"), policyDoc({ sessionText: "Oversize rules." }));
    service.declareOversize = true;
    try {
      const json = await answerOf(main.base, "claude", sessionStart(asUser(uidOf("oversize"))));
      expect(json).toEqual({});
    } finally {
      service.declareOversize = false;
    }
  });

  test(`a service slower than the timeout is abandoned, and the answer comes within ${SLOW_CEILING_MS} ms`, async () => {
    const slow = await startServer(policyEnv(service, { TEST_POLICY_TIMEOUT_MS: "200" }));
    servers.push(slow);
    service.documents.set(uidOf("slow"), policyDoc({ sessionText: "Slow rules." }));
    service.delayMs = SLOW_SERVICE_MS;
    try {
      const started = performance.now();
      const json = await answerOf(slow.base, "claude", sessionStart(asUser(uidOf("slow"))));
      expect(performance.now() - started).toBeLessThan(SLOW_CEILING_MS);
      expect(json).toEqual({});
    } finally {
      service.delayMs = 0;
    }
  });

  test.each([404, 403, 422])("a %i answer for a project the person may not read gives {} at start, with no built-in text, and no new request inside the retry window", async (status) => {
    const uid = uidOf(`denied-${status}`);
    service.documents.set(uid, policyDoc({ sessionText: "Denied rules." }));
    service.failStatus = status;
    try {
      expect(await answerOf(main.base, "claude", sessionStart(asUser(uid, { project: "acme/private" })))).toEqual({});
      const count = service.countFor(uid);
      expect(count).toBe(1);
      expect(await answerOf(main.base, "claude", sessionStart(asUser(uid, { project: "acme/private" })))).toEqual({});
      expect(service.countFor(uid)).toBe(count);
    } finally {
      service.failStatus = null;
    }
  });

  test("the token never appears in the server's stdout or stderr, even when a call fails", async () => {
    const captured = await startCapturingServer(policyEnv(service));
    service.failStatus = 500;
    try {
      await answerOf(captured.base, "claude", sessionStart(asUser(uidOf("leak"))));
    } finally {
      service.failStatus = null;
    }
    const { stdout, stderr } = await captured.stop();
    expect(stderr).toContain("policy service: HTTP 500");
    expect(service.authentik.issued.length).toBeGreaterThan(0);
    for (const secret of [...service.authentik.issued, await Bun.file(service.authentik.assertionFile).text().then((t) => t.trim())]) {
      expect(stdout).not.toContain(secret);
      expect(stderr).not.toContain(secret);
    }
  });
});
