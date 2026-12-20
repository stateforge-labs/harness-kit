import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "@stateforge-labs/harness-hooks/opencode-plugin";
import { eventually, startServer, type RunningServer } from "./harness.ts";
import { EnvVar, setEnv } from "@stateforge-labs/harness-hooks";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

type Hook = (input: unknown) => Promise<void>;
const SECRET = "tok-plugin-never-log-me";
const PLUGIN_TIMEOUT_MS = "300";
const LATE_ANSWER_MS = 20_000;
const FAIL_OPEN_CEILING_MS = 12_000;

function fakeCtx() {
  const hooks = new Map<string, Hook>();
  const queue: Array<{ type: string; data: unknown }> = [];
  let wake: (() => void) | undefined;
  const area = (name: string) => ({ hook: (hookName: string, fn: Hook) => void hooks.set(`${name}.${hookName}`, fn) });
  const ctx = {
    tool: area("tool"),
    permission: area("permission"),
    session: area("session"),
    event: {
      async subscribe() {
        return {
          async *[Symbol.asyncIterator]() {
            for (;;) {
              while (queue.length) yield queue.shift()!;
              await new Promise<void>((r) => (wake = r));
            }
          },
        };
      },
    },
  };
  return { ctx, hooks, push: (type: string, data: unknown) => { queue.push({ type, data }); wake?.(); } };
}

let open: RunningServer;
const sandboxData = mkdtempSync(join(tmpdir(), "oc-plugin-"));
let guarded: RunningServer;
const restores: Array<() => void> = [];
beforeAll(async () => {
  restores.push(setEnv({ [EnvVar.XdgDataHome]: sandboxData, [EnvVar.ClientEnvFile]: join(sandboxData, "none.env") }));
  open = await startServer();
  guarded = await startServer({ [EnvVar.HookToken]: SECRET });
});
afterAll(async () => {
  await open.stop();
  await guarded.stop();
  while (restores.length) restores.pop()!();
});

const logLine = (srv: RunningServer, sessionId: string) =>
  eventually(async () => {
    const f = Bun.file(srv.logFile);
    const text = (await f.exists()) ? await f.text() : "";
    const line = text.split("\n").find((l) => l.includes(`"session_id":"${sessionId}"`));
    return line ? (JSON.parse(line) as Record<string, any>) : undefined;
  });

describe("e2e: the opencode plugin (fake ctx, real server)", () => {
  test("registers the hooks it forwards, and has an id", async () => {
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    expect(plugin.id).toBe("harness-hooks");
    expect([...hooks.keys()].sort()).toEqual([
      "permission.evaluate", "session.compaction", "session.context", "session.experimental.idle", "session.prompt", "tool.execute.after", "tool.execute.before",
    ]);
  });

  test("a hook call reaches the server as an opencode event with the envelope keys added", async () => {
    restores.push(setEnv({ [EnvVar.HookUrl]: open.base, [EnvVar.HookToken]: undefined }));
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    await hooks.get("tool.execute.before")!({ tool: "shell", sessionID: "plug-1", agent: "build", messageID: "m", id: "c", input: { command: "echo SECRET-CMD" } });
    const line = await logLine(open, "plug-1");
    expect(line).toMatchObject({ harness: "opencode", event: "tool.execute.before", session_id: "plug-1", tool_name: "shell", agent_type: "build", known: true, missing: [], wrong_type: [] });
    expect(JSON.stringify(line)).not.toContain("SECRET-CMD");
  });

  test("lifecycle events on the stream are forwarded, chatty ones are not", async () => {
    restores.push(setEnv({ [EnvVar.HookUrl]: open.base, [EnvVar.HookToken]: undefined }));
    const { ctx, push } = fakeCtx();
    await plugin.setup(ctx as never);
    push("session.text.delta", { sessionID: "plug-2-delta", delta: "hello" });
    push("session.execution.started", { sessionID: "plug-2" });
    expect((await logLine(open, "plug-2"))?.event).toBe("session.execution.started");
    await Bun.sleep(150);
    expect(await Bun.file(open.logFile).text()).not.toContain("plug-2-delta");
  });

  test("with a token the plugin sends it as a bearer, and never writes it to the log", async () => {
    restores.push(setEnv({ [EnvVar.HookUrl]: guarded.base, [EnvVar.HookToken]: SECRET }));
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    await hooks.get("session.prompt")!({ sessionID: "plug-3", messageID: "m", delivery: "steer", prompt: { text: "SECRET-PROMPT" } });
    const line = await logLine(guarded, "plug-3");
    expect(line?.event).toBe("session.prompt");
    expect(await Bun.file(guarded.logFile).text()).not.toContain(SECRET);
  });

  test("fails open: a wrong token, a dead server and a slow server never make a hook throw or hang", async () => {
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    restores.push(setEnv({ [EnvVar.HookUrl]: guarded.base, [EnvVar.HookToken]: "wrong" }));
    await hooks.get("session.experimental.idle")!({ sessionID: "plug-4", background: [] });
    expect(await Bun.file(guarded.logFile).text()).not.toContain("plug-4");

    restores.push(setEnv({ [EnvVar.HookUrl]: "http://127.0.0.1:1" }));
    await hooks.get("session.experimental.idle")!({ sessionID: "plug-5", background: [] });

    const slow = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        await Bun.sleep(LATE_ANSWER_MS);
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    });
    try {
      restores.push(setEnv({ [EnvVar.HookUrl]: `http://127.0.0.1:${slow.port}`, [EnvVar.PluginTimeoutMs]: PLUGIN_TIMEOUT_MS }));
      const t = performance.now();
      await hooks.get("session.experimental.idle")!({ sessionID: "plug-6", background: [] });
      expect(performance.now() - t).toBeLessThan(FAIL_OPEN_CEILING_MS);
    } finally {
      restores.push(setEnv({ [EnvVar.PluginTimeoutMs]: undefined }));
      await slow.stop(true);
    }
  });

  test("a context without an event stream or with a failing hook registration still sets up", async () => {
    const { ctx } = fakeCtx();
    const broken = { ...ctx, tool: { hook: () => { throw new Error("no such hook"); } }, event: { subscribe: async () => { throw new Error("no stream"); } } };
    await expect(plugin.setup(broken as never)).resolves.toBeUndefined();
  });
});

describe("e2e: the opencode plugin adds the rules to the system text (fake ctx, real server)", () => {
  type TextPart = { type: string; text: string };
  const contextEvent = (sessionID: string, system: TextPart[] = [{ type: "text", text: "SYSTEM-PROMPT" }]) => ({
    sessionID,
    agent: "build",
    model: { id: "beam-free", providerID: "opencode-go", variant: "default" },
    system,
    messages: [{ id: "m1", role: "user", content: [{ type: "text", text: `PROMPT ${SECRET}` }] }],
    options: { maxTokens: 100 },
    tools: { shell: { description: "run a command", input: {} } },
  });
  const linesFor = async (srv: RunningServer, sessionId: string) => {
    const f = Bun.file(srv.logFile);
    const text = (await f.exists()) ? await f.text() : "";
    return text.split("\n").filter((l) => l.includes(`"session_id":"${sessionId}"`));
  };

  test("a main session gets the delegation rules as a text part, posted once and without the prompt, system text or tools", async () => {
    restores.push(setEnv({ [EnvVar.HookUrl]: open.base, [EnvVar.HookToken]: undefined }));
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    const first = contextEvent("ctx-root");
    await hooks.get("session.context")!(first);
    expect(first.system).toHaveLength(2);
    expect(first.system[1]!.type).toBe("text");
    expect(first.system[1]!.text).toStartWith("Delegation rules");
    const second = contextEvent("ctx-root");
    await hooks.get("session.context")!(second);
    expect(second.system[1]!.text).toStartWith("Delegation rules");
    const line = await logLine(open, "ctx-root");
    expect(line?.event).toBe("session.context");
    expect(line?.is_child).toBe(false);
    expect(line?.keys).toEqual(["agent", "hook_event_name", "model", "sessionID", "session_id"]);
    expect(JSON.stringify(line)).not.toContain(SECRET);
    expect(await linesFor(open, "ctx-root")).toHaveLength(1);
  });

  test("a session whose session.created names a parent gets the subagent rules", async () => {
    restores.push(setEnv({ [EnvVar.HookUrl]: open.base, [EnvVar.HookToken]: undefined }));
    const { ctx, hooks, push } = fakeCtx();
    await plugin.setup(ctx as never);
    push("session.created", { sessionID: "ctx-child", parentID: "ctx-root" });
    const event = contextEvent("ctx-child");
    await hooks.get("session.context")!(event);
    expect(event.system[1]!.text).toStartWith("Subagent rules");
    expect((await logLine(open, "ctx-child"))?.is_child).toBe(true);
  });

  test("with the server down nothing is added and the hook does not throw", async () => {
    restores.push(setEnv({ [EnvVar.HookUrl]: "http://127.0.0.1:1", [EnvVar.HookToken]: undefined }));
    const { ctx, hooks } = fakeCtx();
    await plugin.setup(ctx as never);
    const event = contextEvent("ctx-down");
    await hooks.get("session.context")!(event);
    expect(event.system).toHaveLength(1);
  });
});
