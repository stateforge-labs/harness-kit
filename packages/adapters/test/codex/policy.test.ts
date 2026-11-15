import { describe, expect, test } from "bun:test";
import { codexPolicy } from "../../src/codex/policy.ts";
import { CODEX_UNUSED_FEATURES } from "../../src/codex/exec.ts";
import { resolveTools, TOOLS_DEFAULT, TOOLS_OFF, type McpStdioEndpoint } from "../../src/core/policy.ts";
import type { PolicyInput } from "../../src/driver/port.ts";

const TOOLS_OFF_KEYS = ["-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "features.view_image=false", "-c", 'web_search="disabled"'];
const LOCKDOWN = ["--skip-git-repo-check", "--ignore-user-config", "-s", "read-only", ...CODEX_UNUSED_FEATURES.flatMap((feature) => ["--disable", feature]), ...TOOLS_OFF_KEYS];
const PROBE: McpStdioEndpoint = { kind: "stdio", name: "probe", command: "bun", args: ["server.mjs", "log"], env: {}, allow: ["record_colour"] };

function policyFor(tools: ReturnType<typeof resolveTools>): PolicyInput {
  return { tools, credentialMode: "api-key" } as unknown as PolicyInput;
}

function hasConfig(args: readonly string[], value: string): boolean {
  return args.some((arg, i) => arg === "-c" && args[i + 1] === value);
}

describe("codexPolicy", () => {
  test("TOOLS_OFF yields the exact lockdown args and an empty env", () => {
    const result = codexPolicy(policyFor(resolveTools(TOOLS_OFF, undefined)));
    expect(result).toEqual({ ok: true, value: { args: LOCKDOWN, env: {} } });
  });

  test("TOOLS_DEFAULT yields no args and an empty env", () => {
    const result = codexPolicy(policyFor(resolveTools(TOOLS_DEFAULT, undefined)));
    expect(result).toEqual({ ok: true, value: { args: [], env: {} } });
  });

  test("mcp none alone ignores the user config without the sandbox", () => {
    const result = codexPolicy(policyFor(resolveTools({ ...TOOLS_DEFAULT, mcp: [] }, undefined)));
    expect(result).toEqual({ ok: true, value: { args: ["--skip-git-repo-check", "--ignore-user-config"], env: {} } });
  });

  test("settings none alone ignores the user config without the sandbox", () => {
    const result = codexPolicy(policyFor(resolveTools({ ...TOOLS_DEFAULT, settings: "none" }, undefined)));
    expect(result).toEqual({ ok: true, value: { args: ["--skip-git-repo-check", "--ignore-user-config"], env: {} } });
  });

  test("builtins off alone applies the sandbox without ignoring the user config", () => {
    const result = codexPolicy(policyFor(resolveTools({ ...TOOLS_DEFAULT, builtins: "off" }, undefined)));
    const expected = ["--skip-git-repo-check", "-s", "read-only", ...CODEX_UNUSED_FEATURES.flatMap((feature) => ["--disable", feature]), ...TOOLS_OFF_KEYS];
    expect(result).toEqual({ ok: true, value: { args: expected, env: {} } });
  });

  test("builtins off adds the four feature keys", () => {
    const result = codexPolicy(policyFor(resolveTools(TOOLS_OFF, undefined)));
    const args = result.ok ? result.value.args : [];
    expect(hasConfig(args, "features.shell_tool=false")).toBe(true);
    expect(hasConfig(args, "features.unified_exec=false")).toBe(true);
    expect(hasConfig(args, "features.view_image=false")).toBe(true);
    expect(hasConfig(args, 'web_search="disabled"')).toBe(true);
  });

  test("allow becomes enabled_tools", () => {
    const result = codexPolicy(policyFor(resolveTools({ ...TOOLS_OFF, mcp: [PROBE] }, undefined)));
    const args = result.ok ? result.value.args : [];
    expect(hasConfig(args, 'mcp_servers.probe.enabled_tools=["record_colour"]')).toBe(true);
  });

  test("builtins on adds no feature key", () => {
    const result = codexPolicy(policyFor(resolveTools(TOOLS_DEFAULT, undefined)));
    const args = result.ok ? result.value.args : [];
    expect(args.filter((arg) => arg.startsWith("features.") || arg.startsWith("web_search"))).toEqual([]);
  });
});
