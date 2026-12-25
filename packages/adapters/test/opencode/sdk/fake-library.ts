import type { LibraryEvent, LibraryTool, Plugin, PluginContext, ToolDraft } from "../../../src/opencode/engines/sdk/child/library.ts";
import { latch } from "../../../src/opencode/engines/sdk/child/latch.ts";

export const SESSION = "ses_fake";
export const ENTRY = import.meta.url;

/** What the next fake library does, and what was asked of it. */
export const fake = {
  pluginFails: false,
  registerOnly: false,
  prompts: [] as string[],
  interrupts: 0,
  closed: 0,
  tools: new Map<string, LibraryTool>(),
  emit: (_event: LibraryEvent): void => {},
  reset(): void {
    this.pluginFails = false;
    this.prompts = [];
    this.interrupts = 0;
    this.closed = 0;
    this.tools = new Map();
  },
};

const NAMED = ["harness-adapters.bridge", "opencode.agent", "opencode.config.agent", "opencode.config.provider", "opencode.config.compaction"];

function stream() {
  const queue: LibraryEvent[] = [{ type: "server.connected" }];
  const added = latch();
  fake.emit = (event) => {
    queue.push(event);
    added.fire();
  };
  return (async function* () {
    for (;;) {
      const event = queue.shift();
      if (event === undefined) {
        await added.next();
      } else {
        yield event;
      }
    }
  })();
}

const draft: ToolDraft = {
  list: () => [...fake.tools.keys()].map((id) => ({ id })),
  remove: (id) => void fake.tools.delete(id),
  add: (tool) => void fake.tools.set(tool.name, tool),
};

const context: PluginContext = {
  tool: { transform: async (edit) => edit(draft), hook: async () => undefined, list: async () => draft.list() },
  session: { hook: async () => undefined },
};

async function create(options: Readonly<Record<string, unknown>>) {
  const [plugin] = options["plugins"] as readonly Plugin[];
  const config = JSON.parse((options["config"] as { content: string }).content) as { permissions: readonly unknown[] };
  let looks = 0;
  let loaded = false;
  const load = async (): Promise<void> => {
    await plugin?.setup(context);
    loaded = true;
    fake.emit({ type: "plugin.updated" });
  };
  return {
    events: { subscribe: stream },
    plugin: {
      async list() {
        looks += 1;
        if (looks === 1) {
          setImmediate(() => void load());
        }
        const state = fake.pluginFails ? "failed" : "active";
        return { data: loaded ? NAMED.map((id) => ({ id, state: { status: state } })) : [] };
      },
    },
    agent: { list: async () => ({ data: [{ id: "build", permissions: config.permissions }] }) },
    sessions: {
      create: async () => ({ id: SESSION }),
      prompt: async ({ text }: { text: string }) => void fake.prompts.push(text),
      interrupt: async () => void (fake.interrupts += 1),
    },
    close: async () => void (fake.closed += 1),
  };
}

export const OpenCode = { create };
