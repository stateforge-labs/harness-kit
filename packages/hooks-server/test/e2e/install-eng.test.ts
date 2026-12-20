import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ENG_HOOKS, HOOK_TIMEOUT_S, systemdUnit } from "../../scripts/lib/client-config.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// scripts/lib/client-config.ts keeps what build-install.ts and the service unit use. It renders no Claude or Codex hook any more (ADR 0008).
describe("scripts/lib/client-config.ts after ADR 0008", () => {
  test("the eng events and the hook timeout that build-install.ts uses are unchanged", () => {
    expect(ENG_HOOKS.map((h) => h.event).sort()).toEqual(["PostToolUse", "PreToolUse", "SessionStart", "SubagentStart", "SubagentStop"]);
    expect(ENG_HOOKS.find((h) => h.event === "PreToolUse")?.matcher).toBe("Agent|Bash");
    expect(ENG_HOOKS.find((h) => h.event === "PostToolUse")?.matcher).toBe("Agent");
    expect(HOOK_TIMEOUT_S).toBe(10);
  });

  test("the module exports no hook renderer and no http hook can come out of it", async () => {
    const mod = (await import("../../scripts/lib/client-config.ts")) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual(["ENG_HOOKS", "HOOK_TIMEOUT_S", "systemdUnit"]);
    expect(systemdUnit({ url: "http://127.0.0.1:9100", repo: join("/x", "repo"), bun: "/x/bun" }, "/x/state")).not.toMatch(/"type"\s*:\s*"http"/);
  });
});
