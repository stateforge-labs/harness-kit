import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness, Pipeline } from "@stateforge-labs/harness-hooks";
import { ANTIGRAVITY_CAPABILITIES } from "../../src/antigravity/capabilities.ts";
import { buildAntigravityMcpServers } from "../../src/antigravity/config.ts";
import { ANTIGRAVITY_DRIVER } from "../../src/antigravity/driver.ts";
import { ANTIGRAVITY_CREDENTIAL_VARS, antigravityCredentialPlan, credentialFromAntigravity } from "../../src/antigravity/credentials.ts";
import { antigravityAgentEngine, buildAntigravityAgentArgs, type AntigravityChildProcess, type AntigravitySpawnFn } from "../../src/antigravity/engines/agent.ts";
import { antigravityCli, parseAntigravityLine } from "../../src/antigravity/engines/cli.ts";
import { ANTIGRAVITY_HARNESS_OPTIONS } from "../../src/antigravity/harness-options.ts";
import { ANTIGRAVITY_HOOK_SUPPORT } from "../../src/antigravity/hook-support.ts";
import { evaluateAntigravityConfinement, startAntigravityHookBridge } from "../../src/antigravity/hooks/bridge.ts";
import { inspectAntigravity } from "../../src/antigravity/inspect.ts";
import { ANTIGRAVITY_MEASUREMENTS } from "../../src/antigravity/measurements.ts";
import { antigravityPlanNotes, AntigravityPlanNote } from "../../src/antigravity/plan-notes.ts";
import { antigravityPolicyNotice } from "../../src/antigravity/policy.ts";
import { extractAntigravityMcpCall } from "../../src/antigravity/mcp-call.ts";
import {
  antigravityBrainDir,
  antigravityConversationDbPath,
  hydrateAntigravitySession,
  isValidAntigravitySessionId,
  persistAntigravitySession,
  removeAntigravityBrain,
} from "../../src/antigravity/session-store.ts";
import { ANTIGRAVITY_TOOL_NAMING, antigravityRunTools } from "../../src/antigravity/tool-naming.ts";
import { antigravityToolClass, antigravityToolTarget } from "../../src/antigravity/tools.ts";
import { ANTIGRAVITY_TRANSCRIPT } from "../../src/antigravity/transcript.ts";
import { tokenUsageFromAntigravity } from "../../src/antigravity/usage.ts";
import { BEARER_SLOT, HookPoint } from "../../src/agent/constants.ts";
import { prepareAgent } from "../../src/agent/prepare.ts";
import type { AgentEvent, AgentOptions, AgentStart } from "../../src/agent/types.ts";
import type { AgentRunInput } from "../../src/agent/engine.ts";
import { CapabilityName, Engine, evidenceOf, isUsable, UnsupportedReason } from "../../src/core/capability.ts";
import { measurementOf, MeasurementResult } from "../../src/core/measurement.ts";
import { resolveTools, TOOLS_DEFAULT } from "../../src/core/policy.ts";
import { secret } from "../../src/core/secret.ts";
import { asSessionId } from "../../src/core/session.ts";
import { driverContract } from "../../src/driver/contract.ts";
import { builtinDrivers } from "../../src/drivers.ts";
import { fakeClock } from "../../src/testing/fake-clock.ts";
import { fakeFs } from "../../src/testing/fake-fs.ts";
import { appendOnlyTranscriptStore } from "../../src/testing/fake-transcript-store.ts";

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

const baseAgentInput = (start: Partial<AgentStart> = {}, overOptions: Partial<AgentOptions> = {}): AgentRunInput => {
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret("gem-secret"), baseUrl: "https://gemini.example.test" },
    dirs: { cwd: "/work", home: "/home/u", configDir: "/home/u/.gemini", tmpDir: "/tmp" },
    tools: { builtins: "harness-default", mcp: [], settings: "harness-default" },
    env: { kind: "closed", set: { PATH: "/usr/bin" }, quiet: true },
    ...overOptions,
  };
  return {
    options,
    start: { instructions: "SYS", prompt: "say hi", maxTurns: 4, ...start },
    env: { HOME: "/home/u", PATH: "/usr/bin", [`${BEARER_SLOT}0`]: "sf-bearer-secret" },
    secrets: ["gem-secret", "sf-bearer-secret"],
    confinement: [],
    runId: "run-1",
    signal: new AbortController().signal,
    clock: fakeClock(),
    redact: (text) => text.replaceAll("gem-secret", "[REDACTED]").replaceAll("sf-bearer-secret", "[REDACTED]"),
  };
};

describe("antigravity driver contract, measurements, and registration", () => {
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

  test("capability and hook cells match real agy v1.6.5 measurements honestly", () => {
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.ClosedEnv][Engine.Sdk].state).toBe("supported");
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.BaseUrl][Engine.Sdk].state).toBe("supported");
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.BuiltinToolsOff][Engine.Sdk].state).toBe("emulated");
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.McpNone][Engine.Sdk].state).toBe("emulated");
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.McpAllowlist][Engine.Sdk].state).toBe("emulated");
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.Ephemeral][Engine.Sdk].state).toBe("emulated");
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.SettingsSources][Engine.Sdk]).toEqual({ state: "unsupported", reason: UnsupportedReason.HarnessLimit });
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.MaxBudget][Engine.Sdk]).toEqual({ state: "unsupported", reason: UnsupportedReason.HarnessLimit });
    expect(ANTIGRAVITY_CAPABILITIES[CapabilityName.ResumeCheckpoint][Engine.Sdk]).toEqual({ state: "unsupported", reason: UnsupportedReason.NotImplemented });

    for (const point of Object.values(HookPoint)) {
      const row = measurementOf(ANTIGRAVITY_MEASUREMENTS, point);
      expect(row?.result).toBe(MeasurementResult.Passed);
      expect(isUsable(ANTIGRAVITY_HOOK_SUPPORT[point])).toBe(true);
      expect(evidenceOf(ANTIGRAVITY_HOOK_SUPPORT[point])?.version).toBe("1.6.5");
    }
    expect(measurementOf(ANTIGRAVITY_MEASUREMENTS, "settings-sources")?.result).toBe(MeasurementResult.Failed);
  });

  test("prepareAgent admits Saxby exact AgentOptions shape with closed env, quiet, builtins off, and HTTP MCP bearer", () => {
    const prepared = prepareAgent({
      driver: ANTIGRAVITY_DRIVER,
      engine: ANTIGRAVITY_DRIVER.run.agent,
      allowedModes: ["api-key"],
      options: {
        credential: { mode: "api-key", key: secret("gem-saxby"), baseUrl: "http://127.0.0.1:9000" },
        dirs: { cwd: "/work", home: "/home/u", configDir: "/home/u/.gemini", tmpDir: "/tmp" },
        tools: {
          builtins: "off",
          mcp: [{ name: "sf", url: "http://127.0.0.1:9001/mcp", bearer: secret("sf-tok"), allow: ["submit", "read"] }],
          settings: "harness-default",
        },
        env: { kind: "closed", set: { PATH: "/usr/bin" }, quiet: true },
        binary: { path: "/home/coder/.local/bin/agy", runtime: null },
      },
    });
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(prepared.value.env["GEMINI_API_KEY"]).toBe("gem-saxby");
      expect(prepared.value.env["GOOGLE_GEMINI_BASE_URL"]).toBe("http://127.0.0.1:9000");
      expect(prepared.value.env[`${BEARER_SLOT}0`]).toBe("sf-tok");
      expect(prepared.value.env["HOME"]).toBe("/home/u");
      expect(prepared.value.env["TMPDIR"]).toBe("/tmp");
      expect(Object.values(prepared.value.hooks).every(isUsable)).toBe(true);
    }
  });
});

describe("antigravity MCP config, confinement, tool naming, harness options, and plan notes", () => {
  test("builds MCP servers config from env bearer slots and fails when bearer missing", () => {
    const built = buildAntigravityMcpServers(
      [
        { name: "sf", url: "http://127.0.0.1:9001/mcp", bearer: secret("tok"), allow: ["ping"] },
        { kind: "stdio", name: "local", command: "node", args: ["srv.js"], env: { A: "1" }, allow: [] },
      ],
      { [`${BEARER_SLOT}0`]: "resolved-tok" },
    );
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.value).toEqual({
        sf: { serverUrl: "http://127.0.0.1:9001/mcp", disabled: false, headers: { Authorization: "Bearer resolved-tok" } },
        local: { command: "node", args: ["srv.js"], env: { A: "1" }, disabled: false },
      });
    }

    const missing = buildAntigravityMcpServers([{ name: "sf", url: "http://127.0.0.1:9001/mcp", bearer: secret("tok"), allow: [] }], {});
    expect(!missing.ok && missing.failure.kind).toBe("invalid-config");
  });

  test("enforces builtins-off, mcp-none, mcp-allowlist, unknown-tool, and finishing tool", () => {
    const toolsOff = { builtins: "off" as const, mcp: [{ name: "sf", url: "http://x", bearer: null, allow: ["submit"] }], settings: "harness-default" as const };
    expect(evaluateAntigravityConfinement(toolsOff, "run_command", { CommandLine: "ls" }, "c1")?.reason).toBe("builtin-tools-off");
    expect(evaluateAntigravityConfinement(toolsOff, "finish", { ans: "ok" }, "c2", true)).toBeNull();
    expect(evaluateAntigravityConfinement(toolsOff, "finish", { ans: "ok" }, "c2", false)?.reason).toBe("builtin-tools-off");
    expect(evaluateAntigravityConfinement(toolsOff, "call_mcp_tool", { ServerName: "sf", ToolName: "submit", Arguments: {} }, "c3")).toBeNull();
    expect(evaluateAntigravityConfinement(toolsOff, "call_mcp_tool", { ServerName: "sf", ToolName: "delete", Arguments: {} }, "c4")).toMatchObject({
      source: "unknown-tool",
      reason: "tool-not-allowed",
      server: "sf",
      tool: "delete",
    });
    expect(evaluateAntigravityConfinement(toolsOff, "call_mcp_tool", { ServerName: "other", ToolName: "x", Arguments: {} }, "c5")).toMatchObject({
      source: "unknown-tool",
      server: "other",
    });
    expect(evaluateAntigravityConfinement({ builtins: "off", mcp: [], settings: "harness-default" }, "call_mcp_tool", { ServerName: "sf", ToolName: "x", Arguments: {} }, "c6")).toMatchObject({
      source: "permission",
      reason: "mcp-disabled",
    });
  });

  test("exposes verified tool naming, harness options schema, and plan notes", () => {
    expect(ANTIGRAVITY_TOOL_NAMING.finishingTool).toBe("finish");
    expect(antigravityRunTools(["sf"]).finishingTool).toBe("finish");
    expect(extractAntigravityMcpCall("call_mcp_tool", { ServerName: "sf", ToolName: "ping", Arguments: { a: 1 } })).toEqual({
      server: "sf",
      tool: "ping",
      args: { a: 1 },
    });
    expect(ANTIGRAVITY_HARNESS_OPTIONS.safeParse({ agent: "reviewer", disable_slash_commands: true }).success).toBe(true);
    expect(ANTIGRAVITY_HARNESS_OPTIONS.safeParse({ dangerouslySkipPermissions: true }).success).toBe(false);
    expect(ANTIGRAVITY_HARNESS_OPTIONS.safeParse({ unknown: 1 }).success).toBe(false);
    expect(antigravityPlanNotes({ mode: "api-key", settings: "none", injected: [] })).toContain(AntigravityPlanNote.WorkspaceCustomizationsLoad);
  });

  test("rejects traversal sessionIds in session-store path builders and operations", async () => {
    const home = await mkdtemp(join(tmpdir(), "agy-store-test-"));
    try {
      const sentinel = join(home, ".gemini", "antigravity-cli", "keep");
      await mkdir(sentinel, { recursive: true });
      await writeFile(join(sentinel, "marker.txt"), "safe", "utf8");

      const store = appendOnlyTranscriptStore();
      const badIds = ["", ".", "..", "../keep", "a/b", "a\\b", "bad\0id", "foo..bar"];
      for (const bad of badIds) {
        expect(isValidAntigravitySessionId(bad)).toBe(false);
        expect(() => antigravityConversationDbPath(home, bad)).toThrow(RangeError);
        expect(() => antigravityBrainDir(home, bad)).toThrow(RangeError);
        const hydrated = await hydrateAntigravitySession(store, "/work", home, bad);
        expect(!hydrated.ok && hydrated.failure.kind).toBe("invalid-config");
        const persisted = await persistAntigravitySession(store, "/work", home, bad, "u1");
        expect(!persisted.ok && persisted.failure.kind).toBe("invalid-config");
        await expect(removeAntigravityBrain(home, bad)).rejects.toThrow(RangeError);
      }

      expect((await stat(join(sentinel, "marker.txt"))).isFile()).toBe(true);
      expect(isValidAntigravitySessionId("conv-1")).toBe(true);
      expect(isValidAntigravitySessionId("00000000-0000-4000-8000-deadbeef0000")).toBe(true);
      expect(antigravityConversationDbPath(home, "conv-1")).toBe(join(home, ".gemini", "antigravity-cli", "conversations", "conv-1.db"));
      expect(antigravityBrainDir(home, "conv-1")).toBe(join(home, ".gemini", "antigravity-cli", "brain", "conv-1"));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("hook bridge handles handler rejections per event and closes keep-alive connections cleanly", async () => {
    const home = await mkdtemp(join(tmpdir(), "agy-bridge-test-"));
    const agent = new HttpAgent({ keepAlive: true });
    const bridge = await startAntigravityHookBridge({
      homeDir: home,
      tools: { builtins: "off", mcp: [], settings: "harness-default" },
      target: {
        get pipeline(): Pipeline {
          throw new Error("boom-pipeline");
        },
      },
      observer: {
        refused() {},
        ended() {},
        context() {},
        stopCheck() {
          throw new Error("boom-stop");
        },
      },
      onConfinementRefused() {
        throw new Error("boom-confinement");
      },
    });
    try {
      const tokenLine = (await readFile(join(home, ".gemini", "config", "hook.token"), "utf8")).trim();
      const token = tokenLine.slice(tokenLine.indexOf(":") + 1).trim();
      const post = (event: string, body: Record<string, unknown>): Promise<{ status: number; connection: string | undefined; json: Record<string, unknown> }> =>
        new Promise((resolve, reject) => {
          const payload = JSON.stringify(body);
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: bridge.port,
              path: `/?event=${encodeURIComponent(event)}`,
              method: "POST",
              agent,
              headers: {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload)),
                "x-agy-hook-token": token,
                connection: "keep-alive",
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () => {
                resolve({
                  status: res.statusCode ?? 0,
                  connection: res.headers.connection,
                  json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
                });
              });
            },
          );
          req.on("error", reject);
          req.end(payload);
        });

      const pre = await post("PreToolUse", { hookEventName: "PreToolUse", toolCall: { id: "c1", name: "run_command", args: {} } });
      expect(pre.status).toBe(200);
      expect(pre.connection).toBe("close");
      expect(pre.json).toEqual({ decision: "deny", reason: "hook-broken" });
      expect(bridge.brokenStop()).toBe(false);

      const postTool = await post("PostToolUse", { hookEventName: "PostToolUse", toolCall: { id: "c1", name: "run_command", args: {} } });
      expect(postTool.status).toBe(200);
      expect(postTool.connection).toBe("close");
      expect(postTool.json).toEqual({});
      expect(bridge.brokenStop()).toBe(false);

      const stop = await post("Stop", { hookEventName: "Stop" });
      expect(stop.status).toBe(200);
      expect(stop.connection).toBe("close");
      expect(stop.json).toEqual({});
      expect(bridge.brokenStop()).toBe(true);

      await bridge.close();
    } finally {
      agent.destroy();
      await rm(home, { recursive: true, force: true });
    }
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
  const TOOL_STATE_ERR = '{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":6,"state":"ERROR","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ServerName":"sf","ToolName":"ping","Arguments":{}},"error":{"type":"TOOL_ERROR","message":"denied"}}}}';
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

  test("parseAntigravityLine parses init, step_update, tool steps, ERROR state, and result", () => {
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
    expect(parseAntigravityLine(TOOL_STATE_ERR)).toEqual([
      { kind: "tool-call", id: "step-6", name: "ping", class: "other", target: null, args: {} },
      { kind: "tool-result", id: "step-6", result: null, error: "denied" },
    ]);
    expect(parseAntigravityLine(RESULT_OK).map((e) => e.kind)).toEqual(["session", "final", "output", "usage", "cost"]);
  });

  test("buildAntigravityAgentArgs honors binary path, model, effort, json-schema, disable_slash_commands, conversation, and auto-approve under hook bridge", () => {
    const args = buildAntigravityAgentArgs(
      baseAgentInput(
        {
          model: "gemini-4-neon-high",
          effort: "high",
          outputSchema: { type: "object" },
          resume: { sessionId: asSessionId("conv-prev")! },
          harnessOptions: { disable_slash_commands: true, agent: "reviewer" },
        },
        { tools: { builtins: "off", mcp: [], settings: "harness-default" } },
      ),
    );
    expect(args).toEqual([
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--no-server",
      "--settings", '{"modelProvider":"gemini"}',
      "--model", "gemini-4-neon-high",
      "--effort", "high",
      "--agent", "reviewer",
      "--disable-slash-commands",
      "--json-schema", '{"type":"object"}',
      "--conversation", "conv-prev",
      "--dangerously-skip-permissions",
    ]);

    const plain = buildAntigravityAgentArgs(baseAgentInput({}, { tools: { builtins: "harness-default", mcp: "harness-default", settings: "harness-default" } }));
    expect(plain).not.toContain("--dangerously-skip-permissions");

    const described = antigravityAgentEngine().describe(baseAgentInput({}, { binary: { path: "/opt/bin/agy", runtime: null } }));
    expect(described.ok && described.value.engine === "sdk" && described.value.entry).toBe("/opt/bin/agy");
  });

  test("agent engine streams live text-delta, unwrapped MCP tool, tool-end, usage, output, and redacts secrets", async () => {
    const child = new FakeChild();
    const spawnCalls: Array<{ program: string; args: readonly string[] }> = [];
    const spawn: AntigravitySpawnFn = (program, args) => {
      spawnCalls.push({ program, args });
      return child;
    };
    const engine = antigravityAgentEngine({ spawn });
    const run = engine.start(baseAgentInput({ store: appendOnlyTranscriptStore(), hooks: { pipeline: new Pipeline() } }));

    const collected: AgentEvent[] = [];
    const drain = (async () => {
      for await (const event of run.events) collected.push(event);
    })();

    child.stdout.emit("data", `${INIT}\n${DELTA_1}\n${DELTA_2}\n${TOOL_ACTIVE}\n${TOOL_DONE}\n${TOOL_ERR}\n${TOOL_ERR_STR}\n${TOOL_STATE_ERR}\n${RESULT_OK}\n`);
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
    expect(collected.filter((e) => e.kind === "tool" && e.id === "step-6")).toEqual([
      { kind: "tool", id: "step-6", name: "ping", class: "other", target: null, server: "sf" },
    ]);
    expect(collected.filter((e) => e.kind === "tool-end")).toEqual([
      { kind: "tool-end", id: "step-3", outcome: "done" },
      { kind: "tool-end", id: "step-4", outcome: "failed" },
      { kind: "tool-end", id: "step-5", outcome: "failed" },
      { kind: "tool-end", id: "step-6", outcome: "failed" },
    ]);
    expect(JSON.stringify(collected)).not.toContain("gem-secret");
  });

  test("agent engine enforces maxTurns deterministically", async () => {
    const child = new FakeChild(3131);
    const groupSignals: Array<[number, NodeJS.Signals]> = [];
    const engine = antigravityAgentEngine({
      spawn: () => child,
      platform: "linux",
      killGroup: (pgid, signal) => {
        groupSignals.push([pgid, signal]);
        return Promise.resolve(true);
      },
    });
    const run = engine.start(baseAgentInput({ maxTurns: 1 }));
    const drain = (async () => {
      for await (const _event of run.events) {
      }
    })();
    child.stdout.emit("data", '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":1,"output_tokens":1}}}\n');
    child.stdout.emit("data", '{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":1,"output_tokens":1}}}\n');
    child.emit("close", null, "SIGTERM");
    await drain;
    const ended = await run.done;
    expect(groupSignals).toEqual([[-3131, "SIGTERM"]]);
    expect(!ended.ok && ended.failure.kind).toBe("max-turns");
  });

  test("agent engine maps missing conversation to session-not-found for recovery", async () => {
    const child = new FakeChild();
    const engine = antigravityAgentEngine({ spawn: () => child });
    const run = engine.start(baseAgentInput({ resume: { sessionId: asSessionId("00000000-0000-4000-8000-deadbeef0000")! } }));
    const drain = (async () => {
      for await (const _event of run.events) {
      }
    })();
    child.stdout.emit("data", '{"event":"result","result":{"conversation_id":"00000000-0000-4000-8000-deadbeef0000","status":"ERROR","response":"","error":"conversation \\"00000000-0000-4000-8000-deadbeef0000\\" not found"}}\n');
    child.emit("close", 1, null);
    await drain;
    const ended = await run.done;
    expect(!ended.ok && ended.failure).toEqual({
      kind: "session-not-found",
      message: "the session to resume was not found",
      sessionId: "00000000-0000-4000-8000-deadbeef0000",
    });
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
