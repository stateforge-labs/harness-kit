import { randomUUID } from "node:crypto";
import type { AgentRunInput } from "../../../src/agent/engine.ts";
import type { AgentEvent, AgentOptions, AgentStart } from "../../../src/agent/types.ts";
import type { Clock } from "../../../src/core/io.ts";
import { redactor } from "../../../src/core/redact.ts";
import { ok } from "../../../src/core/result.ts";
import { secret } from "../../../src/core/secret.ts";
import type { OpenTools, RunToolHost, ToolAnswer } from "../../../src/opencode/engines/sdk/tool-host.ts";
import { fakeClock } from "../../../src/testing/fake-clock.ts";

export const KEY = `test-key-${randomUUID()}`;
export const TOOL = "mcp__counter__count";

export interface InputParts {
  readonly start?: Partial<AgentStart>;
  readonly options?: Partial<AgentOptions>;
  readonly signal?: AbortSignal;
  readonly clock?: Clock;
}

export function runInput(parts: InputParts = {}): AgentRunInput {
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret(KEY), baseUrl: "http://127.0.0.1:9" },
    dirs: { cwd: "/work", home: "/home-of-run", configDir: "/config", tmpDir: "/tmp-of-run" },
    tools: { builtins: "off", mcp: [], settings: "none" },
    env: { kind: "closed", set: {} },
    binary: { path: "/opt/node", runtime: "node" },
    ...parts.options,
  };
  return {
    options,
    start: { instructions: "be brief", prompt: "count", model: "stand-in-model", maxTurns: 5, ...parts.start },
    env: { HOME: "/home-of-run", ANTHROPIC_API_KEY: KEY, OPENCODE_CONFIG: "/elsewhere" },
    secrets: [KEY],
    confinement: [],
    runId: "run-1",
    signal: parts.signal ?? new AbortController().signal,
    clock: parts.clock ?? fakeClock(),
    redact: redactor([KEY]),
  };
}

export interface CountingTools {
  readonly open: OpenTools;
  readonly calls: { readonly name: string; readonly input: unknown }[];
  closed: number;
}

/** One tool whose calls are counted, in place of the MCP servers of a run. */
export function countingTools(answer: ToolAnswer = { ok: true, content: [{ type: "text", text: "counted" }] }): CountingTools {
  const host = (): RunToolHost => ({
    tools: [{ name: TOOL, description: "Counts one call.", inputSchema: { type: "object", properties: {} } }],
    runTools: { servers: [{ server: "counter", prefix: "mcp__counter__" }], finishingTool: null },
    call: async (name, input) => {
      tools.calls.push({ name, input });
      return answer;
    },
    close: async () => {
      tools.closed += 1;
    },
  });
  const tools: CountingTools = { calls: [], closed: 0, open: async () => ok(host()) };
  return tools;
}

export async function collected(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}
