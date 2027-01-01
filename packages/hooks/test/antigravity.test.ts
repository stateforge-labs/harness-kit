import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adapters,
  AntigravityHook,
  antigravityHooksConfigPaths,
  antigravityOutputSchemas,
  AntigravityTool,
  defaultPipeline,
  encodeAntigravityOutput,
  handle,
  Harness,
  Kind,
  mergeAntigravityHooksFile,
  Pipeline,
  type NeutralKind,
  PostInvocationOutputSchema,
  PostToolUseOutputSchema,
  PreInvocationOutputSchema,
  PreToolUseOutputSchema,
  renderCurlShim,
  SessionStartOutputSchema,
  StopOutputSchema,
  type AntigravityNamedHookSpec,
} from "../src/index.ts";
import { failClosedAnswer } from "../clients/bin/answer.ts";
import { fallbackAnswer, payloadIdentity } from "../clients/shim/fallback.ts";

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "harness-hooks-antigravity-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const basePayload = (hookEventName: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  conversationId: "conv-123",
  workspacePaths: ["/repo"],
  transcriptPath: "/home/u/.gemini/antigravity-cli/brain/conv-123/.system_generated/logs/transcript.jsonl",
  artifactDirectoryPath: "/home/u/.gemini/antigravity-cli/brain/conv-123",
  modelName: "gemini-4-neon-high",
  lastUserInput: "hello",
  hookEventName,
  cwd: "/repo",
  ...extra,
});

describe("antigravity hook adapter", () => {
  const adapter = adapters.get(Harness.Antigravity)!;

  test("is registered in adapters map", () => {
    expect(adapter).toBeDefined();
    expect(adapter.id).toBe(Harness.Antigravity);
  });

  test("decodes all 6 camelCase events cleanly with neutral kinds", () => {
    const cases: Array<[string, Record<string, unknown>, NeutralKind]> = [
      [AntigravityHook.SessionStart, {}, Kind.SessionStart],
      [AntigravityHook.PreToolUse, { stepIdx: 1, toolCall: { id: "t1", name: "run_command", args: { CommandLine: "ls" } } }, Kind.PreTool],
      [AntigravityHook.PostToolUse, { stepIdx: 1, toolCall: { id: "t1", name: "run_command", args: { CommandLine: "ls" } }, result: "", error: "exit 1" }, Kind.PostTool],
      [AntigravityHook.PreInvocation, { invocationNum: 0, initialNumSteps: 2 }, Kind.PromptSubmit],
      [AntigravityHook.PostInvocation, { invocationNum: 0, initialNumSteps: 4 }, Kind.Other],
      [AntigravityHook.Stop, { executionNum: 1, terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false }, Kind.Stop],
    ];
    for (const [name, extra, expectedKind] of cases) {
      const decoded = adapter.decode(basePayload(name, extra));
      expect(decoded.known).toBe(true);
      expect(decoded.missing).toEqual([]);
      expect(decoded.wrong_type).toEqual([]);
      expect(decoded.event?.kind).toBe(expectedKind);
      expect(decoded.event?.session).toBe("conv-123");
      expect(decoded.event?.native).toBe(name);
    }
  });

  test("extracts tool ref from camelCase toolCall and sets common fields", () => {
    const raw = basePayload(AntigravityHook.PreToolUse, {
      rootConversationId: "conv-root",
      stepIdx: 3,
      toolCall: { id: "toolu_42", name: AntigravityTool.CallMcpTool, args: { ServerName: "sf", ToolName: "ping", Arguments: { ok: true } } },
    });
    const decoded = adapter.decode(raw);
    expect(decoded.missing).toEqual([]);
    expect(decoded.wrong_type).toEqual([]);
    expect(decoded.event?.tool).toEqual({
      name: AntigravityTool.CallMcpTool,
      callId: "toolu_42",
      input: { ServerName: "sf", ToolName: "ping", Arguments: { ok: true } },
      server: null,
    });
    expect(adapter.common(raw)).toEqual({
      event: "PreToolUse",
      session_id: "conv-123",
      agent_id: undefined,
      agent_type: undefined,
      tool_name: AntigravityTool.CallMcpTool,
    });
  });

  test("PostToolUse validates result when present without copying tool output into metadata", () => {
    const payload = basePayload(AntigravityHook.PostToolUse, {
      stepIdx: 4,
      toolCall: { id: "t1", name: "read_file", args: { Path: "/repo/text" } },
      result: "private file contents",
    });
    expect(adapter.decode(payload).meta).toEqual({ model: "gemini-4-neon-high" });
    expect(adapter.decode({ ...payload, result: 5 }).wrong_type).toEqual(["result: expected string"]);
  });

  test("encodes strict camelCase protojson outputs for every event", () => {
    const deny = encodeAntigravityOutput({ deny: { reason: "blocked", hint: "use safe cmd" } }, AntigravityHook.PreToolUse);
    expect(deny).toEqual({ decision: "deny", reason: "blocked\nuse safe cmd" });
    expect(PreToolUseOutputSchema.safeParse(deny).success).toBe(true);

    const ask = encodeAntigravityOutput({ ask: { reason: "confirm" } }, AntigravityHook.PreToolUse);
    expect(ask).toEqual({ decision: "ask", reason: "confirm" });
    expect(PreToolUseOutputSchema.safeParse(ask).success).toBe(true);

    const allow = encodeAntigravityOutput({ allow: true }, AntigravityHook.PreToolUse);
    expect(allow).toEqual({});
    expect(PreToolUseOutputSchema.safeParse(allow).success).toBe(true);

    const session = encodeAntigravityOutput({ context: "workspace active" }, AntigravityHook.SessionStart);
    expect(session).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "workspace active" } }] });
    expect(SessionStartOutputSchema.safeParse(session).success).toBe(true);

    const preInvDeny = encodeAntigravityOutput({ deny: { reason: "no" }, context: "ctx" }, AntigravityHook.PreInvocation);
    expect(preInvDeny).toEqual({
      injectSteps: [{ errorMessage: { userMessage: "no" } }, { systemMessage: { systemMessage: "ctx" } }],
      terminationBehavior: "terminate",
    });
    expect(PreInvocationOutputSchema.safeParse(preInvDeny).success).toBe(true);

    const postInvCont = encodeAntigravityOutput({ continue: { reason: "keep going", missing: ["tests"] } }, AntigravityHook.PostInvocation);
    expect(postInvCont).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: "keep going\n- tests" } }],
      terminationBehavior: "force_continue",
    });
    expect(PostInvocationOutputSchema.safeParse(postInvCont).success).toBe(true);

    const stopCont = encodeAntigravityOutput({ continue: { reason: "tests still running" } }, AntigravityHook.Stop);
    expect(stopCont).toEqual({ decision: "continue", reason: "tests still running" });
    expect(StopOutputSchema.safeParse(stopCont).success).toBe(true);

    expect(encodeAntigravityOutput({ context: "ignored" }, AntigravityHook.PostToolUse)).toEqual({});
    expect(encodeAntigravityOutput({ deny: { reason: "never" } }, AntigravityHook.Stop)).toEqual({});
  });

  test("strict protojson schemas accept documented fields and reject unknown keys", () => {
    for (const decision of ["auto_approve", "deny_unless_prior_grant"]) expect(PreToolUseOutputSchema.safeParse({ decision }).success).toBe(true);
    expect(PreToolUseOutputSchema.safeParse({ decision: "force_ask", reason: "check", permissionOverrides: ["command(ls)"], overwrite: { CommandLine: "ls -la" } }).success).toBe(true);
    expect(PreToolUseOutputSchema.safeParse({ decision: "allow", unknownKey: true }).success).toBe(false);
    expect(PostToolUseOutputSchema.safeParse({ overwriteResult: "[redacted]" }).success).toBe(true);
    expect(PostToolUseOutputSchema.safeParse({ overwriteResult: "", extra: 1 }).success).toBe(false);
    expect(PreInvocationOutputSchema.safeParse({ additionalContext: "bad" }).success).toBe(false);
    expect(PostInvocationOutputSchema.safeParse({ terminationBehavior: "force_continue", extra: "bad" }).success).toBe(false);
    expect(StopOutputSchema.safeParse({ decision: "continue", extra: "bad" }).success).toBe(false);
    expect(Object.keys(antigravityOutputSchemas).sort()).toEqual(Object.values(AntigravityHook).sort());
  });

  test("handle() fail-open vs strict deny semantics", async () => {
    const preTool = basePayload(AntigravityHook.PreToolUse, {
      stepIdx: 1,
      toolCall: { id: "t1", name: "run_command", args: { CommandLine: "rm -rf /" } },
    });
    const broken = new Pipeline().use(() => {
      throw new Error("boom");
    });
    const open = await handle(adapter, preTool, broken);
    expect(open.body).toEqual({});

    const closed = await handle(adapter, preTool, broken, { strict: { deny: { reason: "hook unavailable" } } });
    expect(closed.body).toEqual({ decision: "deny", reason: "hook unavailable" });
    expect(PreToolUseOutputSchema.safeParse(closed.body).success).toBe(true);

    const started = await handle(adapter, basePayload(AntigravityHook.SessionStart), defaultPipeline());
    expect(SessionStartOutputSchema.safeParse(started.body).success).toBe(true);
    expect(started.body).toHaveProperty("injectSteps");
  });

  test("fallbackAnswer, failClosedAnswer, payloadIdentity, and curl shim use camelCase protojson", () => {
    const body = JSON.stringify(basePayload(AntigravityHook.PreToolUse, { stepIdx: 1, toolCall: { id: "t1", name: "run_command", args: {} } }));
    expect(payloadIdentity(body)).toEqual({ session: "conv-123", event: "PreToolUse" });
    expect(JSON.parse(fallbackAnswer(Harness.Antigravity, body, { failClosed: false, denyReason: "down" }))).toEqual({});
    expect(JSON.parse(fallbackAnswer(Harness.Antigravity, body, { failClosed: true, denyReason: "down" }))).toEqual({ decision: "deny", reason: "down" });
    expect(JSON.parse(failClosedAnswer(Harness.Antigravity, body, "down"))).toEqual({ decision: "deny", reason: "down" });
    expect(JSON.parse(failClosedAnswer(Harness.Antigravity, JSON.stringify(basePayload(AntigravityHook.Stop)), "down"))).toEqual({});

    const script = renderCurlShim({ harness: Harness.Antigravity, failClosed: true, denyReason: "offline" });
    expect(script).toContain('{"decision":"deny","reason":"offline"}');
    expect(script).not.toContain("hookSpecificOutput");
  });
});

describe("mergeAntigravityHooksFile", () => {
  const spec: AntigravityNamedHookSpec = {
    PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "./guard.sh", timeout: 10 }] }],
  };

  test("computes global and workspace hooks.json paths", () => {
    expect(antigravityHooksConfigPaths("/home/u", "/repo")).toEqual({
      global: "/home/u/.gemini/config/hooks.json",
      workspace: "/repo/.agents/hooks.json",
    });
  });

  test("creates, merges idempotently, preserves unrelated hooks, and refuses conflicting edits", () => {
    const dir = makeTempDir();
    const file = join(dir, ".agents", "hooks.json");
    expect(mergeAntigravityHooksFile(file, "sf-guard", spec)).toBe("wrote");
    expect(mergeAntigravityHooksFile(file, "sf-guard", spec)).toBe("unchanged");
    expect(mergeAntigravityHooksFile(file, "sf-guard", { enabled: false })).toBe("differs");

    const other: AntigravityNamedHookSpec = { Stop: [{ command: "./stop.sh" }] };
    expect(mergeAntigravityHooksFile(file, "other", other)).toBe("wrote");
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["other", "sf-guard"]);
  });

  test("refuses symlinks including dangling symlinks", () => {
    const dir = makeTempDir();
    const real = join(dir, "real.json");
    writeFileSync(real, "{}\n");
    const link = join(dir, "hooks.json");
    symlinkSync(real, link);
    expect(mergeAntigravityHooksFile(link, "sf-guard", spec)).toBe("differs");
    expect(readFileSync(real, "utf8")).toBe("{}\n");

    const dangling = join(dir, "dangling.json");
    symlinkSync(join(dir, "missing.json"), dangling);
    expect(mergeAntigravityHooksFile(dangling, "sf-guard", spec)).toBe("differs");
  });

  test("refuses corrupt JSON and non-object JSON", () => {
    const dir = makeTempDir();
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{nope");
    expect(mergeAntigravityHooksFile(bad, "sf-guard", spec)).toBe("differs");

    const arr = join(dir, "arr.json");
    writeFileSync(arr, "[]\n");
    expect(mergeAntigravityHooksFile(arr, "sf-guard", spec)).toBe("differs");
  });
});
