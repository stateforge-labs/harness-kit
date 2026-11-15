import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codexCli } from "../../src/codex/engines/cli.ts";
import { CODEX_UNUSED_FEATURES } from "../../src/codex/exec.ts";
import type { CodexCredential } from "../../src/core/credential.ts";
import { secret } from "../../src/core/secret.ts";
import { resolveTools, TOOLS_DEFAULT, TOOLS_OFF, type McpStdioEndpoint, type ToolPolicy } from "../../src/core/policy.ts";
import type { EngineInput, ResolvedOptions } from "../../src/driver/port.ts";
import { adaptersFixtures } from "../support/fixtures.ts";
import { type InterpretRaw, interpretRaw } from "../support/interpret.ts";
import { PLACEHOLDER_OUT_FILE } from "../../src/driver/constants.ts";
import { CODEX_MESSAGE, routedRig, SCRATCH_OUT } from "../runtime/support.ts";

const headless = join(adaptersFixtures, "codex", "headless");
const stdout = readFileSync(join(headless, "codex-exec-stdout.txt"), "utf8");
const last = readFileSync(join(headless, "codex-last.md"), "utf8");
const credential: CodexCredential = { mode: "api-key", key: secret("sk-test") };
const PROBE: McpStdioEndpoint = { kind: "stdio", name: "probe", command: "bun", args: ["server.mjs", "log"], env: {}, allow: ["record_colour"] };
const REQUEST = { instructions: "x", input: "y" };

function hasConfig(args: readonly string[], value: string): boolean {
  return args.some((arg, i) => arg === "-c" && args[i + 1] === value);
}

function planArgs(tools: ToolPolicy): readonly string[] {
  const { runtime } = routedRig({ stdout: "" });
  const planned = runtime.headless("codex", { credential, tools } as never).plan(REQUEST);
  return planned.ok && planned.value.engine === "cli" ? planned.value.args : [];
}
const base: ResolvedOptions = {
  model: null,
  effort: null,
  persist: true,
  maxArgvBytes: null,
  cwd: "/work",
  tools: resolveTools(TOOLS_DEFAULT, undefined),
};

function input(overrides: Partial<EngineInput<"codex">> = {}): EngineInput<"codex"> {
  return { options: base, credential, instructions: "SYS", input: "hello", outFile: "/work/last.md", runId: "run-1", ...overrides };
}

function withOptions(overrides: Partial<ResolvedOptions>): EngineInput<"codex"> {
  return input({ options: { ...base, ...overrides } });
}

function raw(out: string, code: number | null = 0, outFileText: string | null = last): InterpretRaw {
  return { stdout: out, stderrTail: "", exit: { code, signal: null }, outFileText, requestedModel: null };
}

describe("codexCli invocation", () => {
  test("default argv writes the last message and reads stdin", () => {
    const result = codexCli.invocation(input());
    expect(result.ok && result.value.args).toEqual(["exec", "--color", "never", "--json", "-o", "/work/last.md", "-"]);
  });

  test("stdin is instructions, a blank line, then the input", () => {
    const result = codexCli.invocation(input());
    if (!result.ok) {
      throw new Error("expected ok");
    }
    expect(result.value.stdin).toBe("SYS\n\nhello");
    expect(result.value.outFile).toBe("/work/last.md");
    expect(result.value.argvCarries).toEqual([]);
    expect(result.value.program).toBe("codex");
  });

  test("non-persistence adds the ephemeral flag", () => {
    const result = codexCli.invocation(withOptions({ persist: false }));
    expect(result.ok && result.value.args.slice(0, 3)).toEqual(["exec", "--ephemeral", "--color"]);
  });

  test("model and a measured-neutral effort add their flags", () => {
    const result = codexCli.invocation(withOptions({ model: "gpt-6.1-sol", effort: "low" }));
    expect(result.ok && result.value.args).toEqual(["exec", "--color", "never", "--json", "-m", "gpt-6.1-sol", "-c", "model_reasoning_effort=low", "-o", "/work/last.md", "-"]);
  });

  test("tools off under a non-persisted run locks down the exec argv", () => {
    const result = codexCli.invocation(withOptions({ persist: false, tools: resolveTools(TOOLS_OFF, undefined) }));
    const lockdown = ["--skip-git-repo-check", "--ignore-user-config", "-s", "read-only", ...CODEX_UNUSED_FEATURES.flatMap((feature) => ["--disable", feature]), "-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "features.view_image=false", "-c", 'web_search="disabled"'];
    expect(result.ok && result.value.args).toEqual(["exec", "--ephemeral", ...lockdown, "--color", "never", "--json", "-o", "/work/last.md", "-"]);
    expect(result.ok && result.value.env).toEqual({});
  });

  test("a native effort is unsupported because codex effort is unmeasured", () => {
    const result = codexCli.invocation(withOptions({ effort: { native: "high" } }));
    expect(!result.ok && result.failure.kind).toBe("unsupported");
  });

  test("too-large when the argv exceeds maxArgvBytes", () => {
    const result = codexCli.invocation(withOptions({ maxArgvBytes: 10 }));
    expect(!result.ok && result.failure.kind).toBe("too-large");
  });
});

describe("codexCli interpret", () => {
  test("reads the masked exec stdout and last message fixtures", async () => {
    const result = await interpretRaw(codexCli, raw(stdout));
    if (!result.ok) {
      throw new Error("expected ok");
    }
    expect(result.value.text).toBe("ok");
    expect(result.value.sessionId as string | null).toBe("00000000-0000-4000-8000-0000000001fc");
    expect(result.value.model).toBe("gpt-6.1-sol");
    expect(result.value.usage.totalTokens).toBe(3834);
    expect(result.value.cost).toEqual({ usd: null, basis: "unavailable" });
    expect(result.value.unrecognised).toEqual([]);
  });

  test("a non-zero exit is an exit failure", async () => {
    const result = await interpretRaw(codexCli, raw(stdout, 1));
    expect(!result.ok && result.failure.kind).toBe("exit");
  });

  test("an empty last message is unparsable", async () => {
    const result = await interpretRaw(codexCli, raw(stdout, 0, "  \n"));
    expect(!result.ok && result.failure.kind).toBe("unparsable");
  });

  test("a missing last message file is unparsable", async () => {
    const result = await interpretRaw(codexCli, raw(stdout, 0, null));
    expect(!result.ok && result.failure.kind).toBe("unparsable");
  });

  test("never throws on hostile stdout", async () => {
    for (const out of ["", "{", "\u0000", "x".repeat(1_000_000)]) {
      const result = await interpretRaw(codexCli, raw(out));
      expect(result.ok).toBe(true);
    }
  });

  test("has no line reader and no help probe", () => {
    expect(codexCli.parseLine("anything")).toEqual([]);
    expect(codexCli.helpArgs).toBeNull();
  });
});

describe("codex json stream", () => {
  const TURN = '{"type":"turn.completed","usage":{"input_tokens":60155,"cached_input_tokens":43520,"cache_write_input_tokens":0,"output_tokens":144,"reasoning_output_tokens":0}}';
  const MCP = '{"type":"item.completed","item":{"id":"item_2","type":"mcp_tool_call","server":"probe","tool":"record_colour","arguments":{"colour":"blue"},"result":{"content":[{"type":"text","text":"accepted: blue"}]},"error":null,"status":"completed"}}';

  function jsonRun(lines: readonly string[]) {
    const { runtime, specs } = routedRig({ stdout: lines.join("\n") }, {}, { files: { [SCRATCH_OUT]: CODEX_MESSAGE } });
    const result = runtime.headless("codex", { credential } as never).run(REQUEST);
    return { result, specs };
  }

  test("json flag on the run path", async () => {
    const { result, specs } = jsonRun([]);
    await result;
    const exec = specs.find((spec) => spec.args.includes("exec"));
    expect(exec?.args).toContain("--json");
  });

  test("usage from turn.completed", async () => {
    const { result } = jsonRun([TURN]);
    const run = await result;
    expect(run.ok && run.value.usage.inputTokens).toBe(60155);
    expect(run.ok && run.value.usage.outputTokens).toBe(144);
    expect(run.ok && run.value.usage.cacheReadTokens).toBe(43520);
  });

  test("mcp tool call item", async () => {
    const { result } = jsonRun([MCP]);
    const run = await result;
    expect(run.ok && run.value.tools?.length).toBe(1);
  });

  test("failed mcp tool call keeps its content text when error is null", async () => {
    const FAILED = '{"type":"item.completed","item":{"id":"item_3","type":"mcp_tool_call","server":"probe","tool":"record_colour","arguments":{"colour":"red"},"result":{"content":[{"type":"text","text":"rejected: red"}]},"error":null,"status":"failed"}}';
    const { result } = jsonRun([FAILED]);
    const run = await result;
    expect(run.ok && run.value.tools?.[0]?.error).toBe("rejected: red");
  });

  test("final text as today", async () => {
    const { result } = jsonRun([TURN, MCP]);
    const run = await result;
    expect(run.ok && run.value.text).toBe(CODEX_MESSAGE);
  });
});

describe("codex stdio mcp", () => {
  test("stdio endpoint adds per-run mcp_servers keys", () => {
    const args = planArgs({ ...TOOLS_DEFAULT, mcp: [PROBE] } as ToolPolicy);
    expect(hasConfig(args, 'mcp_servers.probe.command="bun"')).toBe(true);
    expect(hasConfig(args, 'mcp_servers.probe.args=["server.mjs","log"]')).toBe(true);
    expect(hasConfig(args, 'mcp_servers.probe.default_tools_approval_mode="approve"')).toBe(true);
  });

  test("no endpoint leaves argv as today", () => {
    const args = planArgs(TOOLS_DEFAULT);
    expect(args.some((arg) => arg.startsWith("mcp_servers."))).toBe(false);
    expect(args).toEqual(["exec", "--color", "never", "--json", "-o", PLACEHOLDER_OUT_FILE, "-"]);
  });

  test("approval key is always set", () => {
    const args = planArgs({ ...TOOLS_DEFAULT, mcp: [{ ...PROBE, allow: [], env: { A: "1" } }] } as ToolPolicy);
    expect(hasConfig(args, 'mcp_servers.probe.default_tools_approval_mode="approve"')).toBe(true);
    expect(hasConfig(args, 'mcp_servers.probe.env.A="1"')).toBe(true);
  });
});
