import { describe, expect, test } from "bun:test";
import { fixture, hookServer, variant } from "./kit.ts";

const hook = hookServer();

describe("e2e: codex event semantics (shared server)", () => {
  test("PostModelRequest logs model, status, token counts, and has_error without leaking error text", async () => {
    const clean = variant(fixture("PostModelRequest"));
    await hook.post(clean);
    expect((await hook.logFor(clean.session_id)).entry).toMatchObject({ model: expect.any(String), status: "completed", has_error: false, total_tokens: expect.any(Number) });

    const failed = variant(fixture("PostModelRequest"), { status: "failed", error: "SECRET-ERROR-TEXT sk-abc" });
    expect((await hook.post(failed)).status).toBe(200);
    const { entry, text } = await hook.logFor(failed.session_id);
    expect(entry).toMatchObject({ status: "failed", has_error: true });
    expect(text).not.toContain("SECRET-ERROR-TEXT");
  });

  test("PreToolUse stays passive on spawn and Agent tool names and never logs briefs or commands", async () => {
    const spawnFixture = fixture("PreToolUse", "spawn");
    const spawnBody = variant(spawnFixture, { tool_input: { ...(spawnFixture.payload.tool_input as object), task_name: "SECRET-TASK", message: "SECRET-BRIEF find all endpoints" } });
    const spawnRes = await hook.post(spawnBody);
    expect(spawnRes.status).toBe(200);
    expect(await spawnRes.json()).toEqual({});
    const spawnLog = await hook.logFor(spawnBody.session_id);
    expect(spawnLog.entry).toMatchObject({ harness: "codex", tool_name: "collaborationspawn_agent", known: true });
    expect(spawnLog.text).not.toContain("SECRET");

    const bashFixture = fixture("PreToolUse", "bash");
    const agentRes = await hook.post(variant(bashFixture, { tool_name: "Agent", tool_input: { prompt: "find all endpoints", model: "opus" } }));
    expect(await agentRes.json()).toEqual({});

    const bashBody = variant(bashFixture, { tool_input: { command: "echo SECRET-COMMAND" } });
    await hook.post(bashBody);
    expect((await hook.logFor(bashBody.session_id)).text).not.toContain("SECRET-COMMAND");
  });

  test("SessionStart accepts null transcript_path and injects rules despite numeric transcript_path", async () => {
    const okBody = variant(fixture("SessionStart"), { transcript_path: null });
    expect((await hook.post(okBody)).status).toBe(200);
    expect((await hook.logFor(okBody.session_id)).entry).toMatchObject({ wrong_type: [], missing: [] });

    const badBody = variant(fixture("SessionStart"), { transcript_path: 5 });
    const json = (await (await hook.post(badBody)).json()) as { hookSpecificOutput?: { additionalContext?: string }; continue?: unknown; decision?: unknown };
    expect(json.hookSpecificOutput?.additionalContext).toStartWith("Delegation rules");
    expect(json.continue).toBeUndefined();
    expect(json.decision).toBeUndefined();
    expect((await hook.logFor(badBody.session_id)).entry.wrong_type).toEqual(["transcript_path: expected string"]);
  });
});
