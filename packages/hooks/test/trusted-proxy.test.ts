import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixturesDir } from "./fixtures-dir.ts";
import { AdmissionMode, createHookHandler, type AdmissionConfig, type HookHandler } from "../src/endpoint/index.ts";
import { adapters, Pipeline, type HookContext, type Middleware } from "../src/index.ts";
import { mergeReplies } from "../src/core/pipeline.ts";

const MAX_BODY = 10000;
const JSON_HEADERS = { "content-type": "application/json" };
const PATH = "http://gateway.invalid/hook/claude";
const GATEWAY_HOST = "gateway.example.test";
const HEADERS = { uid: "x-auth-uid", user: "x-auth-user", groups: "x-auth-groups", locale: "x-auth-locale" };
const TRUSTED: AdmissionConfig = { mode: AdmissionMode.TrustedProxy, headers: HEADERS };
const LONG_UID = "u".repeat(257);
const MAX_UID = "u".repeat(256);
const CLAIM_TEAM = "x-hook-team";
const CLAIM_TICKET = "x-hook-ticket";
const CLAIM_ROLE = "x-hook-role";

const writeCall = (): Record<string, unknown> => JSON.parse(readFileSync(join(fixturesDir, "claude", "PreToolUse", "01-write.json"), "utf8"));

const recorder = (seen: HookContext[]): Middleware => (ctx) => {
  seen.push(ctx);
  return {};
};

interface Built {
  handler: HookHandler;
  seen: HookContext[];
}

const build = (admission: AdmissionConfig, claims?: readonly string[]): Built => {
  const seen: HookContext[] = [];
  const handler = createHookHandler({
    adapters,
    pipeline: new Pipeline().use(recorder(seen)),
    admission,
    maxBodyBytes: MAX_BODY,
    claims,
  });
  return { handler, seen };
};

const post = (handler: HookHandler, headers: Record<string, string>, host = GATEWAY_HOST): Promise<Response> =>
  handler(new Request(PATH, { method: "POST", headers: { host, ...JSON_HEADERS, ...headers }, body: JSON.stringify(writeCall()) }));

describe("trusted-proxy admission", () => {
  test("a request with a uid is admitted and the pipeline sees the identity", async () => {
    const { handler, seen } = build(TRUSTED);
    const res = await post(handler, { [HEADERS.uid]: "alice", [HEADERS.user]: "Alice A", [HEADERS.groups]: "dev, ops", [HEADERS.locale]: "fr-FR" });
    expect(res.status).toBe(200);
    expect(seen[0]!.identity).toEqual({ uid: "alice", user: "Alice A", groups: ["dev", "ops"], locale: "fr-FR" });
  });

  test("a missing, blank or over-long uid is a 401", async () => {
    const { handler, seen } = build(TRUSTED);
    expect((await post(handler, {})).status).toBe(401);
    expect((await post(handler, { [HEADERS.uid]: "   " })).status).toBe(401);
    expect((await post(handler, { [HEADERS.uid]: LONG_UID })).status).toBe(401);
    expect((await post(handler, { [HEADERS.uid]: MAX_UID })).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test("a request without a JSON content type is a 415", async () => {
    const { handler, seen } = build(TRUSTED);
    const res = await post(handler, { [HEADERS.uid]: "alice", "content-type": "text/plain" });
    expect(res.status).toBe(415);
    expect(seen).toHaveLength(0);
  });

  test("any Host is accepted, since the gateway host is arbitrary", async () => {
    const { handler } = build(TRUSTED);
    expect((await post(handler, { [HEADERS.uid]: "alice" }, "gateway.example.test")).status).toBe(200);
    expect((await post(handler, { [HEADERS.uid]: "alice" }, "10.0.0.7:8443")).status).toBe(200);
  });

  test("groups are split on commas, trimmed and empties dropped; absent user and locale are null", async () => {
    const { handler, seen } = build(TRUSTED);
    await post(handler, { [HEADERS.uid]: "alice", [HEADERS.groups]: " dev ,, ops ,  " });
    expect(seen[0]!.identity).toEqual({ uid: "alice", user: null, groups: ["dev", "ops"], locale: null });
    await post(handler, { [HEADERS.uid]: "bob", [HEADERS.user]: "  ", [HEADERS.groups]: " , " });
    expect(seen[1]!.identity).toEqual({ uid: "bob", user: null, groups: [], locale: null });
  });

  test("a uid with a comma or a space is a 401", async () => {
    const { handler, seen } = build(TRUSTED);
    expect((await post(handler, { [HEADERS.uid]: "alice, bob" })).status).toBe(401);
    expect((await post(handler, { [HEADERS.uid]: "alice bob" })).status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  test("a uid with unicode is a 401", async () => {
    const { handler, seen } = build(TRUSTED);
    expect((await post(handler, { [HEADERS.uid]: "alic\u00e9" })).status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  test("an invalid locale becomes null and an over-long user becomes null", async () => {
    const { handler, seen } = build(TRUSTED);
    await post(handler, { [HEADERS.uid]: "alice", [HEADERS.locale]: "fr FR!", [HEADERS.user]: "u".repeat(257) });
    expect(seen[0]!.identity).toEqual({ uid: "alice", user: null, groups: [], locale: null });
  });

  test("70 groups are capped to 64", async () => {
    const { handler, seen } = build(TRUSTED);
    const groups = Array.from({ length: 70 }, (_, i) => `g${i}`).join(",");
    await post(handler, { [HEADERS.uid]: "alice", [HEADERS.groups]: groups });
    expect(seen[0]!.identity!.groups).toHaveLength(64);
    expect(seen[0]!.identity!.groups[63]).toBe("g63");
  });

  test("the identity is absent in loopback admission", async () => {
    const { handler, seen } = build({ mode: AdmissionMode.Loopback });
    await post(handler, { [HEADERS.uid]: "alice" }, "localhost");
    expect(seen[0]!.identity).toBeUndefined();
  });
});

describe("claims", () => {
  const CLAIMS = ["team", "ticket"];

  test("an allow-listed claim with a good value is kept, a bad value is dropped", async () => {
    const { handler, seen } = build({ mode: AdmissionMode.Loopback }, CLAIMS);
    await post(handler, { [CLAIM_TEAM]: "  platform  ", [CLAIM_TICKET]: "bad value!" }, "localhost");
    expect(seen[0]!.claims).toEqual({ team: "platform" });
  });

  test("a claim that is not on the allow-list is never read, even when the client sends it", async () => {
    const { handler, seen } = build({ mode: AdmissionMode.Loopback }, CLAIMS);
    await post(handler, { [CLAIM_ROLE]: "admin", [CLAIM_TEAM]: "platform" }, "localhost");
    expect(seen[0]!.claims).toEqual({ team: "platform" });
  });

  test("claims are read in trusted-proxy admission too, and are {} when none are listed", async () => {
    const listed = build(TRUSTED, CLAIMS);
    await post(listed.handler, { [HEADERS.uid]: "alice", [CLAIM_TICKET]: "ABC-123" });
    expect(listed.seen[0]!.claims).toEqual({ ticket: "ABC-123" });
    const none = build(TRUSTED);
    await post(none.handler, { [HEADERS.uid]: "alice", [CLAIM_TICKET]: "ABC-123" });
    expect(none.seen[0]!.claims).toEqual({});
  });

  test("a claim name that does not match the rule throws at construction", () => {
    for (const name of ["Team", "has space", "", "a".repeat(33)]) {
      expect(() => build({ mode: AdmissionMode.Loopback }, [name])).toThrow(TypeError);
    }
  });
});

describe("mergeReplies", () => {
  test("two asks are merged: reasons joined by a blank line, hint from the first", () => {
    const merged = mergeReplies(
      { ask: { reason: "first reason", hint: "first hint" } },
      { ask: { reason: "second reason", hint: "second hint" } },
    );
    expect(merged.ask).toEqual({ reason: "first reason\n\nsecond reason", hint: "first hint" });
  });
});
