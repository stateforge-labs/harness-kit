// What a measurement case runs in: a throwaway directory tree, the real program, a made-up key and a model on 127.0.0.1.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { AgentDirs, AgentEvent, AgentOptions, AgentStart } from "../../src/agent/types.ts";
import { AGENT_CELLS, CapabilityName, cell, supported, type Capabilities } from "../../src/core/capability.ts";
import { secret } from "../../src/core/secret.ts";
import { builtinDrivers } from "../../src/drivers.ts";
import { createRuntime } from "../../src/runtime/index.ts";
import { PROGRAM } from "../../test/agent/integration/program.ts";

export const KEY = `sk-ant-${randomUUID()}`;
const NO_PROXY_TARGET = "http://127.0.0.1:9";
const RUN_TIMEOUT_MS = 60_000;
export const COUNT_ONCE = { instructions: "You count.", prompt: "Count once.", maxTurns: 6 } as const;

export function program(): string {
  if (PROGRAM === null) throw new Error("no Claude Code program: set AGENT_TEST_CLAUDE_BINARY");
  return PROGRAM;
}

export interface World {
  readonly root: string;
  readonly dirs: AgentDirs;
}

export async function makeWorld(root?: string): Promise<World> {
  const at = root ?? (await mkdtemp(join(tmpdir(), "measure-")));
  const own = await mkdtemp(join(at, "w-"));
  const dirs = { cwd: join(at, "cwd"), home: join(own, "home"), configDir: join(own, "config"), tmpDir: join(own, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
  return { root: at, dirs };
}

/** Runs the work in a fresh world and removes the world afterwards. */
export async function inWorld<T>(work: (world: World) => Promise<T>): Promise<T> {
  const world = await makeWorld();
  try {
    return await work(world);
  } finally {
    await rm(world.root, { recursive: true, force: true });
  }
}

function closedEnv(extra: Readonly<Record<string, string>>): Record<string, string> {
  return { PATH: "/usr/bin:/bin", HTTP_PROXY: NO_PROXY_TARGET, HTTPS_PROXY: NO_PROXY_TARGET, NO_PROXY: "127.0.0.1", ...extra };
}

export function optionsFor(world: World, baseUrl: string, over: Partial<AgentOptions> = {}, extraEnv: Readonly<Record<string, string>> = {}): AgentOptions {
  return {
    credential: { mode: "api-key", key: secret(KEY), baseUrl },
    dirs: world.dirs,
    tools: { builtins: "off", mcp: [], settings: "none" },
    env: { kind: "closed", set: closedEnv(extraEnv), quiet: true },
    binary: { path: program(), runtime: null },
    timeoutMs: RUN_TIMEOUT_MS,
    ...over,
  };
}

/** The Claude driver with every cell of the agent engine open, so a measurement does not depend on an earlier one. */
function openDriver() {
  const driver = builtinDrivers().claude;
  const open = (name: CapabilityName) => cell(driver.capabilities[name].cli, supported);
  const names: readonly CapabilityName[] = [...AGENT_CELLS, CapabilityName.BaseUrl, CapabilityName.McpNone];
  const capabilities = { ...driver.capabilities, ...Object.fromEntries(names.map((name) => [name, open(name)])) } as Capabilities;
  return { ...driver, capabilities, hooks: driver.hooks === undefined ? undefined : Object.fromEntries(Object.keys(driver.hooks).map((point) => [point, supported])) } as typeof driver;
}

export async function runAgent(options: AgentOptions, start: AgentStart, saw: (event: AgentEvent) => void = () => {}) {
  await using runtime = createRuntime({ drivers: { ...builtinDrivers(), claude: openDriver() } });
  const agent = runtime.agent("claude", options);
  if (!agent.ok) throw new Error(agent.failure.message);
  const started = agent.value.start(start);
  const events: AgentEvent[] = [];
  for await (const event of started.events) {
    events.push(event);
    saw(event);
  }
  const result = await started.settled;
  if (!result.ok) return { events, result, output: null, failure: result.failure };
  return { events, result, output: result.value, failure: null };
}

export interface Guards {
  readonly strictMcpConfig: boolean;
  readonly settingSources: readonly ("user" | "project" | "local")[];
}

/** The same program with a guard of the library left out, to prove that what a case plants is really there to be found. */
export async function runUnguarded(world: World, baseUrl: string, guards: Guards): Promise<void> {
  const env = { ...closedEnv({}), HOME: world.dirs.home, CLAUDE_CONFIG_DIR: world.dirs.configDir, TMPDIR: world.dirs.tmpDir, ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: baseUrl, DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  const options = { maxTurns: 2, systemPrompt: COUNT_ONCE.instructions, cwd: world.dirs.cwd, pathToClaudeCodeExecutable: program(), env, strictMcpConfig: guards.strictMcpConfig, settingSources: [...guards.settingSources] };
  for await (const message of query({ prompt: COUNT_ONCE.prompt, options })) void message;
}
