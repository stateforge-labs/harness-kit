import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentBinary } from "../../../agent/types.ts";
import type { RunFailure } from "../../../core/failure.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import { LaunchMessage, LaunchPath } from "./parent-constants.ts";

/** The runtime the consumer itself runs on. */
export interface ConsumerRuntime {
  readonly execPath: string;
  readonly bun: boolean;
}

/** The Node program that runs the child. */
export function nodeProgram(binary: AgentBinary | undefined, runtime: ConsumerRuntime): Result<string, RunFailure> {
  const asksBun = binary?.runtime === LaunchPath.Bun;
  const named = binary?.path ?? null;
  if (!asksBun && named !== null) {
    return ok(named);
  }
  if (!asksBun && !runtime.bun) {
    return ok(runtime.execPath);
  }
  return fail({ kind: "invalid-config", message: LaunchMessage.NeedsNode, field: LaunchPath.BinaryField });
}

/** The environment of the child: no value that holds a secret, and no setting of OpenCode itself. */
export function childEnvOf(env: Readonly<Record<string, string>>, secrets: readonly string[]): Record<string, string> {
  const real = secrets.filter((secret) => secret !== "");
  const holdsSecret = (value: string): boolean => real.some((secret) => value.includes(secret));
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => !name.startsWith(LaunchPath.OwnSettings) && !holdsSecret(value)));
}

function withoutTrailingSlashes(url: string): string {
  return url.endsWith(LaunchPath.Slash) ? withoutTrailingSlashes(url.slice(0, -1)) : url;
}

/** The base URL of the credential means what it means for every agent engine: the version path is added here. */
export function childBaseUrl(baseUrl: string): string {
  return `${withoutTrailingSlashes(baseUrl)}${LaunchPath.Version}`;
}

/** The child program beside this file, with the ending this file has: the source in a workspace, the build when installed. */
export function childProgramFile(own: string): string {
  return fileURLToPath(new URL(`${LaunchPath.Child}${extname(own)}`, own));
}
