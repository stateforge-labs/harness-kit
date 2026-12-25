import type { AgentTree } from "../../../agent/constants.ts";
import type { Clock } from "../../../core/io.ts";
import { TreeProcess } from "../../../engine/process-constants.ts";
import { defaultTreeDeps, processTree, type SpawnRequest } from "../../../engine/process-tree.ts";

/** A started child as the run uses it: lines in, chunks out, one end. */
export interface ChildSession {
  send(line: string): void;
  onData(listener: (chunk: string) => void): void;
  onExit(listener: (code: number | null, signal: string | null) => void): void;
  kill(): Promise<void>;
  reap(): Promise<AgentTree>;
  stderrTail(): string;
}

export type ChildLauncher = (request: SpawnRequest, clock: Clock) => ChildSession;

/** Starts the child at the head of its own process group. Its end is told once all it wrote has been read. */
export const launchChild: ChildLauncher = (request, clock) => {
  const tree = processTree(defaultTreeDeps(clock));
  const child = tree.spawn(request);
  const events = child as unknown as NodeJS.EventEmitter;
  const nothing = (): void => undefined;
  events.on(TreeProcess.ErrorEvent, nothing);
  events.on(TreeProcess.ExitEvent, () => tree.kill().then(nothing));
  child.stdin?.on(TreeProcess.ErrorEvent, nothing);
  child.stdout?.setEncoding("utf8");
  return {
    send: (line) => void child.stdin?.write(line),
    onData: (listener) => void child.stdout?.on(TreeProcess.DataEvent, listener),
    onExit: (listener) => void events.on(TreeProcess.CloseEvent, listener),
    kill: () => tree.kill(),
    reap: () => tree.reap(),
    stderrTail: () => tree.stderrTail(),
  };
};
