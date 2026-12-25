/** A server a run was given, with what the program puts in front of the names of its tools. */
export interface ServerPrefix {
  readonly server: string;
  readonly prefix: string;
}

/** How the tools of one run are named: the prefixes of its servers, and the tool the run ends its structured output with. */
export interface RunTools {
  readonly servers: readonly ServerPrefix[];
  readonly finishingTool: string | null;
}

export const NO_RUN_TOOLS: RunTools = Object.freeze({ servers: [], finishingTool: null });

/** A tool under its own name, with the server it belongs to, or the raw name and null. */
export interface ToolName {
  readonly name: string;
  readonly server: string | null;
}

const longest = (found: ServerPrefix | null, next: ServerPrefix): ServerPrefix =>
  found !== null && found.prefix.length >= next.prefix.length ? found : next;

/** Takes off the prefix of a server the run was given. A name of any other server stays as it is. */
export function toolNameOf(raw: string, tools: RunTools): ToolName {
  const fits = tools.servers.filter(({ prefix }) => raw.startsWith(prefix) && raw.length > prefix.length);
  const owner = fits.reduce<ServerPrefix | null>(longest, null);
  return owner === null ? { name: raw, server: null } : { name: raw.slice(owner.prefix.length), server: owner.server };
}

/** True for the finishing tool itself, never for a tool of a server that has the same name. */
export const isFinishingTool = (raw: unknown, tools: RunTools): boolean => tools.finishingTool !== null && raw === tools.finishingTool;
