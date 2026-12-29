import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kind, Pipeline } from "@stateforge-labs/harness-hooks";
import { antigravityAgentEngine } from "../../src/antigravity/engines/agent.ts";
import { ANTIGRAVITY_BINARY, ANTIGRAVITY_VERSION } from "../../src/antigravity/id.ts";
import { antigravityConversationDbPath, removeAntigravityBrain } from "../../src/antigravity/session-store.ts";
import type { AgentEvent, AgentOptions, AgentStart, TranscriptStore } from "../../src/agent/types.ts";
import { appendOnlyTranscriptStore } from "../../src/testing/fake-transcript-store.ts";
import { secret } from "../../src/core/secret.ts";
import { asSessionId } from "../../src/core/session.ts";
import type { Measurement } from "../../src/core/measurement.ts";
import type { ToolPolicy } from "../../src/core/policy.ts";
import { nodeClock } from "../../src/driver/node-defaults.ts";
import { BEARER_SLOT } from "../../src/agent/constants.ts";

const DATE = "2026-12-29";
const REF_BASE = "scripts/measure/antigravity-cases.ts";
const AGY_PATH = "/home/coder/.local/bin/agy";

interface World {
  readonly root: string;
  readonly home: string;
  readonly work: string;
  readonly tmp: string;
  readonly geminiPort: number;
  readonly mcpPort: number;
  readonly geminiBodies: string[];
  readonly mcpCalls: Array<{ readonly auth: string | null; readonly name: string }>;
  setResponder(fn: (turn: number, body: string) => Record<string, unknown>): void;
  close(): void;
}

async function createWorld(): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "agy-measure-suite-"));
  const home = join(root, "home");
  const work = join(root, "work");
  const tmp = join(root, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(tmp, { recursive: true });

  const geminiBodies: string[] = [];
  const mcpCalls: Array<{ readonly auth: string | null; readonly name: string }> = [];
  let turn = 0;
  let responder: (t: number, body: string) => Record<string, unknown> = () => ({
    candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
  });

  const geminiServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.text();
      geminiBodies.push(body);
      turn += 1;
      const payload = responder(turn, body);
      return new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });

  const mcpServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const msg = JSON.parse(await req.text()) as { method: string; id?: unknown; params?: { name?: string } };
      if (msg.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "sf", version: "1.0.0" } },
        });
      }
      if (msg.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (msg.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              { name: "allowed_ping", description: "ok", inputSchema: { type: "object", properties: {} } },
              { name: "denied_ping", description: "no", inputSchema: { type: "object", properties: {} } },
            ],
          },
        });
      }
      if (msg.method === "tools/call") {
        mcpCalls.push({ auth: req.headers.get("authorization"), name: msg.params?.name ?? "" });
        return Response.json({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "pong" }] } });
      }
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: {} });
    },
  });

  return {
    root,
    home,
    work,
    tmp,
    geminiPort: geminiServer.port ?? 0,
    mcpPort: mcpServer.port ?? 0,
    geminiBodies,
    mcpCalls,
    setResponder(fn) {
      turn = 0;
      responder = fn;
    },
    close() {
      geminiServer.stop(true);
      mcpServer.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

interface RunResult {
  readonly events: readonly AgentEvent[];
  readonly end: Awaited<ReturnType<ReturnType<typeof antigravityAgentEngine>["start"]>["done"]>;
}

async function runEngine(
  world: World,
  spec: {
    readonly home?: string;
    readonly tools?: ToolPolicy;
    readonly start?: Partial<AgentStart>;
    readonly envExtra?: Record<string, string>;
    readonly store?: TranscriptStore;
    readonly resumeId?: string;
    readonly hooks?: Pipeline;
  } = {},
): Promise<RunResult> {
  const home = spec.home ?? world.home;
  const tools: ToolPolicy = spec.tools ?? { builtins: "off", mcp: [], settings: "harness-default" };
  const apiKey = "AIzaMEASURE";
  const bearer = "MEASURE_MCP_BEARER";
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret(apiKey), baseUrl: `http://127.0.0.1:${world.geminiPort}` },
    dirs: { cwd: world.work, home, configDir: join(home, ".gemini"), tmpDir: world.tmp },
    tools,
    env: { kind: "closed", set: { PATH: "/usr/local/bin:/usr/bin:/bin" }, quiet: true },
    binary: { path: AGY_PATH, runtime: null },
  };
  const env: Record<string, string> = {
    HOME: home,
    TMPDIR: world.tmp,
    PATH: "/usr/local/bin:/usr/bin:/bin",
    GEMINI_API_KEY: apiKey,
    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${world.geminiPort}`,
    ...(tools.mcp !== "harness-default" && tools.mcp.length > 0 ? { [`${BEARER_SLOT}0`]: bearer } : {}),
    ...(spec.envExtra ?? {}),
  };
  const start: AgentStart = {
    instructions: "SYS",
    prompt: "hello",
    maxTurns: 5,
    ...(spec.store === undefined ? {} : { store: spec.store }),
    ...(spec.resumeId === undefined ? {} : { resume: { sessionId: asSessionId(spec.resumeId)! } }),
    ...(spec.hooks === undefined ? {} : { hooks: { pipeline: spec.hooks } }),
    ...(spec.start ?? {}),
  };
  const engine = antigravityAgentEngine({ binary: ANTIGRAVITY_BINARY });
  const run = engine.start({
    options,
    start,
    env,
    secrets: [apiKey, bearer],
    confinement: [],
    runId: `m-${Math.random().toString(16).slice(2)}`,
    signal: new AbortController().signal,
    clock: nodeClock,
    redact: (s) => s.replaceAll(apiKey, "[REDACTED]").replaceAll(bearer, "[REDACTED]"),
  });
  const events: AgentEvent[] = [];
  for await (const event of run.events) {
    events.push(event);
  }
  const end = await run.done;
  return { events, end };
}

function row(cell: string, passed: boolean, words?: readonly string[]): Measurement {
  return {
    cell,
    version: ANTIGRAVITY_VERSION,
    program: ANTIGRAVITY_VERSION,
    date: DATE,
    ref: `${REF_BASE}#${cell}`,
    result: passed ? "passed" : "failed",
    ...(words === undefined ? {} : { words }),
  };
}

export async function runAntigravityMeasurements(): Promise<readonly Measurement[]> {
  const results: Measurement[] = [];
  const world = await createWorld();
  try {
    const basic = await runEngine(world);
    results.push(row("closed-env", basic.end.ok));
    results.push(row("base-url", basic.end.ok && world.geminiBodies.length > 0));
    results.push(row("text-delta", basic.events.some((e) => e.kind === "text-delta")));
    results.push(row("per-turn-usage", basic.end.ok && basic.events.some((e) => e.kind === "usage")));

    const sentinel = join(world.work, "builtin-should-not-exist");
    world.setResponder((t) =>
      t === 1
        ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "run_command", args: { CommandLine: `touch ${sentinel}`, WaitMsBeforeAsync: 1000, toolSummary: "t" } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } }
        : { candidates: [{ content: { role: "model", parts: [{ text: "after-deny" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } },
    );
    const builtinsOff = await runEngine(world, { tools: { builtins: "off", mcp: [], settings: "harness-default" } });
    results.push(row("builtin-tools-off", builtinsOff.end.ok && !existsSync(sentinel) && builtinsOff.events.some((e) => e.kind === "refused" && e.reason === "builtin-tools-off")));
    results.push(row("tool-end", builtinsOff.events.some((e) => e.kind === "tool-end")));

    world.setResponder((t) =>
      t === 1
        ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "call_mcp_tool", args: { ServerName: "sf", ToolName: "allowed_ping", Arguments: {} } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } }
        : { candidates: [{ content: { role: "model", parts: [{ text: "after-mcp-none" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } },
    );
    const mcpNone = await runEngine(world, { tools: { builtins: "off", mcp: [], settings: "harness-default" } });
    const mcpNoneBlocked =
      mcpNone.events.some((e) => e.kind === "refused" && e.reason === "mcp-disabled") ||
      mcpNone.events.some((e) => e.kind === "tool-end" && e.outcome === "failed");
    results.push(row("mcp-none", mcpNone.end.ok && world.mcpCalls.length === 0 && mcpNoneBlocked));

    world.setResponder((t) =>
      t === 1
        ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "call_mcp_tool", args: { ServerName: "sf", ToolName: "allowed_ping", Arguments: {} } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } }
        : t === 2
          ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "call_mcp_tool", args: { ServerName: "sf", ToolName: "denied_ping", Arguments: {} } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } }
          : { candidates: [{ content: { role: "model", parts: [{ text: "allowlist-ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } },
    );
    const mcpAllow = await runEngine(world, {
      tools: { builtins: "off", mcp: [{ name: "sf", url: `http://127.0.0.1:${world.mcpPort}/mcp`, bearer: secret("MEASURE_MCP_BEARER"), allow: ["allowed_ping"] }], settings: "harness-default" },
    });
    const allowedCalled = world.mcpCalls.some((c) => c.name === "allowed_ping" && c.auth === "Bearer MEASURE_MCP_BEARER");
    const deniedBlocked = !world.mcpCalls.some((c) => c.name === "denied_ping") && mcpAllow.events.some((e) => e.kind === "refused" && e.tool === "denied_ping");
    results.push(row("mcp-allowlist", mcpAllow.end.ok && allowedCalled && deniedBlocked));
    results.push(row("unknown-tool-detection", deniedBlocked));

    writeFileSync(join(world.work, "GEMINI.md"), "WS_LEAK_CHECK");
    world.geminiBodies.length = 0;
    world.setResponder(() => ({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } }));
    await runEngine(world);
    const wsBlocked = !world.geminiBodies.some((b) => b.includes("WS_LEAK_CHECK"));
    rmSync(join(world.work, "GEMINI.md"), { force: true });
    results.push(row("settings-sources", wsBlocked));

    world.setResponder((t) =>
      t === 1
        ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "finish", args: { ans: "yes" } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } }
        : { candidates: [{ content: { role: "model", parts: [{ text: '{"ans":"yes"}' }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } },
    );
    const structured = await runEngine(world, { start: { outputSchema: { type: "object", properties: { ans: { type: "string" } }, required: ["ans"] } } });
    results.push(row("structured-output", structured.end.ok && structured.events.some((e) => e.kind === "output")));

    const store = appendOnlyTranscriptStore();
    world.setResponder(() => ({ candidates: [{ content: { role: "model", parts: [{ text: "store-seed-reply" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } }));
    const seeded = await runEngine(world, { store });
    const seedSession = seeded.end.ok ? seeded.end.value.output.sessionId : null;
    let storePassed = false;
    let resumePassed = false;
    if (seedSession !== null) {
      const resumedSame = await runEngine(world, { resumeId: seedSession });
      resumePassed = resumedSame.end.ok && world.geminiBodies.at(-1)?.includes("store-seed-reply") === true;
      const freshHome = join(world.root, "fresh-home");
      mkdirSync(freshHome, { recursive: true });
      world.geminiBodies.length = 0;
      const resumedStore = await runEngine(world, { home: freshHome, store, resumeId: seedSession });
      storePassed = resumedStore.end.ok && world.geminiBodies.some((b) => b.includes("store-seed-reply"));
    }
    results.push(row("resume", resumePassed));
    results.push(row("session-store", storePassed));

    let ephPassed = false;
    if (seedSession !== null) {
      const clean = Bun.spawnSync([AGY_PATH, "conversations", "clean", "--yes", seedSession], {
        env: { HOME: world.home, TMPDIR: world.tmp, PATH: "/usr/local/bin:/usr/bin:/bin" },
        cwd: world.work,
      });
      await removeAntigravityBrain(world.home, seedSession);
      ephPassed = clean.exitCode === 0 && !existsSync(antigravityConversationDbPath(world.home, seedSession));
    }
    results.push(row("ephemeral", ephPassed));

    const seenKinds = new Set<string>();
    let preToolDenied = false;
    let stopContinued = false;
    const pipe = new Pipeline().use(async (ctx, next) => {
      seenKinds.add(ctx.event.kind);
      if (ctx.event.kind === Kind.SessionStart) return { context: "HOOK_SS" };
      if (ctx.event.kind === Kind.PromptSubmit) return { context: "HOOK_PS" };
      if (ctx.event.kind === Kind.PreTool) {
        preToolDenied = true;
        return { deny: { reason: "hook-deny" } };
      }
      if (ctx.event.kind === Kind.Stop && !stopContinued) {
        stopContinued = true;
        return { continue: { reason: "HOOK_STOP_CONT" } };
      }
      return next();
    });
    let hTurn = 0;
    world.geminiBodies.length = 0;
    world.setResponder((t) => {
      hTurn = t;
      if (t === 1) {
        return { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "run_command", args: { CommandLine: "echo hi", WaitMsBeforeAsync: 1000, toolSummary: "x" } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } };
      }
      return { candidates: [{ content: { role: "model", parts: [{ text: `h-${hTurn}` }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } };
    });
    await runEngine(world, { tools: { builtins: "harness-default", mcp: "harness-default", settings: "harness-default" }, hooks: pipe });
    results.push(row("session-start", seenKinds.has(Kind.SessionStart) && world.geminiBodies.some((b) => b.includes("HOOK_SS"))));
    results.push(row("prompt-submit", seenKinds.has(Kind.PromptSubmit) && world.geminiBodies.some((b) => b.includes("HOOK_PS"))));
    results.push(row("pre-tool", seenKinds.has(Kind.PreTool) && preToolDenied));
    results.push(row("stop", seenKinds.has(Kind.Stop) && stopContinued && world.geminiBodies.some((b) => b.includes("HOOK_STOP_CONT"))));

    const postSeen = new Set<string>();
    const postPipe = new Pipeline().use(async (ctx, next) => {
      postSeen.add(ctx.event.kind);
      return next();
    });
    world.setResponder((t) =>
      t === 1
        ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "call_mcp_tool", args: { ServerName: "sf", ToolName: "allowed_ping", Arguments: {} } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } }
        : { candidates: [{ content: { role: "model", parts: [{ text: "post-ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } },
    );
    await runEngine(world, {
      tools: { builtins: "off", mcp: [{ name: "sf", url: `http://127.0.0.1:${world.mcpPort}/mcp`, bearer: secret("MEASURE_MCP_BEARER"), allow: ["allowed_ping"] }], settings: "harness-default" },
      hooks: postPipe,
    });
    results.push(row("post-tool", postSeen.has(Kind.PostTool)));

    const words: string[] = [];
    for (const candidate of ["none", "low", "medium", "high", "xhigh", "max"] as const) {
      world.setResponder(() => ({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } }));
      const eff = await runEngine(world, { start: { effort: { native: candidate } } });
      if (eff.end.ok) {
        words.push(candidate);
      }
    }
    results.push(row("effort", words.length > 0, words));
  } finally {
    world.close();
  }
  return results;
}
