// One run of the engine with the real library and a stand-in model, in directories of its own.
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentStart } from "../../../src/agent/types.ts";
import type { McpEndpoint } from "../../../src/core/policy.ts";
import { openCodeSdkEngine } from "../../../src/opencode/engines/sdk/engine.ts";
import { messagesTextStream } from "../../../src/testing/index.ts";
import { collected, KEY, runInput } from "../../opencode/sdk/run-input.ts";
import { NODE_PROGRAM, OPENCODE_DIR } from "./opencode-program.ts";
import { recordingMessagesApi } from "./recording-messages-api.ts";

const roots: string[] = [];

const realClock = {
  now: () => Date.now(),
  after(ms: number, fn: () => void) {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

export interface Setup {
  readonly scripts?: readonly (readonly unknown[])[];
  readonly asked?: () => Promise<void>;
  readonly mcp?: readonly McpEndpoint[];
  readonly env?: Readonly<Record<string, string>>;
  readonly secrets?: readonly string[];
  readonly start?: Partial<AgentStart>;
  /** A model of the test's own, in place of the stand-in that plays `scripts`. */
  readonly baseUrl?: string;
}

export async function started(setup: Setup = {}) {
  const root = await mkdtemp(join(tmpdir(), "opencode-engine-"));
  roots.push(root);
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  const api = await recordingMessagesApi(setup.scripts ?? [messagesTextStream("done")], setup.asked);
  const credential = { mode: "api-key" as const, key: runInput().options.credential.key, baseUrl: setup.baseUrl ?? api.baseUrl };
  const tools = { builtins: "off" as const, mcp: setup.mcp ?? [], settings: "none" as const };
  const input = runInput({ options: { dirs, binary: { path: NODE_PROGRAM, runtime: "node" }, credential, tools }, start: setup.start ?? {} });
  const env = { HOME: dirs.home, TMPDIR: dirs.tmpDir, ANTHROPIC_API_KEY: KEY, ...setup.env };
  const run = openCodeSdkEngine({ installDir: OPENCODE_DIR ?? "" }).start({ ...input, env, secrets: [KEY, ...(setup.secrets ?? [])], clock: realClock });
  const filesInHome = async (): Promise<string[]> => (await readdir(dirs.home, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
  return { api, run, events: collected(run.events), filesInHome };
}

export const removeRuns = (): Promise<unknown> => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
