import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type RunningServer } from "./harness.ts";
import { fixture, variant } from "./kit.ts";
import { answerOf, asUser, FakePolicyService, policyDoc, policyEnv, SHA_A } from "./policy-kit.ts";

const dir = mkdtempSync(join(tmpdir(), "policy-pretool-"));
const decisionsFile = join(dir, "decisions.jsonl");
const service = new FakePolicyService();
let main: RunningServer;

const agentCall = (uid: string, input: Record<string, unknown>, claims: Record<string, string> = {}) => {
  const f = fixture("claude", "PreToolUse", "agent");
  return variant(f, { ...asUser(uid, claims), tool_input: { ...(f.payload.tool_input as object), ...input } });
};
const bashCall = (uid: string, command: string, claims: Record<string, string> = {}) =>
  variant(fixture("claude", "PreToolUse", "bash"), { ...asUser(uid, claims), tool_input: { command, description: "PRETOOL-TEST" } });
const toolCall = (uid: string, tool: string, claims: Record<string, string>) =>
  variant(fixture("claude", "PreToolUse", "bash"), { ...asUser(uid, claims), tool_name: tool, tool_input: { description: "PRETOOL-TEST" } });
const decisionFor = (promptSha256: string): Record<string, unknown> | undefined =>
  existsSync(decisionsFile)
    ? readFileSync(decisionsFile, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((d) => d.promptSha256 === promptSha256)
    : undefined;

beforeAll(async () => {
  await service.start();
  for (const uid of ["uid-agent", "uid-lead", "uid-bash", "uid-crm", "uid-nodomain", "uid-allowed"]) service.documents.set(uid, policyDoc());
  service.documents.set(
    "uid-badre",
    policyDoc({
      child_agents: [
        { id: "broken", launcher: "(", message: "BROKEN-RULE" },
        { id: "claude-account", launcher: "^claude\\b", account: "--account work", message: "Launch Claude only with the work account." },
      ],
    }),
  );
  service.documents.set(
    "uid-badforbid",
    policyDoc({
      child_agents: [{ id: "broken-forbid", launcher: "^claude\\b", forbid: "(", message: "BROKEN-FORBID" }],
    }),
  );
  main =await startServer(policyEnv(service, { TEST_POLICY_DECISIONS: decisionsFile }));
});

afterAll(async () => {
  await main?.stop();
  service.stop();
  rmSync(dir, { recursive: true, force: true });
});

const denied = (json: Record<string, any>) => json.hookSpecificOutput?.permissionDecision;

describe("e2e: policy on Agent calls", () => {
  test("opus for a reader (models haiku) is denied, with a Fix hint that names the allowed model", async () => {
    const json = await answerOf(main.base, "claude", agentCall("uid-agent", { subagent_type: "reader", model: "opus", prompt: "Find the endpoints." }));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe("model opus is not allowed for role reader\nFix: set model to one of: haiku");
  });

  test("an effort outside the role's list is denied, with a Fix hint that names the allowed efforts", async () => {
    const json = await answerOf(main.base, "claude", agentCall("uid-agent", { subagent_type: "reader", model: "haiku", effort: "max", prompt: "Find the endpoints." }));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe("effort max is not allowed for role reader\nFix: set effort to one of: low, medium");
  });

  test("a brief over the role's max_brief_chars is denied, with a Fix hint that names the limit", async () => {
    const json = await answerOf(main.base, "claude", agentCall("uid-agent", { subagent_type: "reader", model: "haiku", effort: "low", prompt: "x".repeat(2001) }));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe(
      "the brief is 2001 characters, over the 2000 allowed for role reader\nFix: shorten the brief to at most 2000 characters",
    );
  });

  test("a role with efforts that is spawned without an effort is not denied for it, and a non-string effort is", async () => {
    const absent = await answerOf(main.base, "claude", agentCall("uid-agent", { subagent_type: "reader", model: "haiku", effort: undefined, prompt: "Find it." }));
    expect(absent).toEqual({});
    const odd = await answerOf(main.base, "claude", agentCall("uid-agent", { subagent_type: "reader", model: "haiku", effort: 5, prompt: "Find it." }));
    expect(odd.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(odd.hookSpecificOutput.permissionDecisionReason).toBe("effort must be a string for role reader\nFix: set effort to one of: low, medium");
  });

  test("a non-string prompt is denied for a role with max_brief_chars, with a Fix hint to set a string", async () => {
    const json = await answerOf(main.base, "claude", agentCall("uid-agent", { subagent_type: "reader", model: "haiku", effort: "low", prompt: 42 }));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe("prompt must be a string for role reader\nFix: set prompt to a string");
  });

  test("the Task tool name is checked with the same rules as Agent", async () => {
    const task = { ...agentCall("uid-agent", { subagent_type: "reader", model: "opus", effort: "low", prompt: "Find it." }), tool_name: "Task" };
    const json = await answerOf(main.base, "claude", task);
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe("model opus is not allowed for role reader\nFix: set model to one of: haiku");
  });

  test("a model must match the role's entry as a whole token: not-haiku is denied, claude-haiku-5-5 is allowed", async () => {
    const wrong = await answerOf(main.base, "claude", agentCall("uid-agent", { subagent_type: "reader", model: "not-haiku", effort: "low", prompt: "Find it." }));
    expect(denied(wrong)).toBe("deny");
    expect(wrong.hookSpecificOutput.permissionDecisionReason).toBe("model not-haiku is not allowed for role reader\nFix: set model to one of: haiku");
    expect(await answerOf(main.base, "claude", agentCall("uid-agent", { subagent_type: "reader", model: "claude-haiku-5-5", effort: "low", prompt: "Find it." }))).toEqual({});
  });

  test("a role with models that is spawned without a model is denied, with a Fix hint that names the allowed models", async () => {
    const json = await answerOf(main.base, "claude", agentCall("uid-agent", { subagent_type: "reader", model: undefined, effort: "low", prompt: "Find it." }));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe("no model is set for role reader\nFix: set model to one of: haiku");
  });

  test("a role that needs the owner's approval gets permissionDecision ask", async () => {
    const json = await answerOf(main.base, "claude", agentCall("uid-agent", { subagent_type: "architect", model: "opus", prompt: "Design the cache." }));
    expect(denied(json)).toBe("ask");
    expect(json.hookSpecificOutput.permissionDecisionReason).toContain("Fix: ask the owner to approve the architect agent");
  });

  test("a spawner whose role restricts subagent_types may spawn only those types", async () => {
    const other = await answerOf(main.base, "claude", agentCall("uid-lead", { subagent_type: "architect", model: "opus", prompt: "Design." }, { role: "lead" }));
    expect(denied(other)).toBe("deny");
    expect(other.hookSpecificOutput.permissionDecisionReason).toBe("agent type architect is not allowed for role lead\nFix: set subagent_type to one of: reader");
    const allowed = await answerOf(main.base, "claude", agentCall("uid-lead", { subagent_type: "reader", model: "haiku", effort: "low", prompt: "Find it." }, { role: "lead" }));
    expect(allowed).toEqual({});
  });

  test("an allowed Agent call gets {} and its decision is recorded with the brief's hash and never its text", async () => {
    const prompt = "PRETOOL-ALLOWED-BRIEF Find the endpoints. Return a list under 100 words.";
    const json = await answerOf(main.base, "claude", agentCall("uid-allowed", { subagent_type: "reader", model: "haiku", effort: "low", prompt }));
    expect(json).toEqual({});
    const promptSha256 = createHash("sha256").update(prompt).digest("hex");
    expect(decisionFor(promptSha256)).toEqual({
      kind: "allow",
      ruleId: null,
      policySha256: SHA_A,
      role: "reader",
      requestedModel: "haiku",
      effort: "low",
      promptChars: prompt.length,
      promptSha256,
    });
    expect(readFileSync(decisionsFile, "utf8")).not.toContain("PRETOOL-ALLOWED-BRIEF");
  });
});

describe("e2e: policy on Bash calls", () => {
  test("a Claude launch without the account is denied with the rule's message and a Fix hint", async () => {
    const json = await answerOf(main.base, "claude", bashCall("uid-bash", "claude -p hello"));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe("Launch Claude only with the work account.\nFix: run the command with an account that matches --account work");
  });

  test("a Claude launch with the account passes, and a forbidden flag is denied", async () => {
    expect(await answerOf(main.base, "claude", bashCall("uid-bash", "claude --account work -p hello"))).toEqual({});
    const forbidden = await answerOf(main.base, "claude", bashCall("uid-bash", "claude --account work --dangerously-skip-permissions -p hello"));
    expect(denied(forbidden)).toBe("deny");
    expect(forbidden.hookSpecificOutput.permissionDecisionReason).toContain("Fix: remove the part of the command that matches --dangerously-skip-permissions");
  });

  test("a command longer than the scan cap is denied by the forbid rule, even when the account is present", async () => {
    const json = await answerOf(main.base, "claude", bashCall("uid-bash", `claude --account work -p ${"x".repeat(65536)}`));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe("Launch Claude only with the work account.\nFix: remove the part of the command that matches --dangerously-skip-permissions");
  });

  test("a rule whose pattern does not compile is skipped, and the next rule still applies", async () => {
    const json = await answerOf(main.base, "claude", bashCall("uid-badre", "claude -p hello"));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toStartWith("Launch Claude only with the work account.");
    expect(JSON.stringify(json)).not.toContain("BROKEN-RULE");
    expect(await answerOf(main.base, "claude", bashCall("uid-badre", "ls -la"))).toEqual({});
  });

  test("a command longer than the scan cap is denied by a forbid rule even when the launcher is not in its head", async () => {
    const json = await answerOf(main.base, "claude", bashCall("uid-bash", `ls ${"x".repeat(65536)}`));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe("Launch Claude only with the work account.\nFix: remove the part of the command that matches --dangerously-skip-permissions");
  });

  test("a rule with a forbid pattern that does not compile fails closed when its launcher applies, with a Fix hint to ask an admin", async () => {
    const json = await answerOf(main.base, "claude", bashCall("uid-badforbid", "claude -p hello"));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe("BROKEN-FORBID\nFix: the rule is invalid; ask an admin to correct it");
    expect(await answerOf(main.base, "claude", bashCall("uid-badforbid", "ls -la"))).toEqual({});
  });
});

describe("e2e: policy on MCP tool calls", () => {
  test("a tool of another domain is denied, with a Fix hint that names its route", async () => {
    const json = await answerOf(main.base, "claude", toolCall("uid-crm", "mcp__billing__invoice_create", { domain: "crm" }));
    expect(denied(json)).toBe("deny");
    expect(json.hookSpecificOutput.permissionDecisionReason).toBe(
      "mcp__billing__invoice_create belongs to the billing domain, not to the crm domain\nFix: use the billing route /billing through an agent of that domain",
    );
  });

  test("a tool of the caller's own domain passes, and so does a tool that no domain manages", async () => {
    expect(await answerOf(main.base, "claude", toolCall("uid-crm", "mcp__crm__lead_get", { domain: "crm" }))).toEqual({});
    expect(await answerOf(main.base, "claude", toolCall("uid-crm", "mcp__other__ping", { domain: "crm" }))).toEqual({});
  });

  test("a caller without a domain claim is not checked against domains", async () => {
    expect(await answerOf(main.base, "claude", toolCall("uid-nodomain", "mcp__billing__invoice_create", {}))).toEqual({});
  });
});
