import { Agent, ChildMessage, Database, FailedReason, FORWARDED_EVENTS, LibraryEvent, LogLevel, NEEDED_PLUGINS, PLUGIN_ID, PluginState } from "../constants.ts";
import type { InitMessage } from "../protocol.ts";
import { openCodeConfig } from "./config.ts";
import type { Guards, RunTool } from "./guards.ts";
import { latch } from "./latch.ts";
import type { Library, LibraryEvent as Event, LibraryModule, Plugin, PluginContext } from "./library.ts";

/** What the host tells the run that owns it. */
export interface HostLink {
  readonly runTool: RunTool;
  mayGo(): Promise<boolean>;
  retrying(): void;
  event(event: string, data: Readonly<Record<string, unknown>>): void;
  ended(): void;
  failed(reason: FailedReason, message: string, error: unknown): void;
}

/** A started library with one session, ready for its prompt. */
export interface Host {
  readonly tools: readonly string[];
  readonly session: string;
  prompt(text: string): Promise<unknown>;
  interrupt(): Promise<unknown>;
  close(): Promise<void>;
}

interface Started {
  context: PluginContext | null;
}

function bridge(init: InitMessage, guards: Guards, link: HostLink, started: Started): Plugin {
  const own = new Set(init.tools.map((tool) => tool.name));
  const refuse = (what: string): void => link.failed(FailedReason.ForeignRequest, `${ChildMessage.Foreign}: ${what}`, null);
  return {
    id: PLUGIN_ID,
    async setup(context) {
      await context.tool.transform((draft) => guards.register(draft, init.tools, link.runTool));
      await context.tool.hook("execute.before", guards.guardExecution(own));
      await context.session.hook("context", guards.cleanContext(own, init.instructions));
      await context.session.hook("compaction", guards.cleanCompaction(init.instructions));
      await context.session.hook("retry", guards.limitRetries(() => link.retrying()));
      await context.session.hook("http.request", guards.guardRequest(own, init.instructions, refuse, () => link.mayGo()));
      started.context = context;
    },
  };
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function forward(event: Event, sessionId: string, link: HostLink): void {
  const data = event.data ?? {};
  if (data["sessionID"] !== sessionId) {
    return;
  }
  if (FORWARDED_EVENTS.some((type) => type === event.type)) {
    link.event(event.type, data);
    return;
  }
  if (event.type === LibraryEvent.Succeeded) {
    link.ended();
    return;
  }
  if (event.type === LibraryEvent.Failed) {
    const error = data["error"] as Readonly<Record<string, unknown>> | undefined;
    link.failed(FailedReason.Execution, textOf(error?.["message"]), error ?? null);
    return;
  }
  if (event.type === LibraryEvent.Interrupted) {
    link.failed(FailedReason.Interrupted, textOf(data["reason"]), null);
  }
}

interface Feed {
  readonly connected: Promise<void>;
  readonly pluginsChanged: () => Promise<void>;
  follow(sessionId: string): void;
}

function feedOf(library: Library, link: HostLink, closing: () => boolean): Feed {
  const changes = latch();
  const connected = latch();
  let session = "";
  const pump = async (): Promise<void> => {
    for await (const event of library.events.subscribe()) {
      if (event.type === LibraryEvent.Connected) {
        connected.fire();
      } else if (event.type === LibraryEvent.PluginsUpdated) {
        changes.fire();
      } else if (session !== "") {
        forward(event, session, link);
      }
    }
  };
  const lost = (): void => {
    if (!closing()) {
      link.failed(FailedReason.Stream, ChildMessage.StreamEnded, null);
    }
  };
  pump().then(lost, lost);
  return {
    connected: connected.next(),
    pluginsChanged: changes.next,
    follow: (sessionId) => {
      session = sessionId;
    },
  };
}

async function pluginStates(library: Library, directory: string) {
  const listed = await library.plugin.list({ location: { directory } });
  return listed.data.map((plugin) => ({ id: plugin.id, state: plugin.state.status }));
}

async function settledPlugins(library: Library, directory: string, feed: Feed) {
  for (;;) {
    const plugins = await pluginStates(library, directory);
    const states = new Map(plugins.map((plugin) => [plugin.id, plugin.state]));
    const failed = NEEDED_PLUGINS.some((id) => states.get(id) === PluginState.Failed);
    if (failed || NEEDED_PLUGINS.every((id) => states.get(id) === PluginState.Active)) {
      return plugins;
    }
    await feed.pluginsChanged();
  }
}

async function viewOf(library: Library, directory: string, feed: Feed, started: Started) {
  const plugins = await settledPlugins(library, directory, feed);
  const tools = await (started.context?.tool.list() ?? Promise.resolve([]));
  const agents = await library.agent.list({ location: { directory } });
  const build = agents.data.find((agent) => agent.id === Agent.Build);
  return { plugins, tools: tools.map((tool) => tool.id), permissions: build?.permissions ?? [] };
}

/** Starts the library for one run. It rejects, with no model call made, when the session is not exactly what was asked. */
export async function startHost(init: InitMessage, guards: Guards, link: HostLink): Promise<Host> {
  const module = (await import(init.entry)) as LibraryModule;
  const started: Started = { context: null };
  const library = await module.OpenCode.create({
    database: { path: Database.Memory },
    models: { fetch: false },
    config: { project: false, claude: false, directory: init.configDir, content: JSON.stringify(openCodeConfig(init, guards)) },
    instructions: { claude: false },
    log: { level: LogLevel.Error, emit: () => undefined },
    plugins: [bridge(init, guards, link, started)],
  });
  let closing = false;
  const close = (): Promise<void> => {
    closing = true;
    return library.close();
  };
  const feed = feedOf(library, link, () => closing);
  await feed.connected;
  const view = await viewOf(library, init.cwd, feed, started);
  const refused = guards.verifyReady(view, init);
  if (refused !== null) {
    await close();
    throw new Error(refused);
  }
  const session = await library.sessions.create({ location: { directory: init.cwd }, agent: Agent.Build });
  feed.follow(session.id);
  return {
    tools: view.tools,
    session: session.id,
    prompt: (text) => library.sessions.prompt({ sessionID: session.id, text }),
    interrupt: () => library.sessions.interrupt({ sessionID: session.id }),
    close,
  };
}
