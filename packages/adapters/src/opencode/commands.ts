import { commandProfile, query } from "../core/commands.ts";
import { OpenCodeCli as cli } from "./constants.ts";
import { listAgents, listModels, listSessions } from "./inventory.ts";

export const OPENCODE_COMMANDS = commandProfile({
  options: ["task", "model", "agent"],
  efforts: [],
  resume: true,
  fork: true,
  inventory: { listModels, listSessions, listAgents },
  queries: {
    version: query([cli.Version], "text", "local"),
    help: query([cli.Help], "text", "local"),
    listModels: query(["models"], "text", "configured"),
    listSessions: query([cli.Session, cli.List, cli.Format, cli.FormatJson], "json", "saved", "--max-count"),
    listAgents: query(["agent", cli.List], "text", "configured"),
    listProviders: query(["providers", cli.List], "text", "configured"),
    listMcpServers: query(["mcp", cli.List], "text", "configured"),
    usage: query(["stats"], "text", "history"),
  },
  interactive(request) {
    const args: string[] = [];
    if (request.model) args.push(cli.Model, request.model);
    if (request.agent) args.push("--agent", request.agent);
    if (request.action !== "start") {
      args.push(request.session === "latest" ? "--continue" : `--session=${request.session.id}`);
      if (request.action === "fork") args.push("--fork");
    }
    if (request.task !== undefined) args.push(`${cli.Prompt}=${request.task}`);
    return args;
  },
});
