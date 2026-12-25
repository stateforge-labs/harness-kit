import { AgentTree } from "../../../src/agent/constants.ts";
import { readParentLine } from "../../../src/opencode/engines/sdk/child/check.ts";
import type { ChildLauncher, ChildSession } from "../../../src/opencode/engines/sdk/session.ts";
import type { ChildMessage, ParentMessage } from "../../../src/opencode/engines/sdk/protocol.ts";
import type { SpawnRequest } from "../../../src/engine/process-tree.ts";

/** A child that speaks the protocol in memory. `react` hears every message of the parent. */
export interface FakeChild {
  readonly launch: ChildLauncher;
  readonly requests: SpawnRequest[];
  readonly heard: ParentMessage[];
  kills: number;
  tree: AgentTree;
  stderr: string;
  say(message: ChildMessage): void;
  raw(chunk: string): void;
  exit(code: number | null, signal?: string | null): void;
  hears(type: ParentMessage["type"]): Promise<ParentMessage>;
}

export function fakeChild(react: (message: ParentMessage, child: FakeChild) => void = () => {}): FakeChild {
  const waiting: (() => void)[] = [];
  let data: (chunk: string) => void = () => {};
  let exited: (code: number | null, signal: string | null) => void = () => {};
  let gone = false;
  const child: FakeChild = {
    requests: [],
    heard: [],
    kills: 0,
    tree: AgentTree.Gone,
    stderr: "",
    launch(request) {
      child.requests.push(request);
      return session;
    },
    say: (message) => data(`${JSON.stringify(message)}\n`),
    raw: (chunk) => data(chunk),
    exit(code, signal = null) {
      if (!gone) {
        gone = true;
        exited(code, signal);
      }
    },
    async hears(type) {
      for (;;) {
        const found = child.heard.find((message) => message.type === type);
        if (found !== undefined) return found;
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
    },
  };
  const session: ChildSession = {
    send(line) {
      const message = readParentLine(line.trimEnd());
      if (message === null) throw new Error(`the parent wrote a line that is no message: ${line}`);
      if (gone) return;
      child.heard.push(message);
      waiting.splice(0).forEach((resolve) => resolve());
      react(message, child);
    },
    onData: (listener) => {
      data = listener;
    },
    onExit: (listener) => {
      exited = listener;
    },
    async kill() {
      child.kills += 1;
      child.exit(null, "SIGKILL");
    },
    reap: async () => child.tree,
    stderrTail: () => child.stderr,
  };
  return child;
}
