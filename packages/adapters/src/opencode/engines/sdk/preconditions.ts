import { existsSync } from "node:fs";
import type { RunFailure } from "../../../core/failure.ts";
import type { RuntimeFs } from "../../../core/io.ts";
import type { SpawnRequest } from "../../../engine/process-tree.ts";
import { unavailable } from "./failures.ts";
import { acceptedNode, type NodeVersion } from "./node-version.ts";
import { ManagedConfig, RunField, RunMessage } from "./parent-constants.ts";

export type FileSeam = Pick<RuntimeFs, "exists">;

export const machineFiles: FileSeam = { exists: (path) => Promise.resolve(existsSync(path)) };

/** OpenCode reads a system-wide configuration whatever a run says, so a run is refused while one is there. */
export async function refusedMachine(fs: FileSeam): Promise<RunFailure | null> {
  for (const file of ManagedConfig) {
    if (await fs.exists(file)) {
      return { kind: "invalid-config", message: `${RunMessage.ManagedConfig} ${file}`, field: RunField.Settings };
    }
  }
  return null;
}

/** The program says its own version before a run starts with it. */
export async function refusedNode(read: NodeVersion, request: SpawnRequest): Promise<RunFailure | null> {
  const version = await read(request.command, request.env, request.signal);
  return acceptedNode(version) ? null : unavailable(`${RunMessage.NodeRefused} ${version.trim() || RunMessage.NoNodeVersion}`);
}
