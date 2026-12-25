import { AgentField, AgentMessage } from "../agent/constants.ts";
import { toolNameClash } from "../agent/tool-names.ts";
import { CredentialMode } from "../core/credential-plan.ts";
import type { RunFailure } from "../core/failure.ts";
import { isStdioEndpoint, ToolSetting, type McpStdioEndpoint } from "../core/policy.ts";
import { fail, ok, type Result } from "../core/result.ts";
import type { PolicyApplied, PolicyInput } from "../driver/port.ts";
import { ClaudeArg, ClaudeCli, ClaudeMcpField, ClaudeSettingSources } from "./constants.ts";
import { CLAUDE_TOOL_NAMING, claudeServerName, claudeToolWord } from "./tool-naming.ts";

function keepsUserSettings(credentialMode: string): boolean {
  return credentialMode === CredentialMode.LoginStore || credentialMode === CredentialMode.Token;
}

function stdioArgs(input: PolicyInput): readonly string[] {
  const stdio = stdioOf(input);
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

const stdioOf = (input: PolicyInput): readonly McpStdioEndpoint[] => (Array.isArray(input.tools.mcp) ? input.tools.mcp.filter(isStdioEndpoint) : []);

const toolRule = (server: string, tool: string): string => `${claudeServerName(server)}${CLAUDE_TOOL_NAMING.serverSeparator}${claudeToolWord(tool)}`;

function allowedRules({ name, allow }: McpStdioEndpoint): readonly string[] {
  return allow.length === 0 ? [claudeServerName(name)] : allow.map((tool) => toolRule(name, tool));
}

function deniedTools({ allow, listed }: McpStdioEndpoint): readonly string[] {
  return allow.length === 0 ? [] : (listed ?? []).filter((tool) => !allow.includes(tool));
}

function deniesAnAllowedTool(endpoint: McpStdioEndpoint): boolean {
  const allowed = new Set(endpoint.allow.map(claudeToolWord));
  return deniedTools(endpoint).some((tool) => allowed.has(claudeToolWord(tool)));
}

function toolClash(servers: readonly McpStdioEndpoint[]): string | null {
  return toolNameClash(servers, CLAUDE_TOOL_NAMING) ?? (servers.some(deniesAnAllowedTool) ? AgentMessage.DenyClash : null);
}

function toolAccessArgs(input: PolicyInput): readonly string[] {
  const servers = stdioOf(input);
  const allowed = servers.flatMap(allowedRules);
  const denied = servers.flatMap((endpoint) => deniedTools(endpoint).map((tool) => toolRule(endpoint.name, tool)));
  return [
    ...(allowed.length > 0 ? [ClaudeCli.AllowedTools, allowed.join(",")] : []),
    ...(denied.length > 0 ? [ClaudeCli.DisallowedTools, denied.join(",")] : []),
  ];
}

function settingsArgs(input: PolicyInput): readonly string[] {
  if (input.tools.settings === ToolSetting.None) {
    return [ClaudeCli.SettingSources, ClaudeArg.Empty];
  }
  return keepsUserSettings(input.credentialMode) ? [ClaudeCli.SettingSources, ClaudeSettingSources.NoUser] : [];
}

export function claudePolicy(input: PolicyInput): Result<PolicyApplied, RunFailure> {
  const { tools } = input;
  const clash = toolClash(stdioOf(input));
  if (clash !== null) {
    return fail({ kind: "invalid-config", message: clash, field: AgentField.Mcp });
  }
  const mcpNone = Array.isArray(tools.mcp) && tools.mcp.length === 0;
  const args = [
    ...(tools.builtins === ToolSetting.Off ? [ClaudeCli.Tools, ClaudeArg.Empty] : []),
    ...(mcpNone ? [ClaudeCli.StrictMcpConfig] : []),
    ...stdioArgs(input),
    ...toolAccessArgs(input),
    ...settingsArgs(input),
  ];
  return ok({ args, env: {} });
}
