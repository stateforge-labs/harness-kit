import type { RunFailure } from "../core/failure.ts";
import { isStdioEndpoint, type McpStdioEndpoint, ToolSetting } from "../core/policy.ts";
import { ok, type Result } from "../core/result.ts";
import type { PolicyApplied, PolicyInput } from "../driver/port.ts";
import { EnvVar } from "../env.ts";
import { OPENCODE_CONFIG_DIR_PLACEHOLDER, OPENCODE_ENV_ON, OpenCodeBuiltinActions, OpenCodeEnvName, OpenCodeMcpActions, OpenCodeMcpField, OpenCodePermissionField } from "./constants.ts";
import { opencodeDenyConfig, opencodeRule } from "./launch.ts";

function deniedActions(input: PolicyInput): string[] {
  const builtins = input.tools.builtins === ToolSetting.Off ? OpenCodeBuiltinActions : [];
  const mcp = Array.isArray(input.tools.mcp) && input.tools.mcp.length === 0 ? OpenCodeMcpActions : [];
  return [...builtins, ...mcp];
}

function stdioServer(endpoint: McpStdioEndpoint): Record<string, unknown> {
  const server: Record<string, unknown> = {
    [OpenCodeMcpField.Type]: OpenCodeMcpField.Local,
    [OpenCodeMcpField.Command]: [endpoint.command, ...endpoint.args],
  };
  if (Object.keys(endpoint.env).length > 0) {
    server[OpenCodeMcpField.Environment] = endpoint.env;
  }
  return server;
}

function stdioConfig(denied: readonly string[], stdio: readonly McpStdioEndpoint[]): string {
  const servers = Object.fromEntries(stdio.map((endpoint) => [endpoint.name, stdioServer(endpoint)]));
  const permissions = denied.length > 0 ? { [OpenCodePermissionField.List]: denied.map((action) => opencodeRule(action, OpenCodePermissionField.Deny)) } : {};
  return JSON.stringify({ ...permissions, [OpenCodeMcpField.Mcp]: { [OpenCodeMcpField.Servers]: servers } });
}

export function opencodePolicy(input: PolicyInput): Result<PolicyApplied, RunFailure> {
  const env: Record<string, string> = {};
  const denied = deniedActions(input);
  const stdio = Array.isArray(input.tools.mcp) ? input.tools.mcp.filter(isStdioEndpoint) : [];
  if (stdio.length > 0) {
    env[EnvVar.OpenCodeConfigContent] = stdioConfig(denied, stdio);
  } else if (denied.length > 0) {
    env[EnvVar.OpenCodeConfigContent] = opencodeDenyConfig(denied);
  }
  if (input.tools.settings === ToolSetting.None) {
    env[OpenCodeEnvName.ConfigDir] = OPENCODE_CONFIG_DIR_PLACEHOLDER;
    env[OpenCodeEnvName.DisableProjectConfig] = OPENCODE_ENV_ON;
    env[OpenCodeEnvName.DisableClaudeCode] = OPENCODE_ENV_ON;
  }
  return ok({ args: [], env });
}
