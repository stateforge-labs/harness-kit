import type { LibraryEvent, LibraryTool, Plugin, PluginContext, ToolDraft } from "../../../src/opencode/engines/sdk/child/library.ts";
import { latch } from "../../../src/opencode/engines/sdk/child/latch.ts";

export const SESSION = "ses_fake";
export const ENTRY = import.meta.url;

/** What the next fake library does, and what was asked of it. */
export const fake = {
  pluginFails: false,
  pluginsNeverLoad: false,
  looked: Promise.resolve(),
  look: (): void => {},
  registerOnly: false,
  prompts: [] as string[],
  messages: [] as Readonly<Record<string, unknown>>[],
  imported: [] as unknown[],
  asked: [] as unknown[],
  exportFails: false,
  created: 0,
  interrupts: 0,
  closed: 0,
  tools: new Map<string, LibraryTool>(),
  emit: (_event: LibraryEvent): void => {},
  breakStream: (_how: "throws" | "ends"): void => {},
  reset(): void {
    this.pluginFails = false;
    this.pluginsNeverLoad = false;
    this.looked = new Promise((resolve) => (this.look = resolve));
    this.prompts = [];
    this.messages = [];
    this.imported = [];
    this.asked = [];
    this.exportFails = false;
    this.created = 0;
    this.interrupts = 0;
    this.closed = 0;
    this.tools = new Map();
  },
};

const NAMED = ["harness-adapters.bridge", "opencode.agent", "opencode.config.agent", "opencode.config.provider", "opencode.config.compaction"];

function stream() {
  const queue: LibraryEvent[] = [{ type: "server.connected" }];
  const added = latch();
  let broken: "throws" | "ends" | null = null;
  fake.breakStream = (how) => {
    broken = how;
    added.fire();
  };
  fake.emit = (event) => {
    queue.push(event);
    added.fire();
  };
  return (async function* () {
    for (;;) {
      const event = queue.shift();
      if (event === undefined && broken === "throws") {
        throw new Error("Transport: OpenCode host is closed");
      }
      if (event === undefined && broken === "ends") {
        return;
      }
      if (event === undefined) {
        await added.next();
      } else {
        yield event;
      }
    }
  })();
}

/** Prompts that make the fake do something by itself, for a test that runs it in a child process. */
export const Script = { Finish: "finish", Wait: "wait", Die: "die" } as const;

const say = (type: string, data: Readonly<Record<string, unknown>>): void => fake.emit({ type, data: { sessionID: SESSION, assistantMessageID: "m1", ...data } });

function scripted(text: string): void {
  if (text === Script.Finish) {
    say("session.text.ended", { text: `pid ${process.pid}` });
    say("session.step.ended", { tokens: { input: 1, output: 2 } });
    say("session.execution.succeeded", {});
  }
  if (text === Script.Wait) {
    say("session.text.ended", { text: `pid ${process.pid}` });
  }
  if (text === Script.Die) {
    process.stderr.write("dying now");
    process.exit(3);
  }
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
        fake.look();
        if (looks === 1 && !fake.pluginsNeverLoad) {
          setImmediate(() => void load());
        }
        const state = fake.pluginFails ? "failed" : "active";
        return { data: loaded ? NAMED.map((id) => ({ id, state: { status: state } })) : [] };
      },
    },
    agent: { list: async () => ({ data: [{ id: "build", permissions: config.permissions }] }) },
    experimental: {
      session: {
        export: async () => {
          if (fake.exportFails) throw new Error("no export");
          return { info: { id: SESSION }, messages: fake.messages };
        },
        import: async (data: { readonly info: { readonly id: string }; readonly messages: readonly Readonly<Record<string, unknown>>[] }) => {
          fake.imported.push(data);
          fake.messages = [...data.messages];
          return data.info;
        },
      },
    },
    sessions: {
      create: async (input: unknown) => {
        fake.asked.push(input);
        fake.created += 1;
        return { id: SESSION };
      },
      prompt: async ({ text }: { text: string }) => {
        fake.prompts.push(text);
        scripted(text);
      },
      interrupt: async () => {
        fake.interrupts += 1;
        if (fake.prompts.includes(Script.Wait)) {
          say("session.execution.interrupted", { reason: "user" });
        }
      },
    },
    close: async () => {
      fake.closed += 1;
      fake.breakStream("throws");
    },
  };
}

export const OpenCode = { create };
