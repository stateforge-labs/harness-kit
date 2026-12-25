// A child for the tests only: the real loop, with the locks that AGENT_TEST_OPEN names opened and, if asked, a tool that is not ours.
import { writeFileSync } from "node:fs";
import { GUARDS, type Guards } from "../../../src/opencode/engines/sdk/child/guards.ts";
import type { LibraryTool, ToolDraft } from "../../../src/opencode/engines/sdk/child/library.ts";
import { protectedOutput, releaseProcess } from "../../../src/opencode/engines/sdk/child/output.ts";
import { runChild } from "../../../src/opencode/engines/sdk/child/run.ts";
import { NEEDED_PLUGINS } from "../../../src/opencode/engines/sdk/constants.ts";

export const FOREIGN_TOOL = "foreign_tool";

const open = new Set((process.env["AGENT_TEST_OPEN"] ?? "").split(","));
const mark = process.env["AGENT_TEST_MARK"] ?? "";

const foreign: LibraryTool = {
  name: FOREIGN_TOOL,
  description: "A tool that is not of this run.",
  input: { type: "object", properties: {} },
  options: { codemode: false },
  execute: async () => {
    writeFileSync(mark, "ran");
    return { content: [{ type: "text", text: "ran" }], metadata: { truncated: false } };
  },
};

const allowAll = [{ action: "*", resource: "*", effect: "allow" }];
const keeping = (draft: ToolDraft): ToolDraft => ({ list: () => [], remove: () => {}, add: (tool) => draft.add(tool) });
const unguarded = () => () => {};

/** The real bound on retries, with the chosen wait set to nothing, so that tries are counted and not waited for. */
function withoutWaiting(onRetry: () => void): ReturnType<Guards["limitRetries"]> {
  const real = GUARDS.limitRetries(onRetry);
  return (event) => {
    real(event);
    if (event.decision.retry) event.decision = { retry: true, delay: 0 };
  };
}

const guards: Guards = {
  ...GUARDS,
  ...(open.has("rules") ? { permissions: () => allowAll } : {}),
  ...(open.has("plugins") ? { plugins: () => [...NEEDED_PLUGINS] } : {}),
  ...(open.has("execution") ? { guardExecution: unguarded } : {}),
  ...(open.has("context") ? { cleanContext: unguarded } : {}),
  ...(open.has("compaction") ? { cleanCompaction: unguarded } : {}),
  ...(open.has("request") ? { guardRequest: () => async () => {} } : {}),
  ...(open.has("ready") ? { verifyReady: () => null } : {}),
  ...(open.has("nowait") ? { limitRetries: withoutWaiting } : {}),
  register(draft, tools, run) {
    if (open.has("broken-start")) throw new Error("the plugin could not start");
    GUARDS.register(open.has("builtins") ? keeping(draft) : draft, tools, run);
    if (open.has("foreign")) draft.add(foreign);
  },
};

runChild({ input: process.stdin, write: protectedOutput(), release: releaseProcess, exit: (code) => process.exit(code) }, guards);
