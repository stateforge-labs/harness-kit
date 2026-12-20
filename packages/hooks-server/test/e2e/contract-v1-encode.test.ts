import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { EnvVar } from "@stateforge-labs/harness-hooks";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

const mod = (name: string) => join(import.meta.dir, "middleware-modules", `${name}.ts`);
const S: Record<string, RunningServer> = {};

beforeAll(async () => {
  const names = ["v1-everything", "v1-deny", "v1-allow", "v1-continue", "v1-clears"];
  const started = await Promise.all([
    ...names.map((n) => startServer({ [EnvVar.HookMiddleware]: mod(n) })),
    startServer({ [EnvVar.HookMiddleware]: [mod("v1-clears"), mod("v1-deny")].join(",") }),
    startServer({}),
  ]);
  names.forEach((n, i) => (S[n] = started[i]!));
  S.layered = started[names.length]!;
  S.baseline = started[names.length + 1]!;
}, 30_000);
afterAll(() => Promise.all(Object.values(S).map((s) => s.stop())));

async function answer(srv: RunningServer, harness: string, event: string): Promise<unknown> {
  const res = await fetch(`${srv.base}/hook/${harness}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(variant(fixture(harness, event))),
  });
  expect(res.status).toBe(200);
  return res.json();
}

const DENY_EVERYTHING = "V1-DENY-REASON";
const DENY_WITH_HINT = "V1-DENY-REASON\nV1-DENY-HINT";
const CONTINUE_ONE = "V1-CONTINUE-REASON";
const CONTINUE_MISSING = "V1-CONTINUE-REASON\n- V1-MISSING-1\n- V1-MISSING-2";

for (const harness of ["claude", "codex"] as const) {
  describe(`e2e: contract v1 encoding, ${harness}`, () => {
    test("PreToolUse: deny wins over context (v1-everything)", async () => {
      expect(await answer(S["v1-everything"]!, harness, "PreToolUse")).toEqual({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: DENY_EVERYTHING },
      });
    });

    test("PreToolUse: deny with hint is reason, newline, hint (v1-deny)", async () => {
      expect(await answer(S["v1-deny"]!, harness, "PreToolUse")).toEqual({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: DENY_WITH_HINT },
      });
    });

    test("PreToolUse: allow is not encoded (v1-allow -> {})", async () => {
      expect(await answer(S["v1-allow"]!, harness, "PreToolUse")).toEqual({});
    });

    test("PreToolUse: continue is not encoded (v1-continue -> {})", async () => {
      expect(await answer(S["v1-continue"]!, harness, "PreToolUse")).toEqual({});
    });

    test("PreToolUse: context only is additionalContext (v1-clears)", async () => {
      expect(await answer(S["v1-clears"]!, harness, "PreToolUse")).toEqual({
        hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "V1-CLEARED" },
      });
    });

    test("PreToolUse: deny from a layer below wins over context from the layer above (v1-clears outermost, v1-deny inside)", async () => {
      expect(await answer(S.layered!, harness, "PreToolUse")).toEqual({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: DENY_WITH_HINT },
      });
    });

    test("PermissionRequest: deny wins over allow (v1-everything)", async () => {
      expect(await answer(S["v1-everything"]!, harness, "PermissionRequest")).toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: DENY_EVERYTHING } },
      });
    });

    test("PermissionRequest: deny with hint (v1-deny)", async () => {
      expect(await answer(S["v1-deny"]!, harness, "PermissionRequest")).toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: DENY_WITH_HINT } },
      });
    });

    test("PermissionRequest: allow is exactly the allow body with no extra keys (v1-allow)", async () => {
      expect(await answer(S["v1-allow"]!, harness, "PermissionRequest")).toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
      });
    });

    test("PermissionRequest: continue is not encoded (v1-continue -> {})", async () => {
      expect(await answer(S["v1-continue"]!, harness, "PermissionRequest")).toEqual({});
    });

    test("PermissionRequest: context is not encoded (v1-clears -> {})", async () => {
      expect(await answer(S["v1-clears"]!, harness, "PermissionRequest")).toEqual({});
    });

    for (const event of ["Stop", "SubagentStop"]) {
      test(`${event}: deny is not encoded (v1-deny -> {})`, async () => {
        expect(await answer(S["v1-deny"]!, harness, event)).toEqual({});
      });

      test(`${event}: continue is block with reason only (v1-everything)`, async () => {
        expect(await answer(S["v1-everything"]!, harness, event)).toEqual({ decision: "block", reason: CONTINUE_ONE });
      });

      test(`${event}: continue lists the missing items (v1-continue)`, async () => {
        expect(await answer(S["v1-continue"]!, harness, event)).toEqual({ decision: "block", reason: CONTINUE_MISSING });
      });

      test(`${event}: allow is not encoded (v1-allow -> {})`, async () => {
        expect(await answer(S["v1-allow"]!, harness, event)).toEqual({});
      });

      test(`${event}: context is not encoded (v1-clears -> {})`, async () => {
        expect(await answer(S["v1-clears"]!, harness, event)).toEqual({});
      });
    }

    test("SessionStart: context is additionalContext; deny, continue and allow are not encoded (v1-everything)", async () => {
      expect(await answer(S["v1-everything"]!, harness, "SessionStart")).toEqual({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "V1-CONTEXT" },
      });
    });

    test("SessionStart: deny is not encoded (v1-deny -> {})", async () => {
      expect(await answer(S["v1-deny"]!, harness, "SessionStart")).toEqual({});
    });

    test("SessionStart: continue is not encoded (v1-continue -> {})", async () => {
      expect(await answer(S["v1-continue"]!, harness, "SessionStart")).toEqual({});
    });

    test("SessionStart: allow is not encoded (v1-allow -> the built-in answer only)", async () => {
      expect(await answer(S["v1-allow"]!, harness, "SessionStart")).toEqual(await answer(S.baseline!, harness, "SessionStart"));
    });

    test("PostToolUse: follows the per-harness context rule (v1-everything)", async () => {
      expect(await answer(S["v1-everything"]!, harness, "PostToolUse")).toEqual(
        harness === "claude" ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "V1-CONTEXT" } } : {},
      );
    });

    test("UserPromptSubmit: follows the per-harness context rule (v1-everything)", async () => {
      const body = await answer(S["v1-everything"]!, harness, "UserPromptSubmit");
      expect(body).toEqual({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "V1-CONTEXT" } });
    });
  });
}

describe("e2e: contract v1 encoding, opencode", () => {
  test("tool.execute.before: deny is { deny: reason and hint } (v1-deny)", async () => {
    expect(await answer(S["v1-deny"]!, "opencode", "tool.execute.before")).toEqual({ deny: DENY_WITH_HINT });
  });

  test("tool.execute.before: deny wins over context, continue and allow (v1-everything)", async () => {
    expect(await answer(S["v1-everything"]!, "opencode", "tool.execute.before")).toEqual({ deny: DENY_EVERYTHING });
  });

  test("tool.execute.before: allow is not encoded (v1-allow -> {})", async () => {
    expect(await answer(S["v1-allow"]!, "opencode", "tool.execute.before")).toEqual({});
  });

  test("tool.execute.before: continue is not encoded (v1-continue -> {})", async () => {
    expect(await answer(S["v1-continue"]!, "opencode", "tool.execute.before")).toEqual({});
  });

  test("tool.execute.before: context is not encoded (v1-clears -> {})", async () => {
    expect(await answer(S["v1-clears"]!, "opencode", "tool.execute.before")).toEqual({});
  });

  test("permission.evaluate: deny is not encoded in v1 (v1-deny -> {})", async () => {
    expect(await answer(S["v1-deny"]!, "opencode", "permission.evaluate")).toEqual({});
  });

  test("permission.evaluate: every field is not encoded (v1-everything -> {})", async () => {
    expect(await answer(S["v1-everything"]!, "opencode", "permission.evaluate")).toEqual({});
  });

  test("permission.evaluate: allow is not encoded (v1-allow -> {})", async () => {
    expect(await answer(S["v1-allow"]!, "opencode", "permission.evaluate")).toEqual({});
  });

  test("permission.evaluate: continue is not encoded (v1-continue -> {})", async () => {
    expect(await answer(S["v1-continue"]!, "opencode", "permission.evaluate")).toEqual({});
  });

  test("session.experimental.idle: continue lists the missing items (v1-continue)", async () => {
    expect(await answer(S["v1-continue"]!, "opencode", "session.experimental.idle")).toEqual({ continue: CONTINUE_MISSING });
  });

  test("session.experimental.idle: continue is the reason only (v1-everything)", async () => {
    expect(await answer(S["v1-everything"]!, "opencode", "session.experimental.idle")).toEqual({ continue: CONTINUE_ONE });
  });

  test("session.experimental.idle: deny is not encoded (v1-deny -> {})", async () => {
    expect(await answer(S["v1-deny"]!, "opencode", "session.experimental.idle")).toEqual({});
  });

  test("session.experimental.idle: allow is not encoded (v1-allow -> {})", async () => {
    expect(await answer(S["v1-allow"]!, "opencode", "session.experimental.idle")).toEqual({});
  });

  test("session.experimental.idle: context is not encoded (v1-clears -> {})", async () => {
    expect(await answer(S["v1-clears"]!, "opencode", "session.experimental.idle")).toEqual({});
  });

  for (const event of ["session.execution.succeeded", "session.created", "tool.execute.after"]) {
    test(`${event}: every field is not encoded (v1-everything -> {})`, async () => {
      expect(await answer(S["v1-everything"]!, "opencode", event)).toEqual({});
    });
  }

  test("session.execution.succeeded: continue is not encoded (v1-continue -> {})", async () => {
    expect(await answer(S["v1-continue"]!, "opencode", "session.execution.succeeded")).toEqual({});
  });

  test("session.execution.succeeded: deny is not encoded (v1-deny -> {})", async () => {
    expect(await answer(S["v1-deny"]!, "opencode", "session.execution.succeeded")).toEqual({});
  });

  test("session.created: context is not encoded on opencode (v1-clears -> {})", async () => {
    expect(await answer(S["v1-clears"]!, "opencode", "session.created")).toEqual({});
  });
});
