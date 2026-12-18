import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixturesDir } from "./fixtures-dir.ts";
import { OpenCodeHook, Pipeline, adapters, handle, type HarnessAdapter, type Middleware } from "../src/index.ts";

const ASK_REASON = "this write needs approval";
const ASK_HINT = "ask the owner";
const DENY_REASON = "writes are off here";

const adapter = (id: string): HarnessAdapter => {
  const a = adapters.get(id);
  if (!a) throw new Error(`no adapter ${id}`);
  return a;
};

const load = (harness: string, event: string, name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(fixturesDir, harness, event, `${name}.json`), "utf8"));

const quiet = (): Pipeline => new Pipeline({ onFault: () => {} });
const askWrite: Middleware = () => ({ ask: { reason: ASK_REASON, hint: ASK_HINT } });
const askAndDeny: Middleware = () => ({ ask: { reason: ASK_REASON }, deny: { reason: DENY_REASON } });

describe("a neutral ask is encoded for Claude PreToolUse", () => {
  test("PreToolUse with an ask answers permissionDecision ask, with the reason and hint", async () => {
    const out = await handle(adapter("claude"), load("claude", "PreToolUse", "01-write"), quiet().use(askWrite));
    expect(out.body).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: `${ASK_REASON}\n${ASK_HINT}` },
    });
  });

  test("a deny with an ask answers the deny, not the ask", async () => {
    const out = await handle(adapter("claude"), load("claude", "PreToolUse", "01-write"), quiet().use(askAndDeny));
    expect(out.body).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: DENY_REASON },
    });
  });
});

describe("a neutral ask is ignored where the harness has no ask", () => {
  test("Codex PreToolUse with an ask answers the empty object", async () => {
    const out = await handle(adapter("codex"), load("codex", "PreToolUse", "01-bash"), quiet().use(askWrite));
    expect(out.body).toEqual({});
  });

  test("OpenCode encodes an ask as it would encode no reply at all", () => {
    const raw = { hook_event_name: OpenCodeHook.ToolExecuteBefore };
    const opencode = adapter("opencode");
    expect(opencode.encode({ ask: { reason: ASK_REASON } }, raw)).toEqual(opencode.encode({}, raw));
    expect(opencode.encode({ ask: { reason: ASK_REASON } }, raw)).toEqual({});
  });
});
