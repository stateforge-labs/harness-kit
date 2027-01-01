import { expect, test } from "bun:test";
import { CLAUDE_COMMANDS } from "../src/claude/commands.ts";
import { CODEX_COMMANDS } from "../src/codex/commands.ts";

test("Claude projects resume UUIDs without exposing names, paths or background job IDs", () => {
  const sessions = CLAUDE_COMMANDS.inventory!.listSessions!;
  const first = "00000000-0000-4000-8000-000000000001";
  const second = "00000000-0000-4000-8000-000000000002";
  const foreground = { kind: "interactive", cwd: "/example", startedAt: 1, sessionId: first, name: "sample" };
  const background = { kind: "background", cwd: "/example", startedAt: 2, id: "job-123", sessionId: second };
  expect(sessions(JSON.stringify([foreground, background]))).toEqual([first, second]);
  expect(sessions("[]\n")).toEqual([]);
  for (const row of [null, { kind: "background", id: "job-123" }, { ...background, sessionId: "job-123" }, { kind: "unknown", sessionId: second }]) {
    expect(sessions(JSON.stringify([foreground, row]))).toBeNull();
  }
  expect(sessions("not JSON")).toBeNull();
});

test("Codex projects bundled model slugs and rejects unrecognized or partially invalid catalogs", () => {
  const models = CODEX_COMMANDS.inventory!.listModels!;
  const model = { slug: "example", display_name: "Example", description: "internal details" };
  expect(models(JSON.stringify({ models: [model, { slug: "next" }] }))).toEqual(["example", "next"]);
  expect(models('{"models":[]}')).toEqual([]);
  for (const stdout of ["", "[]", "{}", '{"models":{}}', JSON.stringify({ models: [model, { id: "other" }] }), '{"models":[null]}']) {
    expect(models(stdout)).toBeNull();
  }
});
