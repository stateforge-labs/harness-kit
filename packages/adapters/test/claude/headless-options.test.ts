import { describe, expect, test } from "bun:test";
import { ClaudePolicy, ClaudeSubtype, ClaudeTaskStatus, ClaudeTrigger, ClaudeType } from "../../src/claude/constants.ts";
import { ClaudeAttachmentKind, ClaudeCompactTrigger, ClaudeRecordKind, ClaudeSystemSubtype, ClaudeTaskState } from "../../src/claude/enums.ts";
import { CLAUDE_POLICY_RETRIEVED_AT, claudePolicyNotice } from "../../src/claude/policy-notice.ts";
import { secret } from "../../src/core/secret.ts";
import { routedRig, SENTINEL } from "../runtime/support.ts";

describe("claude enums, maxTurns, and policy notice", () => {
  test("enums cover every captured constant and reject unknown values", () => {
    expect([...ClaudeRecordKind.options].sort()).toEqual(Object.values(ClaudeType).sort());
    for (const subtype of Object.values(ClaudeSubtype)) expect(ClaudeSystemSubtype.safeParse(subtype).success).toBe(true);
    expect(ClaudeCompactTrigger.safeParse(ClaudeTrigger.Manual).success).toBe(true);
    expect(ClaudeCompactTrigger.safeParse(ClaudeTrigger.Auto).success).toBe(true);
    for (const status of Object.values(ClaudeTaskStatus)) expect(ClaudeTaskState.safeParse(status).success).toBe(true);
    expect(ClaudeTaskState.safeParse("exploded").success).toBe(false);
    expect(ClaudeAttachmentKind.safeParse("hologram").success).toBe(false);
  });

  test("maxTurns adds --max-turns and maps error_max_turns vs other errors", async () => {
    const apiKey = { mode: "api-key", key: secret(SENTINEL) } as never;
    const req = { instructions: "x", input: "y" };
    const row = '{"type":"result","subtype":"error_max_turns","is_error":true,"stop_reason":"tool_use","num_turns":2,"permission_denials":[]}';
    const withFlag = routedRig({ stdout: "" }).runtime.headless("claude", { credential: apiKey } as never).plan({ ...req, maxTurns: 1 });
    const args = withFlag.ok && withFlag.value.engine === "cli" ? withFlag.value.args : [];
    expect(args[args.indexOf("--max-turns") + 1]).toBe("1");
    const withoutFlag = routedRig({ stdout: "" }).runtime.headless("claude", { credential: apiKey } as never).plan(req);
    expect(withoutFlag.ok && withoutFlag.value.engine === "cli" && withoutFlag.value.args).not.toContain("--max-turns");
    const maxed = await routedRig({ stdout: row, code: 1 }).runtime.headless("claude", { credential: apiKey } as never).run({ ...req, maxTurns: 1 });
    expect(!maxed.ok && maxed.failure).toMatchObject({ kind: "max-turns", turns: 2 });
    const other = await routedRig({ stdout: row.replace("error_max_turns", "error_during_execution"), code: 1 }).runtime.headless("claude", { credential: apiKey } as never).run({ ...req, maxTurns: 1 });
    expect(!other.ok && other.failure).toMatchObject({ kind: "exit", code: 1 });
  });

  test("claudePolicyNotice covers modes, sources, date, and required quote phrases", () => {
    expect(claudePolicyNotice("api-key")).toBeNull();
    expect(claudePolicyNotice("cloud")).toBeNull();
    expect(claudePolicyNotice("bogus")).toBeNull();
    for (const mode of ["login-store", "token"]) expect(claudePolicyNotice(mode)).toMatchObject({ harness: "claude", mode, retrievedAt: CLAUDE_POLICY_RETRIEVED_AT });
    for (const quote of ClaudePolicy.Quotes) {
      expect(quote.text.length).toBeGreaterThan(0);
      expect(quote.source.startsWith("https://code.claude.com/")).toBe(true);
    }
    expect(CLAUDE_POLICY_RETRIEVED_AT).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const texts = ClaudePolicy.Quotes.map((q) => q.text);
    expect(texts.length).toBeGreaterThanOrEqual(5);
    expect(texts.some((t) => t.startsWith("This does not restrict how customers provision"))).toBe(true);
    expect(texts.some((t) => t.startsWith("Nor does it prevent an end user from signing in to the unmodified Claude Code binary"))).toBe(true);
    expect(texts.join("\n")).toContain("third party developers");
    expect(texts.join("\n")).toContain("Anthropic reserves the right");
  });
});
