import { describe, expect, test } from "bun:test";
import { CLAUDE_CAPABILITIES } from "../src/claude/capabilities.ts";
import { ClaudeCli, ClaudeQuietEnv } from "../src/claude/constants.ts";
import { credentialFromClaude } from "../src/claude/credentials.ts";
import { inspectClaude } from "../src/claude/inspect.ts";
import { CLAUDE_NESTED_ENV } from "../src/claude/launch.ts";
import { claudePolicyNotice } from "../src/claude/policy-notice.ts";
import { CLAUDE_PROFILE } from "../src/claude/profile.ts";
import { CLAUDE_SDK_VERSION } from "../src/claude/sdk-version.ts";
import { CodexCli } from "../src/codex/constants.ts";
import { credentialFromCodex } from "../src/codex/credentials.ts";
import { inspectCodex } from "../src/codex/inspect.ts";
import { CODEX_PROFILE } from "../src/codex/profile.ts";
import { OPENCODE_CAPABILITIES } from "../src/opencode/capabilities.ts";
import { OpenCodeCli } from "../src/opencode/constants.ts";
import { credentialFromOpencode } from "../src/opencode/credentials.ts";
import { inspectOpencode } from "../src/opencode/inspect.ts";
import { OPENCODE_PROFILE } from "../src/opencode/profile.ts";
import { AGENT_CELLS, CapabilityName, cell, SDK_NOT_BUILT, supported, unsupported, UnsupportedReason, type Capabilities } from "../src/core/capability.ts";
import { CredentialReason, CredentialUnsupportedReason } from "../src/core/failure.ts";
import { secret } from "../src/core/secret.ts";
import { parseVersion } from "../src/core/version.ts";
import type { ProcessSpec } from "../src/driver/ports.ts";
import { EnvVar } from "../src/env.ts";
import type { FakeFs } from "../src/testing/index.ts";
import { binFs, CODEX_MESSAGE, routedRig, SCRATCH_OUT, SENTINEL as RUNTIME_SENTINEL } from "./runtime/support.ts";
import { SENTINEL, failureOf, valueOf } from "./support/credential.ts";
import { fakeFs } from "./support/inspect-fs.ts";
import { flagAppearsIn, readFixture, walkEvidence } from "./support/profile-walk.ts";

describe("cross-harness credentialFrom", () => {
  test("all drivers reject non-object specs and unknown modes", () => {
    for (const [fn, bad] of [
      [credentialFromClaude, null], [credentialFromClaude, "api-key"], [credentialFromClaude, []],
      [credentialFromClaude, { mode: 1 }], [credentialFromClaude, {}],
      [credentialFromCodex, "api-key"], [credentialFromOpencode, 42],
    ] as readonly (readonly [(spec: unknown) => { readonly ok: boolean; readonly failure?: unknown }, unknown])[]) {
      const result = fn(bad);
      expect(result.ok).toBe(false);
      expect(result.failure).toMatchObject({ kind: "invalid-config", field: "credential" });
    }
    expect(failureOf(credentialFromClaude({ mode: "bogus" }))).toMatchObject({ kind: "credential-unsupported", mode: "bogus", reason: CredentialUnsupportedReason.UnknownMode });
    expect(failureOf(credentialFromCodex({ mode: "cloud" }))).toMatchObject({ kind: "credential-unsupported", reason: CredentialUnsupportedReason.UnknownMode });
    expect(failureOf(credentialFromOpencode({ mode: "cloud" }))).toMatchObject({ kind: "credential-unsupported", reason: CredentialUnsupportedReason.UnknownMode });
  });

  test("claude, codex, and opencode credential mode rules", () => {
    expect(valueOf(credentialFromClaude({ mode: "api-key", key: secret(SENTINEL) }))).toEqual({ mode: "api-key", key: expect.anything() });
    expect(failureOf(credentialFromClaude({ mode: "api-key" }))).toMatchObject({ kind: "credential", reason: CredentialReason.MissingField, field: "key" });
    expect(failureOf(credentialFromClaude({ mode: "login-store" }))).toMatchObject({ kind: "policy-not-acknowledged", notice: claudePolicyNotice("login-store") });
    expect(valueOf(credentialFromClaude({ mode: "login-store", acknowledgePolicy: true }))).toEqual({ mode: "login-store", acknowledgePolicy: true });
    expect(failureOf(credentialFromClaude({ mode: "token", token: secret(SENTINEL) }))).toMatchObject({ kind: "policy-not-acknowledged" });
    expect(valueOf(credentialFromClaude({ mode: "token", token: secret(SENTINEL), acknowledgePolicy: true }))).toMatchObject({ mode: "token", acknowledgePolicy: true });
    expect(valueOf(credentialFromClaude({ mode: "cloud", selector: "bedrock" }))).toEqual({ mode: "cloud", selector: "bedrock" });
    expect(failureOf(credentialFromClaude({ mode: "cloud" }))).toMatchObject({ kind: "credential", reason: CredentialReason.MissingField, field: "selector" });
    expect(failureOf(credentialFromClaude({ mode: "cloud", selector: "nowhere" }))).toMatchObject({ kind: "credential", reason: CredentialReason.UnknownSelector });

    expect(valueOf(credentialFromCodex({ mode: "api-key", key: secret(SENTINEL) }))).toMatchObject({ mode: "api-key" });
    expect(failureOf(credentialFromCodex({ mode: "api-key" }))).toMatchObject({ kind: "credential", reason: CredentialReason.MissingField });
    expect(valueOf(credentialFromCodex({ mode: "login-store" }))).toEqual({ mode: "login-store" });

    expect(failureOf(credentialFromOpencode({ mode: "api-key", key: secret(SENTINEL) }))).toMatchObject({ kind: "credential", reason: CredentialReason.MissingField, field: "provider" });
    expect(valueOf(credentialFromOpencode({ mode: "api-key", key: secret(SENTINEL), provider: "openai" }))).toMatchObject({ mode: "api-key", provider: "openai" });
    expect(valueOf(credentialFromOpencode({ mode: "login-store" }))).toEqual({ mode: "login-store" });
  });
});

describe("cross-harness inspect", () => {
  test("all drivers report unsupported-platform on darwin without reading config", async () => {
    for (const fn of [inspectClaude, inspectCodex, inspectOpencode]) {
      const fs = fakeFs();
      expect(await fn({ env: { HOME: "/h/u" }, fs, platform: "darwin" })).toEqual({ ok: true, value: { state: "unknown", reason: "unsupported-platform" } });
      expect(fs.reads).toEqual([]);
    }
  });

  test("default paths, override env vars, ambient keys, and codex keyring handling", async () => {
    const claudeFs = fakeFs({ files: ["/h/u/.claude/.credentials.json"] });
    expect(await inspectClaude({ env: { HOME: "/h/u", [EnvVar.AnthropicApiKey]: "x" }, fs: claudeFs, platform: "linux" }))
      .toEqual({ ok: true, value: { state: "known", loginStore: { present: true, file: "/h/u/.claude/.credentials.json" }, ambientKeys: [EnvVar.AnthropicApiKey] } });
    expect(claudeFs.reads).toEqual([]);
    expect(await inspectClaude({ env: { HOME: "/h/u", [EnvVar.ClaudeConfigDir]: "/cfg" }, fs: fakeFs(), platform: "linux" }))
      .toMatchObject({ ok: true, value: { state: "known", loginStore: { present: false, file: "/cfg/.credentials.json" } } });
    expect((await inspectClaude({ env: {}, fs: fakeFs(), platform: "linux" })).ok).toBe(false);

    const codexFs = fakeFs({ files: ["/h/u/.codex/auth.json"], texts: { "/h/u/.codex/config.toml": 'model = "x"' } });
    expect(await inspectCodex({ env: { HOME: "/h/u" }, fs: codexFs, platform: "linux" }))
      .toMatchObject({ ok: true, value: { state: "known", loginStore: { present: true, file: "/h/u/.codex/auth.json" } } });
    expect(codexFs.reads).toEqual(["/h/u/.codex/config.toml"]);
    expect(await inspectCodex({ env: { HOME: "/h/u" }, fs: fakeFs({ texts: { "/h/u/.codex/config.toml": 'cli_auth_credentials_store = "keyring"' } }), platform: "linux" }))
      .toEqual({ ok: true, value: { state: "unknown", reason: "keyring-configured" } });
    expect(await inspectCodex({ env: { HOME: "/h/u", [EnvVar.CodexHome]: "/cx", [EnvVar.CodexApiKey]: "k" }, fs: fakeFs(), platform: "linux" }))
      .toEqual({ ok: true, value: { state: "known", loginStore: { present: false, file: "/cx/auth.json" }, ambientKeys: [EnvVar.CodexApiKey] } });

    const ocFs = fakeFs({ files: ["/h/u/.local/share/opencode/auth.json"] });
    expect(await inspectOpencode({ env: { HOME: "/h/u" }, fs: ocFs, platform: "linux" }))
      .toEqual({ ok: true, value: { state: "known", loginStore: { present: true, file: "/h/u/.local/share/opencode/auth.json" }, ambientKeys: [] } });
    expect(ocFs.reads).toEqual([]);
    expect(await inspectOpencode({ env: { HOME: "/h/u", [EnvVar.XdgDataHome]: "/xdg", [EnvVar.OpenAiApiKey]: "k" }, fs: fakeFs(), platform: "linux" }))
      .toEqual({ ok: true, value: { state: "known", loginStore: { present: false, file: "/xdg/opencode/auth.json" }, ambientKeys: [EnvVar.OpenAiApiKey] } });
  });
});

describe("cross-harness profiles", () => {
  const PROFILES = [
    { profile: CLAUDE_PROFILE, id: "claude", help: "fixtures/claude/headless/help.txt", versionFile: "fixtures/claude/headless/version.txt", version: "2.1.319", versionArg: ClaudeCli.Version, unmeasured: 1, suggested: 1, nestedEnv: CLAUDE_NESTED_ENV, skipFlag: ClaudeCli.Print },
    { profile: CODEX_PROFILE, id: "codex", help: "fixtures/codex/headless/help.txt", versionFile: "fixtures/codex/headless/version.txt", version: "0.167.0", versionArg: CodexCli.Version, unmeasured: 3, suggested: 0, nestedEnv: [], skipFlag: null },
    { profile: OPENCODE_PROFILE, id: "opencode", help: "fixtures/opencode/headless/help.txt", versionFile: "fixtures/opencode/headless/version.txt", version: "2.2.6", versionArg: OpenCodeCli.Version, unmeasured: 4, suggested: 0, nestedEnv: [], skipFlag: null },
  ] as const;

  for (const row of PROFILES) {
    test(`${row.id} profile evidence, identity, measured flags, and version fixture match`, () => {
      const tally = walkEvidence(row.profile);
      expect(tally.measured).toBeGreaterThan(0);
      expect(tally.unmeasured).toBe(row.unmeasured);
      expect(tally.suggested).toBe(row.suggested);
      expect(row.profile.id).toBe(row.id);
      expect(row.profile.binary).toBe(row.id);
      expect(row.profile.nestedEnv).toMatchObject({ state: "measured", value: row.nestedEnv });

      const help = readFixture(row.help);
      expect(row.profile.cli.flags.state).toBe("measured");
      const flags = row.profile.cli.flags.state === "measured" ? row.profile.cli.flags.value : [];
      expect(flags.length).toBeGreaterThan(0);
      for (const flag of flags.filter((name) => name !== row.skipFlag)) {
        expect({ flag, present: flagAppearsIn(flag, help) }).toEqual({ flag, present: true });
      }
      expect(parseVersion(readFixture(row.versionFile))).toBe(row.version);
      expect(row.profile.cli.versionArgs).toMatchObject({ state: "measured", value: [row.versionArg] });
    });
  }

  test("driver-specific profile details", () => {
    const claudeHelp = readFixture("fixtures/claude/headless/help.txt");
    expect(claudeHelp).toContain("--print");
    const levels = (/^\s*--effort <level>.*\n\s+\(([^)]*)\)/mu.exec(claudeHelp)?.[1] ?? "").split(", ");
    expect(CLAUDE_PROFILE.effort.accepted).toMatchObject({ state: "measured", value: levels });
    expect(CLAUDE_PROFILE.suggested.headlessModel).toMatchObject({ value: "haiku", applied: false });
    expect(CLAUDE_PROFILE.quiet).toMatchObject({ state: "measured", value: ClaudeQuietEnv, evidence: { kind: "doc", ref: "https://code.claude.com/docs/en/env-vars" } });
    expect(Object.keys(ClaudeQuietEnv).sort()).toEqual(["CLAUDE_CODE_DISABLE_AUTO_MEMORY", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_AUTOUPDATER", "DISABLE_TELEMETRY", "ENABLE_TOOL_SEARCH"]);
    expect(CLAUDE_PROFILE.isolation.homeVar).toMatchObject({ state: "measured", value: "CLAUDE_CONFIG_DIR" });
    expect(CLAUDE_PROFILE.cli.credentialInjection).toMatchObject({ state: "measured", value: true });

    expect(CODEX_PROFILE.suggested.headlessModel).toBeNull();
    expect(CODEX_PROFILE.effort.accepted.state).toBe("unmeasured");
    expect(CODEX_PROFILE.isolation.homeVar).toMatchObject({ state: "measured", value: "CODEX_HOME" });

    expect(OPENCODE_PROFILE.cli.flags.state === "measured" ? OPENCODE_PROFILE.cli.flags.value : []).toContain(OpenCodeCli.Standalone);
    expect(OPENCODE_PROFILE.isolation.homeVar).toMatchObject({ state: "measured", value: "XDG_DATA_HOME", evidence: { kind: "probe" } });
    expect(OPENCODE_PROFILE.cli.credentialInjection.state).toBe("unmeasured");
  });
});

describe("cross-harness capabilities and outputSchema", () => {
  test("claude and opencode capability tables", () => {
    const notImpl = unsupported(UnsupportedReason.NotImplemented);
    const expectedClaude: Readonly<Record<keyof Capabilities, (typeof supported) | ReturnType<typeof unsupported>>> = {
      [CapabilityName.Effort]: supported, [CapabilityName.StructuredOutput]: supported, [CapabilityName.SessionsDelete]: notImpl,
      [CapabilityName.Ephemeral]: supported, [CapabilityName.Cost]: supported, [CapabilityName.SettingsSources]: supported,
      [CapabilityName.BuiltinToolsOff]: supported, [CapabilityName.McpNone]: supported, [CapabilityName.McpAllowlist]: supported,
      [CapabilityName.McpStdio]: supported, [CapabilityName.ClosedEnv]: supported, [CapabilityName.BaseUrl]: supported,
      [CapabilityName.Resume]: SDK_NOT_BUILT, [CapabilityName.ResumeCheckpoint]: SDK_NOT_BUILT, [CapabilityName.PerTurnUsage]: SDK_NOT_BUILT,
      [CapabilityName.UnknownToolDetection]: SDK_NOT_BUILT, [CapabilityName.SessionStore]: SDK_NOT_BUILT, [CapabilityName.MaxBudget]: notImpl,
      [CapabilityName.TextDelta]: notImpl, [CapabilityName.ToolEnd]: notImpl,
    };
    expect(Object.keys(CLAUDE_CAPABILITIES).sort()).toEqual(Object.keys(expectedClaude).sort());
    const agentCells: readonly string[] = [...AGENT_CELLS, CapabilityName.BaseUrl, CapabilityName.McpNone, CapabilityName.Effort];
    for (const [name, expected] of Object.entries(expectedClaude)) {
      const key = name as keyof Capabilities;
      expect(CLAUDE_CAPABILITIES[key].cli).toEqual(expected);
      expect(CLAUDE_CAPABILITIES[key].sdk).toMatchObject(agentCells.includes(name) ? { state: "supported", evidence: { version: CLAUDE_SDK_VERSION } } : SDK_NOT_BUILT);
    }
    expect(CLAUDE_CAPABILITIES[CapabilityName.McpAllowlist]).toMatchObject(cell(supported, supported));
    expect(OPENCODE_CAPABILITIES[CapabilityName.StructuredOutput].cli).toEqual(notImpl);
    expect(OPENCODE_CAPABILITIES[CapabilityName.StructuredOutput].sdk).toMatchObject({ state: "supported", evidence: { version: "2.5.1" } });
  });

  test("claude, codex, and opencode outputSchema behavior", async () => {
    const apiKey = { mode: "api-key", key: secret(RUNTIME_SENTINEL) } as never;
    const ocKey = { mode: "api-key", key: secret(RUNTIME_SENTINEL), provider: "openai" } as never;
    const request = { instructions: "x", input: "y" };
    const schema = { type: "object" } as const;
    const schemaPath = "/tmp/stateforge-adapters-scratch-1/output-schema.json";
    const exec = (specs: readonly ProcessSpec[]) => specs.find((s) => s.args.includes("exec"));

    const claudePlan = routedRig({ stdout: "" }).runtime.headless("claude", { credential: apiKey } as never).plan({ ...request, outputSchema: schema });
    const claudeArgs = claudePlan.ok && claudePlan.value.engine === "cli" ? claudePlan.value.args : [];
    expect(claudeArgs[claudeArgs.indexOf("--json-schema") + 1]).toBe('{"type":"object"}');
    const claudeNoSchema = routedRig({ stdout: "" }).runtime.headless("claude", { credential: apiKey } as never).plan(request);
    expect(claudeNoSchema.ok && claudeNoSchema.value.engine === "cli" && claudeNoSchema.value.args).not.toContain("--json-schema");
    const claudeOk = await routedRig({ stdout: '{"type":"result","subtype":"success","stop_reason":"tool_use","structured_output":{"ops":[]}}' }).runtime.headless("claude", { credential: apiKey } as never).run({ ...request, outputSchema: schema });
    expect(claudeOk.ok && claudeOk.value.output).toEqual({ ops: [] });
    const claudeRetry = await routedRig({ stdout: '{"type":"result","subtype":"error_max_structured_output_retries","is_error":true,"stop_reason":"tool_use","num_turns":2,"permission_denials":[]}' }).runtime.headless("claude", { credential: apiKey } as never).run({ ...request, outputSchema: schema });
    expect(!claudeRetry.ok && claudeRetry.failure).toMatchObject({ kind: "unparsable" });

    const codexPlan = routedRig({ stdout: "" }).runtime.headless("codex", { credential: apiKey } as never).plan({ ...request, outputSchema: schema });
    const codexPlanArgs = codexPlan.ok && codexPlan.value.engine === "cli" ? codexPlan.value.args : [];
    expect(codexPlanArgs[codexPlanArgs.indexOf("--output-schema") + 1]).toBe("output-schema.json");
    expect(codexPlanArgs.indexOf("--output-schema")).toBeLessThan(codexPlanArgs.indexOf("-o"));
    const codexOkRig = routedRig({ stdout: "" }, {}, { files: { [SCRATCH_OUT]: '{"ops":[]}' } });
    const codexOk = await codexOkRig.runtime.headless("codex", { credential: apiKey } as never).run({ ...request, outputSchema: schema });
    expect(codexOkRig.fs.written.get(schemaPath)).toBe('{"type":"object"}');
    expect(exec(codexOkRig.specs)?.args[exec(codexOkRig.specs)!.args.indexOf("--output-schema") + 1]).toBe(schemaPath);
    expect(codexOk.ok && codexOk.value.output).toEqual({ ops: [] });
    expect(codexOk.ok && codexOk.value.text).toBe('{"ops":[]}');

    const codexBadJson = await routedRig({ stdout: "" }, {}, { files: { [SCRATCH_OUT]: CODEX_MESSAGE } }).runtime.headless("codex", { credential: apiKey } as never).run({ ...request, outputSchema: schema });
    expect(!codexBadJson.ok && codexBadJson.failure).toMatchObject({ kind: "unparsable", reason: "not-json" });
    const failWrite = await routedRig({ stdout: "" }, {}, { fs: { ...binFs(), writeText: async () => false } }).runtime.headless("codex", { credential: apiKey } as never).run({ ...request, outputSchema: schema });
    expect(!failWrite.ok && failWrite.failure).toMatchObject({ kind: "unavailable", reason: "scratch-failed" });
    const { writeText: _drop, ...noWriteFs } = binFs();
    const noWrite = await routedRig({ stdout: "" }, {}, { fs: noWriteFs as FakeFs }).runtime.headless("codex", { credential: apiKey } as never).run({ ...request, outputSchema: schema });
    expect(!noWrite.ok && noWrite.failure).toMatchObject({ kind: "unavailable", reason: "scratch-failed" });
    const codexPlainRig = routedRig({ stdout: "" }, {}, { files: { [SCRATCH_OUT]: CODEX_MESSAGE } });
    const codexPlain = await codexPlainRig.runtime.headless("codex", { credential: apiKey } as never).run(request);
    expect(exec(codexPlainRig.specs)?.args ?? []).not.toContain("--output-schema");
    expect(codexPlainRig.fs.written.size).toBe(0);
    expect(codexPlain.ok && codexPlain.value.text).toBe("hello from codex");
    expect(codexPlain.ok && codexPlain.value.output).toBeUndefined();

    const ocPlan = routedRig({ stdout: "" }).runtime.headless("opencode", { credential: ocKey } as never).plan({ ...request, outputSchema: schema });
    expect(!ocPlan.ok && ocPlan.failure).toMatchObject({ kind: "unsupported", capability: "structured-output" });
  });
});
