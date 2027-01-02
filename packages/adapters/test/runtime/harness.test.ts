import { expect, test } from "bun:test";
import { createRuntime, type HarnessClient, type HarnessRequest } from "../../src/runtime/index.ts";
import { interactiveArgv } from "../../src/harness.ts";
import { fakeDriver } from "../support/fake-driver.ts";

function args(client: HarnessClient, request: HarnessRequest): readonly string[] {
  const planned = client.plan(request);
  if (!planned.ok) throw new Error(JSON.stringify(planned.failure));
  return planned.value.argv;
}

test("discovery, aliases and every declared operation use the registered driver without a spawn", async () => {
  await using runtime = createRuntime({ source: {} });
  expect(runtime.harness("constructor")).toBeNull();
  expect(runtime.harness("claude-agent-sdk")).toBe(runtime.harness("claude"));
  expect(runtime.harness("claude")!.tool("Read", { file_path: "example.ts" })).toMatchObject({ name: "read_file", target: "example.ts" });
  expect(runtime.harness("codex")!.tool("not_known").name).toBeNull();
  expect(runtime.harness("agy")).toBe(runtime.harness("antigravity"));
  const catalog = runtime.listHarnesses();
  expect(catalog.map(row => row.id).sort()).toEqual(["antigravity", "claude", "codex", "opencode"]);
  const task = "--help 'x' $(false)\nnext";
  for (const descriptor of catalog) {
    const client = runtime.harness(descriptor.id)!;
    expect(client.descriptor).toBe(descriptor);
    expect(client.capabilities).toBe(runtime.capabilities(descriptor.id)!);
    expect(client.promptLimit()).toBe(runtime.promptLimit(descriptor.id));
    expect(args(client, { action: "start", task })).toEqual(interactiveArgv(descriptor.id, task));
    for (const { action, scope, format } of descriptor.operations) {
      const request = action === "resume" || action === "fork" ? { action, session: "latest" } as const : { action };
      expect(client.supports(action)).toBeTrue();
      expect(client.plan(request)).toMatchObject({ ok: true, value: { action, scope, format } });
      expect(args(client, request)[0]).toBe(descriptor.binary);
    }
  }
  await using custom = createRuntime({ drivers: { fake: fakeDriver() }, source: {} });
  expect(custom.listHarnesses()).toMatchObject([{ id: "fake", operations: [] }]);
  expect(custom.harness("fake")!.supports("start")).toBeFalse();
  expect(custom.harness("codex")).toBeNull();
});

test("selectors and first tasks stay positional, even with spaces and leading dashes", async () => {
  await using runtime = createRuntime({ source: {} });
  const session = { id: "123" };
  const task = "--version";
  const fork = { action: "fork", session, task } as const;
  expect(args(runtime.harness("claude")!, { ...fork, effort: "high", model: "opus" }))
    .toEqual(["claude", "--model", "opus", "--effort", "high", "--resume=123", "--fork-session", "--", task]);
  expect(args(runtime.harness("codex")!, { ...fork, profile: "dev", effort: "high" }))
    .toEqual(["codex", "fork", "--no-daemon", "--profile", "dev", "-c", 'model_reasoning_effort="high"', "--", "123", task]);
  expect(args(runtime.harness("codex")!, { action: "resume", session: "latest", task }))
    .toEqual(["codex", "resume", "--no-daemon", "--last", "--", task]);
  expect(args(runtime.harness("opencode")!, { ...fork, session: "latest", agent: "review" }))
    .toEqual(["opencode", "--agent", "review", "--continue", "--fork", "--prompt=--version"]);
  expect(args(runtime.harness("antigravity")!, { action: "resume", session, task, project: "Two words", mode: "plan" }))
    .toEqual(["agy", "--project", "Two words", "--mode", "plan", "--conversation=123", "--prompt-interactive=--version"]);
});

test("interactive objectives use only the driver's native behaviors and never turn into controls", async () => {
  const runtime = createRuntime({ source: {} });
  const agy = runtime.harness("agy")!;
  const claude = runtime.harness("claude")!;
  const codex = runtime.harness("codex")!;
  const opencode = runtime.harness("opencode")!;
  expect(agy.descriptor.behaviors).toEqual(["goal", "swarm"]);
  expect(claude.descriptor.behaviors).toEqual(["goal", "ultracode"]);
  expect(codex.descriptor.behaviors).toEqual(["goal"]);
  expect(opencode.descriptor.behaviors).toEqual([]);
  for (const client of [agy, claude, codex]) {
    expect(client.planPrompt("goal", " Verify Δ ")).toEqual({ ok: true, value: "/goal Verify Δ" });
    for (const task of ["", "\rStop", "a\n/b", "go\u001b", "a\u2028b", " /goal again", "ultracode: task"]) {
      expect(client.planPrompt("goal", task).ok).toBe(false);
    }
  }
  expect(agy.planPrompt("swarm", "Review changes")).toMatchObject({ value: "/swarm Review changes" });
  expect(claude.planPrompt("ultracode", "Plan")).toMatchObject({ value: "ultracode: Plan" });
  expect(agy.planPrompt("swarm", "BOARD").ok).toBe(false);
  expect(claude.planPrompt("goal", " Clear ").ok).toBe(false);
  expect(codex.planPrompt("goal", "pause").ok).toBe(false);
  expect(opencode.planPrompt("goal", "Plan")).toMatchObject({ failure: { kind: "unsupported" } });
  expect(agy.planPrompt("constructor" as "goal", "Plan").ok).toBe(false);
  await runtime[Symbol.asyncDispose]();
  expect(agy.planPrompt("goal", "Plan")).toMatchObject({ failure: { kind: "closed" } });
});

test("the response scope distinguishes saved history, active processes and bundled models", async () => {
  await using runtime = createRuntime({ source: {} });
  const list = { action: "listSessions", limit: 5 } as const;
  expect(args(runtime.harness("opencode")!, list)).toEqual(["opencode", "session", "list", "--format", "json", "--max-count", "5"]);
  expect(args(runtime.harness("antigravity")!, list)).toEqual(["agy", "conversations", "list", "--limit", "5"]);
  expect(runtime.harness("claude")!.plan({ action: "listSessions" })).toMatchObject({ value: { scope: "active", argv: ["claude", "agents", "--json"] } });
  expect(runtime.harness("codex")!.plan({ action: "listModels" })).toMatchObject({ value: { scope: "bundled", argv: ["codex", "debug", "models", "--bundled"] } });
});

test("invalid, unsupported and closed requests never reach a host, uncertain submissions are not repeated", async () => {
  const runtime = createRuntime({ source: {} });
  const client = runtime.harness("antigravity")!;
  let submissions = 0;
  const submit = async () => ++submissions;
  for (const request of [
    { action: "resume" }, { action: "resume", session: { id: "-x" } }, { action: "start", session: "latest" },
    { action: "start", effort: "custom" }, { action: "start", model: "--help" }, { action: "start", task: "A\0B" },
    { action: "start", env: { TOKEN: "private" } }, { action: "start", mode: "auto" }, { action: "__proto__" },
    { action: "listSessions", limit: 0 }, { action: "help", task: "secret" }, { action: "fork", session: "latest" },
  ]) {
    const result = await client.execute(request as HarnessRequest, submit);
    expect(result.ok).toBeFalse();
    expect(JSON.stringify(result)).not.toContain("private");
  }
  for (const task of ["agents", "auth", "mcp", "update", "rm"]) {
    expect((await runtime.harness("claude")!.execute({ action: "start", task }, submit)).ok).toBeFalse();
  }
  expect(runtime.harness("codex")!.plan({ action: "start", profile: "../dev" }).ok).toBeFalse();
  let reads = 0;
  for (const request of [
    Object.defineProperty({ action: "start" }, "mode", { value: "auto" }),
    { action: "start", get mode() { return ++reads === 1 ? "plan" : "auto"; } },
    { action: "resume", session: { get id() { reads++; return "abc"; } } },
  ]) expect((await client.execute(request as HarnessRequest, submit)).ok).toBeFalse();
  expect(reads).toBe(0);
  expect(submissions).toBe(0);
  expect(await client.execute({ action: "version" }, submit)).toEqual({ ok: true, value: 1 });
  expect(await client.execute({ action: "start" }, async () => { submissions++; throw Error("private"); }))
    .toEqual({ ok: false, failure: { kind: "submission-unknown" } });
  await runtime.close();
  expect(await client.execute({ action: "start" }, submit)).toEqual({ ok: false, failure: { kind: "closed" } });
  expect(submissions).toBe(2);
});

test("inventory plans request one extra ID, project before paging and never return native content", async () => {
  await using runtime = createRuntime({ source: {} });
  const client = runtime.harness("opencode")!;
  const request = { action: "listSessions", limit: 1 } as const;
  const stdout = JSON.stringify(["ses_one", "ses_two"].map(id => ({ id, title: "private", directory: "/home/private" })));
  const first = await client.query(request, async command => {
    expect(command.argv.slice(-2)).toEqual(["--max-count", "2"]);
    return { code: 0, stdout };
  });
  expect(first).toEqual({ ok: true, value: { id: "opencode", action: "listSessions", scope: "saved", ids: ["ses_one"], nextOffset: 1 } });
  const last = await client.query({ ...request, offset: 1 }, async () => ({ code: 0, stdout }));
  expect(last).toMatchObject({ value: { ids: ["ses_two"], nextOffset: null } });
  expect(await client.query(request, async () => ({ code: 0, stdout: "" }))).toMatchObject({ value: { ids: [] } });
  const catalog = await runtime.harness("codex")!.query({ action: "listModels" }, async () => ({
    code: 0, stdout: JSON.stringify({ models: [{ slug: "test-model", instructions: "secret".repeat(12000) }] }),
  }));
  expect(catalog).toEqual({ ok: true, value: { id: "codex", action: "listModels", scope: "bundled", ids: ["test-model"], nextOffset: null } });
});

test("an unavailable, interrupted or malformed inventory cannot look like an empty result", async () => {
  await using runtime = createRuntime({ source: {} });
  const client = runtime.harness("codex")!;
  const request = { action: "listModels" } as const;
  let calls = 0;
  for (const input of [{ ...request, offset: -1 }, { ...request, limit: 101 }, { action: "listSessions" }] as const) {
    expect((await client.query(input, async () => { calls++; return { code: 0, stdout: "" }; })).ok).toBeFalse();
  }
  expect(calls).toBe(0);
  for (const [output, kind] of [
    [{ code: 1 }, "command-failed"], [{ signal: "SIGINT" }, "command-failed"], [{ timedOut: true }, "timed-out"],
    [{ truncated: true }, "truncated"], [{ stdout: "x".repeat(2097153) }, "truncated"],
    [{ stdout: "private" }, "unrecognized-output"], [{ stdout: '{"models":[{"slug":"a"},{"slug":"a"}]}' }, "unrecognized-output"],
  ] as const) {
    const result = await client.query(request, async () => ({ code: 0, stdout: '{"models":[]}', ...output }));
    expect(result).toEqual({ ok: false, failure: { kind } });
  }
});
