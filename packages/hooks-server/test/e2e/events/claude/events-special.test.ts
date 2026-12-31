import { describe, expect, test } from "bun:test";
import { fixture, hookServer, variant } from "./kit.ts";

const hook = hookServer();

const ADVICE_NO_FORMAT = "Advisory: this Agent brief sets no return format or word limit, so ask for a short structured result.";
const ADVICE_MODEL = "Advisory: this Agent call sets a non-Haiku model, so confirm that the cost is intended.";

const agentCall = (input: Record<string, unknown>) => {
  const f = fixture("PreToolUse", "agent");
  return variant(f, { tool_input: { ...(f.payload.tool_input as object), ...input } });
};

describe("e2e: claude event semantics (shared server)", () => {
  test("PreToolUse advises only on Agent briefs missing return format or using a non-Haiku model", async () => {
    const noFormat = await (await hook.post(agentCall({ prompt: "Find all endpoints in the repo" }))).json();
    expect(noFormat).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: ADVICE_NO_FORMAT } });

    expect(await (await hook.post(agentCall({ prompt: "Find endpoints. Return a list under 100 words." }))).json()).toEqual({});

    const nonHaiku = (await (await hook.post(agentCall({ prompt: "Find endpoints. Return a list.", model: "opus" }))).json()) as { hookSpecificOutput: { additionalContext: string } };
    expect(nonHaiku.hookSpecificOutput.additionalContext).toBe(ADVICE_MODEL);

    expect(await (await hook.post(agentCall({ prompt: "Find endpoints. Return a list.", model: "haiku" }))).json()).toEqual({});
    expect(await (await hook.post(variant(fixture("PreToolUse", "bash")))).json()).toEqual({});

    const logged = agentCall({ prompt: "PRETOOL-SECRET-PROMPT find all endpoints", description: "PRETOOL-SECRET-DESC", subagent_type: "Explore", model: "sonnet" });
    await hook.post(logged);
    const { entry, text } = await hook.logFor(logged.session_id);
    expect(entry).toMatchObject({ tool_name: "Agent", subagent_type: "Explore", model: "sonnet", advised: true });
    expect(text).not.toContain("PRETOOL-SECRET");
  });

  test("SessionStart injects Delegation rules for every source and even when source is missing", async () => {
    for (const source of ["startup", "resume", "clear", "compact"]) {
      const json = (await (await hook.post(variant(fixture("SessionStart", "01-startup"), { source }))).json()) as { hookSpecificOutput: { additionalContext: string }; continue?: unknown; decision?: unknown };
      expect(json.hookSpecificOutput.additionalContext).toStartWith("Delegation rules");
      expect(json.continue).toBeUndefined();
      expect(json.decision).toBeUndefined();
    }
    const missingSource = variant(fixture("SessionStart", "01-startup"), { source: undefined });
    const res = await hook.post(missingSource);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { hookSpecificOutput: { hookEventName: string } }).hookSpecificOutput.hookEventName).toBe("SessionStart");
    const { entry } = await hook.logFor(missingSource.session_id);
    expect(entry).toMatchObject({ known: true, missing: ["source"], source: null });
  });

  test("SubagentStart injects Subagent rules for any agent type and even when agent_type is missing", async () => {
    const missing = variant(fixture("SubagentStart", "01-base"), { agent_id: "agent-xyz", agent_type: undefined });
    const res = await hook.post(missing);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { hookSpecificOutput: { hookEventName: string } }).hookSpecificOutput.hookEventName).toBe("SubagentStart");
    expect((await hook.logFor(missing.session_id)).entry).toMatchObject({ known: true, missing: ["agent_type"] });

    const gp = (await (await hook.post(variant(fixture("SubagentStart", "01-base"), { agent_id: "agent-gp", agent_type: "general-purpose" }))).json()) as Record<string, unknown>;
    expect((gp.hookSpecificOutput as { additionalContext: string }).additionalContext).toStartWith("Subagent rules");
    expect(gp.decision).toBeUndefined();
    expect(gp.continue).toBeUndefined();
    expect(gp.permissionDecision).toBeUndefined();
  });

  test("Stop, SubagentStop, UserPromptSubmit, and TeammateIdle log derived lengths and deprecated/optional fields", async () => {
    const stop = variant(fixture("Stop", "01-base"), { stop_hook_active: true, last_assistant_message: "STOP-SECRET-MESSAGE", prompt: "STOP-SECRET-PROMPT" });
    await hook.post(stop);
    const stopLog = await hook.logFor(stop.session_id);
    expect(stopLog.entry).toMatchObject({ stop_hook_active: true, permission_mode: "default", message_length: "STOP-SECRET-MESSAGE".length });
    expect(stopLog.text).not.toContain("STOP-SECRET");

    const subStop = variant(fixture("SubagentStop", "02-base"), {
      agent_id: "a2", agent_type: "general-purpose", permission_mode: "default",
      stop_hook_active: false, last_assistant_message: "SUBAGENT-FINAL-SECRET-SS7", prompt: "SUBAGENT-PROMPT-SECRET-SS7", effort: { level: "medium" },
    });
    await hook.post(subStop);
    const subLog = await hook.logFor(subStop.session_id);
    expect(subLog.entry).toMatchObject({ agent_type: "general-purpose", agent_id: "a2", stop_hook_active: false, permission_mode: "default", effort_level: "medium" });
    expect(subLog.text).not.toContain("SECRET-SS7");

    const prompt = "UPS-SECRET-PROMPT please refactor the parser";
    const ups = variant(fixture("UserPromptSubmit", "01"), { prompt, prompt_id: "prompt-002", permission_mode: "plan" });
    await hook.post(ups);
    const upsLog = await hook.logFor(ups.session_id);
    expect(upsLog.entry).toMatchObject({ prompt_length: prompt.length, permission_mode: "plan", prompt_id: "prompt-002" });
    expect(upsLog.text).not.toContain("UPS-SECRET-PROMPT");

    const idle = variant(fixture("TeammateIdle"), { team_name: undefined, last_message: "TEAMMATE-SECRET-MESSAGE" });
    expect(await (await hook.post(idle)).json()).toEqual({});
    const idleLog = await hook.logFor(idle.session_id);
    expect(idleLog.entry).toMatchObject({ known: true, missing: [], team_name: null });
    expect(idleLog.text).not.toContain("TEAMMATE-SECRET-MESSAGE");
  });

  test("PostToolUse, PostToolUseFailure, PostToolBatch, PreCompact, PostCompact, PostModelSwitch, and PreModelSwitch preserve unique metadata", async () => {
    const ptuMcp = variant(fixture("PostToolUse", "bash"), {
      tool_name: "mcp__gitlab__get_project", tool_input: { project_id: "group%2Fproject" },
      tool_response: { content: [] }, mcp_server: { name: "gitlab", source: "user" },
    });
    await hook.post(ptuMcp);
    const ptuLog = await hook.logFor(ptuMcp.session_id);
    expect(ptuLog.entry.mcp_server).toBe("gitlab");
    expect(ptuLog.text).not.toContain("group%2Fproject");

    const ptufBash = variant(fixture("PostToolUseFailure", "bash"), {
      tool_input: { command: "npm test SECRET-CMD-PTUF", description: "run tests" },
      error: "Exit code 1\nSECRET-ERROR-BODY-PTUF", is_interrupt: false, duration_ms: 4187,
    });
    await hook.post(ptufBash);
    const ptufLog = await hook.logFor(ptufBash.session_id);
    expect(ptufLog.entry).toMatchObject({ tool_name: "Bash", is_interrupt: false, duration_ms: 4187, error_exit_code: 1 });
    expect(ptufLog.text).not.toContain("SECRET-");

    const ptufMcp = variant(fixture("PostToolUseFailure", "mcp"), {
      tool_name: "mcp__files__read", tool_input: { path: "SECRET-PATH-PTUF" },
      error: "Tool returned an error", mcp_server: { name: "files", source: "user" },
    });
    await hook.post(ptufMcp);
    expect((await hook.logFor(ptufMcp.session_id)).entry).toMatchObject({ mcp_server_name: "files", mcp_server_source: "user", error_exit_code: null });

    const batch = variant(fixture("PostToolBatch"), {
      tool_calls: [
        { tool_name: "Read", tool_input: { file_path: "/a.ts" }, tool_use_id: "toolu_01", tool_response: "PRIVATE-FILE-CONTENT" },
        { tool_name: "Agent", tool_input: { prompt: "BRIEF-SECRET-TEXT", description: "Find", subagent_type: "Explore" }, tool_use_id: "toolu_02", tool_response: { status: "completed", content: [{ type: "text", text: "RESULT-SECRET-TEXT" }] } },
      ],
    });
    await hook.post(batch);
    const batchLog = await hook.logFor(batch.session_id);
    expect(batchLog.entry).toMatchObject({ tool_calls: 2, tool_names: "Read,Agent" });
    expect(batchLog.text).not.toContain("SECRET");
    expect(batchLog.text).not.toContain("PRIVATE-FILE-CONTENT");

    for (const [trigger, instructions] of [["manual", null], ["auto", null], ["manual", "focus on tests"]] as const) {
      expect(await (await hook.post(variant(fixture("PreCompact"), { trigger, custom_instructions: instructions }))).json()).toEqual({});
    }
    const postCompact = variant(fixture("PostCompact", "auto"), { compact_summary: "SUMMARY-SECRET-CONTENT" });
    await hook.post(postCompact);
    const pcLog = await hook.logFor(postCompact.session_id);
    expect(pcLog.entry.trigger).toBe("auto");
    expect(pcLog.entry.compact_summary).toBeUndefined();
    expect(pcLog.text).not.toContain("SUMMARY-SECRET-CONTENT");

    for (const source of ["command", "picker", "sdk", "auto", "resume"]) {
      expect(await (await hook.post(variant(fixture("PostModelSwitch"), { source }))).json()).toEqual({});
    }
    const preSwitch = variant(fixture("PreModelSwitch"), {
      from_model: "claude-sonnet-5", to_model: "claude-opus-5", requested_model: "opus",
      source: "command", context_tokens: 182340, prompt_cache_warm: true, cache_ttl: "5m",
      estimated_cache_write_usd: 1.1396, pricing: "catalog", prompt: "PMS-SECRET-PROMPT",
    });
    await hook.post(preSwitch);
    const pmsLog = await hook.logFor(preSwitch.session_id);
    expect(pmsLog.entry).toMatchObject({ source: "command", from_model: "claude-sonnet-5", to_model: "claude-opus-5", requested_model: "opus", prompt_cache_warm: true, pricing: "catalog" });
    expect(pmsLog.text).not.toContain("PMS-SECRET-PROMPT");
  });

  test("event-specific metadata stays accurate for PermissionDenied, PermissionRequest, MessageDisplay, Setup, StopFailure, TaskCompleted, TaskCreated, UserPromptExpansion, WorktreeCreate, ConfigChange, CwdChanged, DirectoryAdded, Elicitation, ElicitationResult, FileChanged, InstructionsLoaded, and Notification", async () => {
    const cases: readonly [Record<string, unknown>, Record<string, unknown>, readonly string[]][] = [
      [variant(fixture("ConfigChange", "local"), { source: "user_settings", message: "CONFIG-SECRET-TEXT" }), { source: "user_settings" }, ["CONFIG-SECRET-TEXT"]],
      [variant(fixture("CwdChanged"), { old_cwd: "/home/dev/SECRET-DIR-NAME", prompt: "SECRET-PROMPT-TEXT" }), { event: "CwdChanged", missing: [] }, ["SECRET-DIR-NAME", "SECRET-PROMPT-TEXT"]],
      [variant(fixture("DirectoryAdded"), { source: "slash_command", directory: "/home/user/DIR-SECRET-PATH", prompt: "DIRADD-SECRET-PROMPT" }), { source: "slash_command" }, ["DIR-SECRET-PATH", "DIRADD-SECRET-PROMPT"]],
      [variant(fixture("Elicitation", "01"), { mcp_server_name: "my-mcp-server", message: "ELICIT-SECRET-TEXT", mode: "url" }), { mcp_server_name: "my-mcp-server", mode: "url" }, ["ELICIT-SECRET-TEXT"]],
      [variant(fixture("ElicitationResult", "01"), { mcp_server_name: "github", action: "decline", mode: "form", elicitation_id: "elic-2", content: { token: "ER-SECRET-CONTENT" } }), { mcp_server_name: "github", action: "decline", mode: "form", elicitation_id: "elic-2" }, ["ER-SECRET-CONTENT"]],
      [variant(fixture("FileChanged"), { file_path: "/work/proj/.env", event: "add", tool_response: "SECRET-FILE-BODY-TEXT" }), { change: "add" }, ["SECRET-FILE-BODY-TEXT", "/work/proj/.env"]],
      [variant(fixture("InstructionsLoaded", "01"), { file_path: "/p/CLAUDE.md", load_reason: "nested_traversal", trigger_file_path: "/p/INSTRUCTIONS-SECRET-PATH.ts", message: "INSTR-SECRET-TEXT" }), { load_reason: "nested_traversal", memory_type: "Project" }, ["INSTR-SECRET-TEXT", "INSTRUCTIONS-SECRET-PATH"]],
      [variant(fixture("MessageDisplay"), { turn_id: "turn-7", message_id: "msg-42", index: 3, final: true, delta: "MD-LOG-SECRET" }), { index: 3, final: true, message_id: "msg-42", turn_id: "turn-7" }, ["MD-LOG-SECRET"]],
      [variant(fixture("Notification"), { message: "NOTIF-SECRET-MESSAGE", notification_type: "agent_completed" }), { notification_type: "agent_completed" }, ["NOTIF-SECRET-MESSAGE"]],
      [variant(fixture("PermissionDenied"), { tool_input: { command: "rm -rf SECRET-ZZ9" }, reason: "[Irreversible Local Destruction]" }), { tool_name: "Bash", reason: "[Irreversible Local Destruction]", permission_mode: "auto" }, ["SECRET-ZZ9"]],
      [variant(fixture("PermissionRequest", "bash"), { tool_name: "Agent", tool_input: { prompt: "PERM-SECRET-PROMPT" }, message: "PERM-SECRET-MESSAGE" }), { tool_name: "Agent", permission_mode: "default" }, ["PERM-SECRET"]],
      [variant(fixture("Setup", "02-maintenance"), { prompt: "SETUP-SECRET-PROMPT" }), { trigger: "maintenance" }, ["SETUP-SECRET-PROMPT"]],
      [variant(fixture("StopFailure", "03-server-error"), { error: "server_error", error_details: "SF-SECRET-DETAILS", last_assistant_message: "SF-SECRET-MESSAGE" }), { error: "server_error" }, ["SF-SECRET"]],
      [variant(fixture("TaskCompleted"), { task_description: "TASK-SECRET-DESCRIPTION", teammate_name: "implementer", agent_id: "agent-tc-2" }), { teammate_name: "implementer", agent_id: "agent-tc-2" }, ["TASK-SECRET-DESCRIPTION"]],
      [variant(fixture("TaskCreated"), { task_id: "task-001", task_subject: "TASK-SECRET-SUBJECT", task_description: "TASK-SECRET-DESCRIPTION", teammate_name: "reviewer-1", team_name: "core", agent_id: "agent-42" }), { task_id: "task-001", teammate_name: "reviewer-1", agent_id: "agent-42" }, ["TASK-SECRET"]],
      [variant(fixture("UserPromptExpansion", "projectsettings"), { command_name: "greet" }), { expansion_type: "slash_command", command_name: "greet", command_source: "projectSettings" }, []],
      [variant(fixture("WorktreeCreate"), { name: "calm-pine-b7c1", prompt: "WORKTREE-SECRET-PROMPT" }), { name: "calm-pine-b7c1" }, ["WORKTREE-SECRET-PROMPT"]],
    ];
    for (const [body, expected, forbidden] of cases) {
      const res = await hook.post(body);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
      const { entry, text } = await hook.logFor(String(body.session_id));
      expect(entry).toMatchObject({ known: true, missing: [], ...expected });
      for (const secret of forbidden) expect(text).not.toContain(secret);
    }
  });
});
