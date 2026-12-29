import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BEARER_SLOT } from "../agent/constants.ts";
import { Dir } from "../constants.ts";
import { isStdioEndpoint, type McpEndpoint } from "../core/policy.ts";
import { fail, ok, type Result } from "../core/result.ts";
import type { RunFailure } from "../core/failure.ts";
import { AntigravityDir, AntigravityFile, AntigravityMcpKey, AntigravityMessage } from "./constants.ts";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export function antigravityConfigDir(homeDir: string): string {
  return join(homeDir, Dir.Gemini, AntigravityDir.Config);
}

export function antigravityMcpConfigPath(homeDir: string): string {
  return join(antigravityConfigDir(homeDir), AntigravityFile.McpConfig);
}

export function buildAntigravityMcpServers(
  endpoints: readonly McpEndpoint[],
  env: Readonly<Record<string, string>>,
): Result<Record<string, unknown>, RunFailure> {
  const servers: Record<string, unknown> = {};
  for (let index = 0; index < endpoints.length; index += 1) {
    const endpoint = endpoints[index]!;
    if (isStdioEndpoint(endpoint)) {
      servers[endpoint.name] = {
        [AntigravityMcpKey.Command]: endpoint.command,
        [AntigravityMcpKey.Args]: [...endpoint.args],
        [AntigravityMcpKey.Env]: { ...endpoint.env },
        [AntigravityMcpKey.Disabled]: false,
      };
      continue;
    }
    const headers: Record<string, string> = {};
    if (endpoint.bearer !== null) {
      const slot = `${BEARER_SLOT}${index}`;
      const token = env[slot];
      if (token === undefined || token === "") {
        return fail({ kind: "invalid-config", message: AntigravityMessage.BearerMissing, field: slot });
      }
      headers[AntigravityMcpKey.Authorization] = `${AntigravityMcpKey.BearerPrefix}${token}`;
    }
    servers[endpoint.name] = {
      [AntigravityMcpKey.ServerUrl]: endpoint.url,
      [AntigravityMcpKey.Disabled]: false,
      ...(Object.keys(headers).length === 0 ? {} : { [AntigravityMcpKey.Headers]: headers }),
    };
  }
  return ok(servers);
}

export interface ManagedFile {
  readonly path: string;
  cleanup(): Promise<void>;
}

export async function writeAntigravityMcpConfig(
  homeDir: string,
  endpoints: readonly McpEndpoint[],
  env: Readonly<Record<string, string>>,
): Promise<Result<ManagedFile, RunFailure>> {
  const built = buildAntigravityMcpServers(endpoints, env);
  if (!built.ok) {
    return fail(built.failure);
  }
  const dir = antigravityConfigDir(homeDir);
  const path = antigravityMcpConfigPath(homeDir);
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  await writeFile(path, `${JSON.stringify({ [AntigravityMcpKey.Servers]: built.value }, null, 2)}\n`, { encoding: "utf8", mode: FILE_MODE });
  await chmod(path, FILE_MODE);
  return ok({
    path,
    cleanup: () => rm(path, { force: true }),
  });
}
