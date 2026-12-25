import type { Middleware } from "./pipeline.ts";
import { mergeReplies } from "./pipeline.ts";
import type { Deny } from "./reply.ts";
import { Kind, type ToolRef } from "./event.ts";

/** A tool of one MCP server, by its own name. */
export interface ServerTool {
  server: string;
  tool: string;
}

/** A text or a pattern fits a tool of no server by its name; a tool of a server is named together with its server. */
export type ToolAllowlistEntry = string | RegExp | ServerTool;

export interface ToolAllowlistOptions {
  allow: readonly ToolAllowlistEntry[] | ((name: string, server: string | null) => boolean);
  deny: Deny;
}

const fitsName = (entry: string | RegExp, name: string): boolean =>
  typeof entry === "string" ? entry === name : new RegExp(entry.source, entry.flags.replace("g", "")).test(name);

const isServerTool = (entry: ToolAllowlistEntry): entry is ServerTool => typeof entry !== "string" && !(entry instanceof RegExp);

function fits(entry: ToolAllowlistEntry, { name, server }: ToolRef): boolean {
  if (isServerTool(entry)) return entry.server === server && entry.tool === name;
  return server === null && fitsName(entry, name);
}

export function toolAllowlist(options: ToolAllowlistOptions): Middleware {
  const { allow, deny } = options;
  const allowed = typeof allow === "function" ? ({ name, server }: ToolRef) => allow(name, server) : (tool: ToolRef) => allow.some((entry) => fits(entry, tool));
  return async function toolAllowlist(ctx, next) {
    const { kind, tool } = ctx.event;
    if (kind !== Kind.PreTool && kind !== Kind.PermissionRequest) return next();
    if (!tool || !allowed(tool)) return { deny };
    const below = await next();
    return kind === Kind.PermissionRequest ? mergeReplies(below, { allow: true }) : below;
  };
}
