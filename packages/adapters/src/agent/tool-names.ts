import type { ToolNaming } from "../core/declared.ts";
import { AgentMessage } from "./constants.ts";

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

/** What a harness puts in front of the names of the tools of one server. */
export function serverPrefixOf(server: string, naming: ToolNaming): ServerPrefix {
  return { server, prefix: `${naming.serverPrefix}${naming.toolWord(server)}${naming.serverSeparator}` };
}

const overlaps = (one: ServerPrefix, other: ServerPrefix): boolean => one.prefix.startsWith(other.prefix) || other.prefix.startsWith(one.prefix);

/** True when the prefix of one server equals the prefix of another or is the start of it, so a tool name would fit both. */
export function prefixesClash(servers: readonly ServerPrefix[]): boolean {
  return servers.some((one, at) => servers.slice(at + 1).some((other) => overlaps(one, other)));
}

/** True when two different entries of an allow list are one word to the harness, so allowing one allows the other. */
export function entriesClash(entries: readonly string[], word: (name: string) => string): boolean {
  const distinct = [...new Set(entries)];
  return new Set(distinct.map(word)).size < distinct.length;
}

export interface NamedServer {
  readonly name: string;
  readonly allow: readonly string[];
}

function readsShorter(server: string, naming: ToolNaming): boolean {
  const word = naming.toolWord(server);
  return `${word}${naming.serverSeparator}`.indexOf(naming.serverSeparator) < word.length;
}

const isAllowedByName = ({ allow }: NamedServer): boolean => allow.length === 0;

/** Why the tools of these servers could not be told apart, or null when they can. */
export function toolNameClash(servers: readonly NamedServer[], naming: ToolNaming): string | null {
  if (prefixesClash(servers.map(({ name }) => serverPrefixOf(name, naming)))) {
    return AgentMessage.ServerClash;
  }
  if (servers.filter(isAllowedByName).some(({ name }) => readsShorter(name, naming))) {
    return AgentMessage.ServerUnreadable;
  }
  return servers.some(({ allow }) => entriesClash(allow, naming.toolWord)) ? AgentMessage.AllowClash : null;
}

/** Takes off the prefix of a server the run was given. A name of any other server stays as it is. */
export function toolNameOf(raw: string, tools: RunTools): ToolName {
  const owner = tools.servers.find(({ prefix }) => raw.startsWith(prefix) && raw.length > prefix.length);
  return owner === undefined ? { name: raw, server: null } : { name: raw.slice(owner.prefix.length), server: owner.server };
}

/** True for the finishing tool itself, never for a tool of a server that has the same name. */
export const isFinishingTool = (raw: unknown, tools: RunTools): boolean => tools.finishingTool !== null && raw === tools.finishingTool;
