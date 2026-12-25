import { execFile } from "node:child_process";
import { NodeRange } from "./parent-constants.ts";

/** What a Node program says its version is; empty when it cannot be asked. */
export type NodeVersion = (program: string, env: Readonly<Record<string, string | undefined>>, signal: AbortSignal) => Promise<string>;

export const readNodeVersion: NodeVersion = (program, env, signal) =>
  new Promise<string>((resolve) => {
    execFile(program, [NodeRange.Flag], { env: { ...env }, signal, timeout: NodeRange.LimitMs }, (error, stdout) => resolve(error === null ? String(stdout) : ""));
  }).then(undefined, () => "");

/** True for the versions the child was measured or may be expected to work with. */
export function acceptedNode(version: string): boolean {
  const said = version.trim();
  if (!said.startsWith(NodeRange.Prefix)) {
    return false;
  }
  const [major = Number.NaN, minor = Number.NaN] = said.slice(NodeRange.Prefix.length).split(NodeRange.Separator).map(Number);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major > NodeRange.NewestMajor) {
    return false;
  }
  return major > NodeRange.OldestMajor || (major === NodeRange.OldestMajor && minor >= NodeRange.OldestMinor);
}
