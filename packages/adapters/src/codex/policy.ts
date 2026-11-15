import type { RunFailure } from "../core/failure.ts";
import { isStdioEndpoint, type McpStdioEndpoint, ToolSetting } from "../core/policy.ts";
import { ok, type Result } from "../core/result.ts";
import type { PolicyApplied, PolicyInput } from "../driver/port.ts";
import { CodexCli, CodexMcpKey, CodexToolsOff } from "./constants.ts";
import { CODEX_UNUSED_FEATURES } from "./exec.ts";

function emptyMcp(tools: PolicyInput["tools"]): boolean {
  return tools.mcp !== ToolSetting.HarnessDefault && tools.mcp.length === 0;
}

function sandboxArgs(): string[] {
  return [CodexCli.Sandbox, CodexCli.ReadOnly, ...CODEX_UNUSED_FEATURES.flatMap((feature) => [CodexCli.Disable, feature])];
}

function toolsOffArgs(): string[] {
  return CodexToolsOff.flatMap((entry) => [CodexCli.Config, entry]);
}

function stdioArgs(endpoint: McpStdioEndpoint): string[] {
  const base = `${CodexMcpKey.Servers}.${endpoint.name}`;
  return [
    CodexCli.Config, `${base}.${CodexMcpKey.Command}=${JSON.stringify(endpoint.command)}`,
    CodexCli.Config, `${base}.${CodexMcpKey.Args}=${JSON.stringify(endpoint.args)}`,
    ...Object.entries(endpoint.env).flatMap(([key, value]) => [CodexCli.Config, `${base}.${CodexMcpKey.Env}.${key}=${JSON.stringify(value)}`]),
    CodexCli.Config, `${base}.${CodexMcpKey.Approval}=${CodexMcpKey.Approve}`,
    ...(endpoint.allow.length > 0 ? [CodexCli.Config, `${base}.${CodexMcpKey.EnabledTools}=${JSON.stringify(endpoint.allow)}`] : []),
  ];
}

export function codexPolicy(input: PolicyInput): Result<PolicyApplied, RunFailure> {
  const { tools } = input;
  const ignoreConfig = emptyMcp(tools) || tools.settings === ToolSetting.None;
  const sandbox = tools.builtins === ToolSetting.Off;
  const stdio = Array.isArray(tools.mcp) ? tools.mcp.filter(isStdioEndpoint) : [];
  const args = [
    ...(ignoreConfig || sandbox ? [CodexCli.SkipGitRepoCheck] : []),
    ...(ignoreConfig ? [CodexCli.IgnoreUserConfig] : []),
    ...(sandbox ? sandboxArgs() : []),
    ...(sandbox ? toolsOffArgs() : []),
    ...stdio.flatMap(stdioArgs),
  ];
  return ok({ args, env: {} });
}
