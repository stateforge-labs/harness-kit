import { CredentialMode } from "../core/credential-plan.ts";
import type { RunFailure } from "../core/failure.ts";
import { isStdioEndpoint, ToolSetting } from "../core/policy.ts";
import { ok, type Result } from "../core/result.ts";
import type { PolicyApplied, PolicyInput } from "../driver/port.ts";
import { ClaudeArg, ClaudeCli, ClaudeMcpField, ClaudeSettingSources } from "./constants.ts";

function keepsUserSettings(credentialMode: string): boolean {
  return credentialMode === CredentialMode.LoginStore || credentialMode === CredentialMode.Token;
}

function stdioArgs(input: PolicyInput): readonly string[] {
  const stdio = Array.isArray(input.tools.mcp) ? input.tools.mcp.filter(isStdioEndpoint) : [];
  if (stdio.length === 0) {
    return [];
  }
  const servers = Object.fromEntries(
    stdio.map((endpoint) => [
      endpoint.name,
      { [ClaudeMcpField.Command]: endpoint.command, [ClaudeMcpField.Args]: endpoint.args, [ClaudeMcpField.Env]: endpoint.env },
    ]),
  );
  return [ClaudeCli.StrictMcpConfig, ClaudeCli.McpConfig, JSON.stringify({ [ClaudeMcpField.Servers]: servers })];
}

function settingsArgs(input: PolicyInput): readonly string[] {
  if (input.tools.settings === ToolSetting.None) {
    return [ClaudeCli.SettingSources, ClaudeArg.Empty];
  }
  return keepsUserSettings(input.credentialMode) ? [ClaudeCli.SettingSources, ClaudeSettingSources.NoUser] : [];
}

export function claudePolicy(input: PolicyInput): Result<PolicyApplied, RunFailure> {
  const { tools } = input;
  const mcpNone = Array.isArray(tools.mcp) && tools.mcp.length === 0;
  const args = [
    ...(tools.builtins === ToolSetting.Off ? [ClaudeCli.Tools, ClaudeArg.Empty] : []),
    ...(mcpNone ? [ClaudeCli.StrictMcpConfig] : []),
    ...stdioArgs(input),
    ...settingsArgs(input),
  ];
  return ok({ args, env: {} });
}
