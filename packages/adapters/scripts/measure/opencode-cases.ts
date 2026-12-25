// One case for each measured cell of the OpenCode agent engine. A case passes only when its control shows that it could have failed.
import { mkdir, mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentOptions } from "../../src/agent/types.ts";
import { secret } from "../../src/core/secret.ts";
import { openCodeSdkEngine } from "../../src/opencode/agent.ts";
import { createRuntime } from "../../src/runtime/index.ts";
import type { HarnessDriver } from "../../src/driver/port.ts";
import { OPENCODE_DRIVER } from "../../src/opencode/driver.ts";
import { CapabilityName, cell, Engine, supported } from "../../src/core/capability.ts";
import { messagesTextStream } from "../../src/testing/index.ts";
import { recordingMessagesApi } from "../../test/agent/integration/recording-messages-api.ts";

/** What a case saw: each entry is one thing that must hold, by name. */
export type Checks = Readonly<Record<string, boolean>>;
export type Case = () => Promise<Checks>;

export const INSTALL_DIR = process.env["AGENT_TEST_OPENCODE_DIR"] ?? "";
export const NODE = process.env["AGENT_TEST_NODE"] ?? "";

const PARENT_ONLY = "MEASURE_PARENT_ONLY";
const GIVEN = "MEASURE_GIVEN";
const CANARY = "canary-6b0e41";
const KEY = `sk-ant-not-a-real-key-${CANARY}`;

/** The cells under measurement are opened for the measuring run only: the shipped driver opens them from what is written here. */
const measuring: HarnessDriver<"opencode"> = {
  ...OPENCODE_DRIVER,
  capabilities: {
    ...OPENCODE_DRIVER.capabilities,
    [CapabilityName.ClosedEnv]: cell(OPENCODE_DRIVER.capabilities[CapabilityName.ClosedEnv][Engine.Cli], supported),
    [CapabilityName.BaseUrl]: cell(OPENCODE_DRIVER.capabilities[CapabilityName.BaseUrl][Engine.Cli], supported),
  },
};

async function environmentsIn(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const pid of (await readdir("/proc")).filter((name) => Number.isInteger(Number(name)))) {
    const cwd = await readlink(`/proc/${pid}/cwd`).then(
      (path) => path,
      () => "",
    );
    if (cwd === directory) found.push(await readFile(`/proc/${pid}/environ`, "utf8").then((text) => text, () => ""));
  }
  return found;
}

/** One run through the runtime; `during` looks at the run while the model request waits for its answer. */
async function run(baseUrl: string | null, during: (cwd: string) => Promise<void> = () => Promise.resolve()) {
  const root = await mkdtemp(join(tmpdir(), "opencode-measure-"));
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  const api = await recordingMessagesApi([messagesTextStream("done")], () => during(dirs.cwd));
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret(KEY), baseUrl: baseUrl ?? api.baseUrl },
    dirs,
    tools: { builtins: "off", mcp: [], settings: "none" },
    env: { kind: "closed", set: { PATH: "/usr/bin:/bin", [GIVEN]: CANARY } },
    binary: { path: NODE, runtime: "node" },
  };
  await using runtime = createRuntime({ drivers: { opencode: measuring }, agentEngines: { opencode: openCodeSdkEngine({ installDir: INSTALL_DIR }) } });
  const agent = runtime.agent("opencode", options);
  if (!agent.ok) throw new Error(agent.failure.message);
  const result = await agent.value.start({ instructions: "Answer.", prompt: "Say done.", model: "claude-sonnet-4-6", maxTurns: 1 }).settled;
  await api.close();
  await rm(root, { recursive: true, force: true });
  return { ok: result.ok, requests: api.requests };
}

async function closedEnvironment(): Promise<Checks> {
  process.env[PARENT_ONLY] = CANARY;
  let seen: string[] = [];
  const ran = await run(null, async (cwd) => {
    seen = await environmentsIn(cwd);
  });
  delete process.env[PARENT_ONLY];
  return {
    ran: ran.ok,
    "the child was looked at": seen.length > 0,
    "a variable of the run is there (control)": seen.every((env) => env.includes(`${GIVEN}=${CANARY}`)),
    "a variable of the parent alone is not": seen.every((env) => !env.includes(PARENT_ONLY)),
    "the key is in no environment": seen.every((env) => !env.includes(KEY)),
  };
}

async function baseUrl(): Promise<Checks> {
  const planted = await recordingMessagesApi([messagesTextStream("done")]);
  process.env["ANTHROPIC_BASE_URL"] = planted.baseUrl;
  const ran = await run(null);
  delete process.env["ANTHROPIC_BASE_URL"];
  const elsewhere = await run(planted.baseUrl);
  await planted.close();
  return {
    ran: ran.ok && elsewhere.ok,
    "the call arrives at the given base URL with the key": ran.requests.length === 1 && ran.requests[0]?.key === KEY,
    "an ambient base URL gets nothing": planted.requests.length === 1,
    "a run that is given that URL does reach it (control)": planted.requests[0]?.key === KEY && elsewhere.requests.length === 0,
  };
}

export const OPENCODE_CASES: Readonly<Record<string, Case>> = {
  [CapabilityName.ClosedEnv]: closedEnvironment,
  [CapabilityName.BaseUrl]: baseUrl,
};
