// One run of the OpenCode agent engine through the runtime, with the real library, a counting MCP server and a model on 127.0.0.1.
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentEvent, AgentOptions, AgentStart } from "../../src/agent/types.ts";
import { HOOK_SUPPORT_UNKNOWN, HookPoint } from "../../src/agent/constants.ts";
import { AGENT_CELLS, CapabilityName, cell, Engine, supported } from "../../src/core/capability.ts";
import type { McpEndpoint } from "../../src/core/policy.ts";
import { secret } from "../../src/core/secret.ts";
import type { HarnessDriver } from "../../src/driver/port.ts";
import { openCodeSdkEngine } from "../../src/opencode/agent.ts";
import { OPENCODE_DRIVER } from "../../src/opencode/driver.ts";
import { createRuntime } from "../../src/runtime/index.ts";
import { messagesTextStream } from "../../src/testing/index.ts";
import { COUNT_TOOL, countingMcpServer } from "../../test/agent/integration/counting-mcp-server.ts";
import { recordingMessagesApi, type RecordedRequest } from "../../test/agent/integration/recording-messages-api.ts";

export const INSTALL_DIR = process.env["AGENT_TEST_OPENCODE_DIR"] ?? "";
export const NODE = process.env["AGENT_TEST_NODE"] ?? "";

export const CANARY = "canary-6b0e41";
export const KEY = `sk-ant-not-a-real-key-${CANARY}`;
export const GIVEN = "MEASURE_GIVEN";
export const SERVER = "counter";
export const TOOL = `mcp__${SERVER}__${COUNT_TOOL}`;
export const INSTRUCTIONS = "Answer.";
export const PROMPT = "Say done.";

const MEASURED = [...AGENT_CELLS, CapabilityName.BaseUrl, CapabilityName.McpNone, CapabilityName.StructuredOutput, CapabilityName.Ephemeral];

/** Every cell and hook point is opened for the measuring run only: the shipped driver opens them from what is written here. */
function measuringDriver(): HarnessDriver<"opencode"> {
  const capabilities = { ...OPENCODE_DRIVER.capabilities };
  for (const name of MEASURED) capabilities[name] = cell(capabilities[name][Engine.Cli], supported);
  const hooks = { ...HOOK_SUPPORT_UNKNOWN };
  for (const point of Object.values(HookPoint)) hooks[point] = supported;
  return { ...OPENCODE_DRIVER, capabilities, hooks };
}

export interface World {
  readonly root: string;
  readonly dirs: AgentOptions["dirs"];
}

export async function makeWorld(): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), "opencode-measure-"));
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  return { root, dirs };
}

/** The files under the world that hold `text`. */
export async function filesWith(world: World, text: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(world.root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath ?? dirname(world.root), entry.name);
    if ((await readFile(path, "latin1")).includes(text)) found.push(path);
  }
  return found;
}

export interface Setup {
  readonly world?: World;
  readonly scripts?: readonly (readonly unknown[])[];
  readonly server?: boolean;
  readonly allow?: readonly string[];
  readonly baseUrl?: string;
  readonly start?: Partial<AgentStart>;
  readonly during?: (cwd: string) => Promise<void>;
  readonly saw?: (event: AgentEvent) => void;
}

export interface Seen {
  readonly ok: boolean;
  readonly output: unknown;
  readonly failure: string | null;
  readonly events: readonly AgentEvent[];
  readonly requests: readonly RecordedRequest[];
  readonly calls: number;
  readonly asked: number;
}

export async function run(setup: Setup = {}): Promise<Seen> {
  const world = setup.world ?? (await makeWorld());
  const server = await countingMcpServer();
  const api = await recordingMessagesApi(setup.scripts ?? [messagesTextStream("done")], () => setup.during?.(world.dirs.cwd) ?? Promise.resolve());
  const endpoints: McpEndpoint[] = setup.server === false ? [] : [{ name: SERVER, url: server.url, bearer: null, allow: [...(setup.allow ?? [])] }];
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret(KEY), baseUrl: setup.baseUrl ?? api.baseUrl },
    dirs: world.dirs,
    tools: { builtins: "off", mcp: endpoints, settings: "none" },
    env: { kind: "closed", set: { PATH: "/usr/bin:/bin", [GIVEN]: CANARY } },
    binary: { path: NODE, runtime: "node" },
  };
  const runtime = createRuntime({ drivers: { opencode: measuringDriver() }, agentEngines: { opencode: openCodeSdkEngine({ installDir: INSTALL_DIR }) } });
  const agent = runtime.agent("opencode", options);
  if (!agent.ok) throw new Error(agent.failure.message);
  const started = agent.value.start({ instructions: INSTRUCTIONS, prompt: PROMPT, model: "claude-sonnet-4-6", maxTurns: 4, ...setup.start });
  const events: AgentEvent[] = [];
  for await (const event of started.events) {
    events.push(event);
    setup.saw?.(event);
  }
  const result = await started.settled;
  const seen = { ok: result.ok, output: result.ok ? result.value.output : null, failure: result.ok ? null : result.failure.kind, events, requests: api.requests, calls: server.calls(), asked: server.methods.length };
  await runtime.close();
  await api.close();
  await server.close();
  if (setup.world === undefined) await rm(world.root, { recursive: true, force: true });
  return seen;
}
