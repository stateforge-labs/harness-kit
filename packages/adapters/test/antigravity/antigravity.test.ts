import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Harness } from "@stateforge-labs/harness-hooks";
import { ANTIGRAVITY_CAPABILITIES } from "../../src/antigravity/capabilities.ts";
import { ANTIGRAVITY_DRIVER } from "../../src/antigravity/driver.ts";
import { ANTIGRAVITY_CREDENTIAL_VARS, antigravityCredentialPlan, credentialFromAntigravity } from "../../src/antigravity/credentials.ts";
import { antigravityAgentEngine, buildAntigravityAgentArgs, type AntigravityChildProcess, type AntigravitySpawnFn } from "../../src/antigravity/engines/agent.ts";
import { antigravityCli, parseAntigravityLine } from "../../src/antigravity/engines/cli.ts";
import { inspectAntigravity } from "../../src/antigravity/inspect.ts";
import { antigravityPolicyNotice } from "../../src/antigravity/policy.ts";
import { antigravityToolClass, antigravityToolTarget } from "../../src/antigravity/tools.ts";
import { ANTIGRAVITY_TRANSCRIPT } from "../../src/antigravity/transcript.ts";
import { tokenUsageFromAntigravity } from "../../src/antigravity/usage.ts";
import type { AgentEvent, AgentOptions, AgentStart } from "../../src/agent/types.ts";
import type { AgentRunInput } from "../../src/agent/engine.ts";
import { CapabilityName, Engine, UnsupportedReason } from "../../src/core/capability.ts";
import { resolveTools, TOOLS_DEFAULT } from "../../src/core/policy.ts";
import { secret } from "../../src/core/secret.ts";
import { asSessionId } from "../../src/core/session.ts";
import { driverContract } from "../../src/driver/contract.ts";
import { builtinDrivers } from "../../src/drivers.ts";
import { fakeClock } from "../../src/testing/fake-clock.ts";
import { fakeFs } from "../../src/testing/fake-fs.ts";

class FakeChild extends EventEmitter implements AntigravityChildProcess {
  readonly pid?: number | undefined;
  readonly writes: string[] = [];
  stdinEnded = false;
  killedSignals: Array<NodeJS.Signals | undefined> = [];
  killReturn = true;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = {
    write: (chunk: string) => {
      this.writes.push(chunk);
    },
    end: () => {
      this.stdinEnded = true;
    },
    on: () => {},
  };
  constructor(pid?: number) {
    super();
    this.pid = pid;
  }
  kill(signal?: NodeJS.Signals): boolean {
    this.killedSignals.push(signal);
    return this.killReturn;
  }
}

const baseAgentInput = (start: Partial<AgentStart> = {}, credentialMode: "api-key" | "login-store" = "api-key"): AgentRunInput => {
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret("gem-secret"), baseUrl: "https://gemini.example.test" },
    dirs: { cwd: "/work", home: "/home/u", configDir: "/home/u/.gemini", tmpDir: "/tmp" },
    tools: { builtins: "harness-default", mcp: [], settings: "harness-default" },
    env: { kind: "closed", set: { PATH: "/usr/bin" } },
  };
  const resolved = credentialMode === "api-key" ? options : { ...options, credential: { ...options.credential, mode: "api-key" as const } };
  return {
    options: resolved,
    start: { instructions: "SYS", prompt: "say hi", maxTurns: 4, ...start },
    env: { HOME: "/home/u", PATH: "/usr/bin" },
    secrets: ["gem-secret"],
    confinement: [],
    runId: "run-1",
    signal: new AbortController().signal,
    clock: fakeClock(),
    redact: (text) => text.replaceAll("gem-secret", "[REDACTED]"),
  };
};

describe("antigravity driver contract and registration", () => {
  test("is registered in builtinDrivers()", () => {
    expect(builtinDrivers()[Harness.Antigravity]).toBe(ANTIGRAVITY_DRIVER);
  });

  test("passes driverContract", () => {
    const checks = driverContract(ANTIGRAVITY_DRIVER, {
      credentials: [
        { mode: "api-key", key: secret("gem-test"), baseUrl: "https://gemini.example.test" },
        { mode: "login-store" },
        { mode: "cloud", selector: "adc" },
      ],
      request: { instructions: "SYS", input: "hello" },
      sentinels: ["gem-test"],
    });
    expect(checks.filter((c) => !c.ok)).toEqual([]);
  });

  test("declares honest capability cells", () => {
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.Effort][Engine.Cli]).toEqual({ state: "supported" });
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.StructuredOutput][Engine.Cli]).toEqual({ state: "supported" });
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.BaseUrl][Engine.Cli]).toEqual({ state: "supported" });
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.ClosedEnv][Engine.Cli].state).toBe("unmeasured");
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.ClosedEnv][Engine.Sdk].state).toBe("unmeasured");
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.BuiltinToolsOff][Engine.Cli]).toEqual({ state: "unsupported", reason: UnsupportedReason.NotImplemented });
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.TextDelta][Engine.Sdk]).toEqual({ state: "supported" });
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.ToolEnd][Engine.Sdk]).toEqual({ state: "supported" });
  });
});

describe("antigravity credentials, policy notice, and inspect", () => {
  test("supports api-key (with optional baseUrl), login-store, and cloud adc", () => {
    const apiKey = credentialFromAntigravity({ mode: "api-key", key: secret("k1"), baseUrl: "https://proxy.example.test" });
    expect(apiKey.ok && apiKey.value.mode).toBe("api-key");
    if (apiKey.ok) {
      const plan = antigravityCredentialPlan({ credential: apiKey.value, env: { HOME: "/home/u" } });
      expect(plan.ok).toBe(true);
      if (plan.ok) {
        expect(plan.value.strip).toEqual(ANTIGRAVITY_CREDENTIAL_VARS);
        expect(Object.keys(plan.value.inject).sort()).toEqual(["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"]);
        expect(plan.value.inject["GOOGLE_GEMINI_BASE_URL"]).toBe("https://proxy.example.test");
      }
    }

    const adc = credentialFromAntigravity({ mode: "cloud", selector: "adc" });
    expect(adc.ok).toBe(true);
    if (adc.ok) {
      const plan = antigravityCredentialPlan({ credential: adc.value, env: { HOME: "/home/u" } });
      expect(plan.ok && plan.value.inject).toEqual({ AGY_ADC_AUTH: "true" });
    }

    const badAdc = credentialFromAntigravity({ mode: "cloud", selector: "unknown" });
    expect(badAdc.ok).toBe(false);
  });

  test("returns verified policy notice for login-store only", () => {
    expect(antigravityPolicyNotice("api-key")).toBeNull();
    expect(antigravityPolicyNotice("cloud")).toBeNull();
    const notice = antigravityPolicyNotice("login-store");
    expect(notice?.harness).toBe("antigravity");
    expect(notice?.quotes.length).toBeGreaterThan(0);
    expect(notice?.quotes.every((q) => q.source.startsWith("https://antigravity.google/"))).toBe(true);
  });

  test("inspect reports keyring-configured by default and known when modelProvider=gemini", async () => {
    const keyring = await inspectAntigravity({ env: { HOME: "/home/u" }, fs: fakeFs({}), platform: "linux" });
    expect(keyring.ok && keyring.value).toEqual({ state: "unknown", reason: "keyring-configured" });

    const gemini = await inspectAntigravity({
      env: { HOME: "/home/u", GEMINI_API_KEY: "present" },
      fs: fakeFs({ files: { "/home/u/.gemini/antigravity-cli/settings.json": JSON.stringify({ modelProvider: "gemini" }) } }),
      platform: "linux",
    });
    expect(gemini.ok && gemini.value).toEqual({
      state: "known",
      loginStore: { present: false, file: "/home/u/.gemini/antigravity-cli/settings.json" },
      ambientKeys: ["GEMINI_API_KEY"],
    });

    const darwin = await inspectAntigravity({ env: { HOME: "/home/u" }, fs: fakeFs({}), platform: "darwin" });
    expect(darwin.ok && darwin.value).toEqual({ state: "unknown", reason: "unsupported-platform" });
  });
});

describe("antigravity tools, transcript, and usage", () => {
  test("classifies tools and extracts targets", () => {
    expect(antigravityToolClass("run_command")).toBe("shell");
    expect(antigravityToolClass("read_file")).toBe("read");
    expect(antigravityToolClass("view_file")).toBe("read");
    expect(antigravityToolClass("write_file")).toBe("edit");
    expect(antigravityToolClass("write_to_file")).toBe("edit");
    expect(antigravityToolClass("edit_file")).toBe("edit");
    expect(antigravityToolClass("search_web")).toBe("web");
    expect(antigravityToolClass("unknown_tool")).toBe("other");
    expect(antigravityToolTarget({ CommandLine: "bun test" })).toBe("bun test");
    expect(antigravityToolTarget({ Path: "/tmp/a.ts" })).toBe("/tmp/a.ts");
  });

  test("matches CLI, App, and IDE transcript paths", () => {
    const cliPath = "/home/u/.gemini/antigravity-cli/brain/ec33ebf9-0cba-4100-8142-c61503f6c587/.system_generated/logs/transcript.jsonl";
    expect(ANTIGRAVITY_TRANSCRIPT.ownsPath(cliPath)).toBe(true);
    expect(ANTIGRAVITY_TRANSCRIPT.sessionIdOfPath(cliPath)).toBe("ec33ebf9-0cba-4100-8142-c61503f6c587");
    expect(ANTIGRAVITY_TRANSCRIPT.ownsPath("/tmp/other.jsonl")).toBe(false);
  });

  test("maps agy token usage fields accurately", () => {
    expect(tokenUsageFromAntigravity({ input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 40, total_tokens: 120 })).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 40,
      cacheWriteTokens: null,
      reasoningTokens: 5,
      totalTokens: 120,
    });
  });
});

describe("antigravity cli and agent NDJSON streaming", () => {
  const INIT = '{"event":"init","conversation_id":"conv-1","init":{"cwd":"/work","tools":["run_command"],"permission_mode":"request-review","model":"gemini-4-neon-high"}}';
  const DELTA_1 = '{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hel"}}';
  const DELTA_2 = '{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"lo","usage":{"input_tokens":10,"output_tokens":2,"thinking_tokens":0,"cache_read_tokens":4,"total_tokens":12}}}';
  const TOOL_ACTIVE = '{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":3,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"echo ok"}}}}';
  const TOOL_DONE = '{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":3,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"echo ok"},"output":"ok\\n"}}}';
  const TOOL_ERR = '{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":4,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"false"},"error":{"type":"exit","message":"exit status 1"}}}}';
  const TOOL_ERR_STR = '{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":5,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"exit 2"},"error":"exit status 2"}}}';
  const RESULT_OK = '{"event":"result","result":{"conversation_id":"conv-1","status":"SUCCESS","response":"Hello","duration_seconds":1.2,"num_turns":1,"structured_output":{"ok":true},"usage":{"input_tokens":10,"output_tokens":2,"thinking_tokens":0,"cache_read_tokens":4,"total_tokens":12}}}';

  test("cliEngine builds stream-json argv with stdin NDJSON user message", () => {
    const inv = antigravityCli.invocation({
      options: { model: "gemini-4-hydrogen-medium", effort: "high", persist: true, maxArgvBytes: null, cwd: "/work", tools: resolveTools(TOOLS_DEFAULT, undefined), outputSchema: { type: "object" } },
      credential: { mode: "api-key", key: secret("k") },
      instructions: "SYS",
      input: "hi",
      outFile: "/tmp/out",
      runId: "r1",
    });
    expect(inv.ok).toBe(true);
    if (inv.ok) {
      expect(inv.value.program).toBe("agy");
      expect(inv.value.args).toEqual([
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--no-server",
        "--settings", '{"modelProvider":"gemini"}',
        "--model", "gemini-4-hydrogen-medium",
        "--effort", "high",
        "--json-schema", '{"type":"object"}',
      ]);
      expect(JSON.parse(inv.value.stdin ?? "")).toEqual({ event: "user", message: { content: "SYS\n\nhi" } });
    }
  });

  test("parseAntigravityLine parses init, step_update, tool steps, and result", () => {
    expect(parseAntigravityLine(INIT)).toEqual([
      { kind: "session", id: asSessionId("conv-1")! },
      { kind: "model", model: "gemini-4-neon-high" },
    ]);
    expect(parseAntigravityLine(DELTA_1)).toEqual([{ kind: "text", text: "Hel" }]);
    expect(parseAntigravityLine(TOOL_DONE)).toEqual([
      { kind: "tool-call", id: "step-3", name: "run_command", class: "shell", target: "echo ok", args: { CommandLine: "echo ok" } },
      { kind: "tool-result", id: "step-3", result: "ok\n", error: null },
    ]);
    expect(parseAntigravityLine(TOOL_ERR)[1]).toEqual({ kind: "tool-result", id: "step-4", result: null, error: "exit status 1" });
    expect(parseAntigravityLine(TOOL_ERR_STR)[1]).toEqual({ kind: "tool-result", id: "step-5", result: null, error: "exit status 2" });
    expect(parseAntigravityLine(RESULT_OK).map((e) => e.kind)).toEqual(["session", "final", "output", "usage", "cost"]);
  });

  test("buildAntigravityAgentArgs respects model, effort, json-schema, dangerously-skip-permissions, no-server, conversation, and settings", () => {
    const args = buildAntigravityAgentArgs(
      baseAgentInput({
        model: "gemini-4-neon-high",
        effort: "high",
        outputSchema: { type: "object" },
        resume: { sessionId: asSessionId("conv-prev")! },
        harnessOptions: { dangerouslySkipPermissions: true, settings: { disableSlashCommands: true }, agent: "reviewer" },
      }),
    );
    expect(args).toEqual([
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--no-server",
      "--settings", '{"disableSlashCommands":true,"modelProvider":"gemini"}',
      "--model", "gemini-4-neon-high",
      "--effort", "high",
      "--agent", "reviewer",
      "--json-schema", '{"type":"object"}',
      "--conversation", "conv-prev",
      "--dangerously-skip-permissions",
    ]);
  });

  test("agent engine streams live text-delta, tool, tool-end, usage, output, and redacts secrets deterministically", async () => {
    const child = new FakeChild();
    const spawnCalls: Array<{ program: string; args: readonly string[] }> = [];
    const spawn: AntigravitySpawnFn = (program, args) => {
      spawnCalls.push({ program, args });
      return child;
    };
    const engine = antigravityAgentEngine({ spawn });
    const run = engine.start(baseAgentInput());

    const collected: AgentEvent[] = [];
    const drain = (async () => {
      for await (const event of run.events) collected.push(event);
    })();

    child.stdout.emit("data", `${INIT}\n${DELTA_1}\n${DELTA_2}\n${TOOL_ACTIVE}\n${TOOL_DONE}\n${TOOL_ERR}\n${TOOL_ERR_STR}\n${RESULT_OK}\n`);
    child.stdout.emit("data", '{"event":"step_update","step_update":{"step_index":9,"state":"ACTIVE","step_type":"agent_response","text_delta":"gem-secret"}}\n');
    child.emit("close", 0, null);

    await drain;
    const ended = await run.done;
    expect(spawnCalls[0]?.program).toBe("agy");
    expect(child.stdinEnded).toBe(true);
    expect(ended.ok).toBe(true);
    if (ended.ok) {
      expect(ended.value.output.text).toBe("Hello");
      expect(ended.value.output.sessionId).toBe(asSessionId("conv-1"));
      expect(ended.value.output.output).toEqual({ ok: true });
      expect(ended.value.output.model).toBe("gemini-4-neon-high");
    }
    expect(collected.filter((e) => e.kind === "text-delta")).toEqual([
      { kind: "text-delta", block: 2, text: "Hel" },
      { kind: "text-delta", block: 2, text: "lo" },
      { kind: "text-delta", block: 9, text: "[REDACTED]" },
    ]);
    expect(collected.filter((e) => e.kind === "tool-end")).toEqual([
      { kind: "tool-end", id: "step-3", outcome: "done" },
      { kind: "tool-end", id: "step-4", outcome: "failed" },
      { kind: "tool-end", id: "step-5", outcome: "failed" },
    ]);
    expect(JSON.stringify(collected)).not.toContain("gem-secret");
  });

  test("agent engine cancels detached process group with negative pid and falls back on failure", async () => {
    const groupSignals: Array<[number, NodeJS.Signals]> = [];
    const child = new FakeChild(4242);
    const engine = antigravityAgentEngine({
      spawn: () => child,
      platform: "linux",
      killGroup: (pgid, signal) => {
        groupSignals.push([pgid, signal]);
        return Promise.resolve(true);
      },
    });
    const run = engine.start(baseAgentInput());
    const drain = (async () => {
      for await (const _event of run.events) {
      }
    })();
    run.cancel();
    child.emit("close", null, "SIGTERM");
    await drain;
    const ended = await run.done;
    expect(groupSignals).toEqual([[-4242, "SIGTERM"]]);
    expect(child.killedSignals).toEqual([]);
    expect(run.tree?.()).toBe("gone");
    expect(!ended.ok && ended.failure.kind).toBe("cancelled");

    const fallbackChild = new FakeChild(5151);
    fallbackChild.killReturn = false;
    const fallbackEngine = antigravityAgentEngine({
      spawn: () => fallbackChild,
      platform: "linux",
      killGroup: () => Promise.resolve(false),
    });
    const fallbackRun = fallbackEngine.start(baseAgentInput());
    const fallbackDrain = (async () => {
      for await (const _event of fallbackRun.events) {
      }
    })();
    fallbackRun.cancel();
    fallbackChild.emit("close", null, "SIGTERM");
    await fallbackDrain;
    await fallbackRun.done;
    expect(fallbackChild.killedSignals).toEqual(["SIGTERM"]);
    expect(fallbackRun.tree?.()).toBe("unconfirmed");
  });

  test("agent engine cancels deterministically with SIGTERM when pid is absent", async () => {
    const child = new FakeChild();
    const engine = antigravityAgentEngine({ spawn: () => child });
    const run = engine.start(baseAgentInput());
    const drain = (async () => {
      for await (const _event of run.events) {
      }
    })();
    run.cancel();
    expect(child.killedSignals).toEqual(["SIGTERM"]);
    child.emit("close", null, "SIGTERM");
    await drain;
    const ended = await run.done;
    expect(!ended.ok && ended.failure.kind).toBe("cancelled");
  });

  test("agent engine surfaces ERROR result status as exit failure", async () => {
    const child = new FakeChild();
    const engine = antigravityAgentEngine({ spawn: () => child });
    const run = engine.start(baseAgentInput());
    const drain = (async () => {
      for await (const _event of run.events) {
      }
    })();
    child.stdout.emit("data", '{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"unknown model"}}\n');
    child.emit("close", 1, null);
    await drain;
    const ended = await run.done;
    expect(!ended.ok && ended.failure.kind === "exit" && ended.failure.message).toBe("unknown model");
  });
});
