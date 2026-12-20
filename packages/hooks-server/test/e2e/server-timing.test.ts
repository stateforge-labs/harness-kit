import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { asUser, FakePolicyService, policyDoc, policyEnv, postHook, uidOf } from "./policy-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

const TOTAL = /^total;dur=\d+\.\d{2}$/;
const WITH_POLICY = /^total;dur=\d+\.\d{2}, policy;desc="(hit|miss)";dur=\d+\.\d{2}$/;
const policyOf = (res: Response): string | undefined => /desc="(hit|miss)"/.exec(res.headers.get("server-timing") ?? "")?.[1];
const sessionStart = (uid: string) => variant(fixture("claude", "SessionStart", "01-startup"), asUser(uid));

const service = new FakePolicyService();
let main: RunningServer;
let plain: RunningServer;

beforeAll(async () => {
  await service.start();
  main = await startServer(policyEnv(service));
  plain = await startServer();
});

afterAll(async () => {
  await main?.stop();
  await plain?.stop();
  service.stop();
});

describe("e2e: Server-Timing on hook answers", () => {
  test("a policy lookup is reported as a miss, then as a hit from the cache, with total first", async () => {
    service.documents.set(uidOf("timing"), policyDoc({ sessionText: "Timing rules." }));
    const first = await postHook(main.base, "claude", sessionStart(uidOf("timing")));
    const second = await postHook(main.base, "claude", sessionStart(uidOf("timing")));
    for (const res of [first, second]) {
      expect(res.status).toBe(200);
      expect(res.headers.get("server-timing")).toMatch(WITH_POLICY);
    }
    expect([policyOf(first), policyOf(second)]).toEqual(["miss", "hit"]);
    expect(service.countFor(uidOf("timing"))).toBe(1);
  });

  test("a policy that cannot be fetched is a miss each time, and the answer still carries the header", async () => {
    const before = service.requests.length;
    const res = await postHook(main.base, "claude", sessionStart(uidOf("no-document")));
    expect(res.status).toBe(200);
    expect(policyOf(res)).toBe("miss");
    expect(service.requests.length).toBeGreaterThan(before);
  });

  test("a hook the policy does not look at has total only", async () => {
    const res = await postHook(main.base, "claude", variant(fixture("claude", "PostToolUse"), asUser(uidOf("timing"))));
    expect(res.status).toBe(200);
    expect(res.headers.get("server-timing")).toMatch(TOTAL);
  });

  test("a server without a policy gives total only, for every harness", async () => {
    for (const harness of ["claude", "codex"]) {
      const res = await postHook(plain.base, harness, fixture(harness, "SessionStart").payload);
      expect(res.status).toBe(200);
      expect(res.headers.get("server-timing")).toMatch(TOTAL);
    }
  });

  test("refused and failed hook requests carry total too, and other routes do not", async () => {
    const unknown = await postHook(plain.base, "nope", {});
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("server-timing")).toMatch(TOTAL);
    const get = await fetch(`${plain.base}/hook/claude`);
    expect(get.status).toBe(405);
    expect(get.headers.get("server-timing")).toMatch(TOTAL);
    const bad = await fetch(`${plain.base}/hook/claude`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    expect(bad.status).toBe(400);
    expect(bad.headers.get("server-timing")).toMatch(TOTAL);
    expect((await fetch(`${plain.base}/healthz`)).headers.get("server-timing")).toBeNull();
  });
});
