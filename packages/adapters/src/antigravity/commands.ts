import { commandProfile, query } from "../core/commands.ts";
import { AntigravityCli as cli } from "./constants.ts";
import { listAgents, listModels, listSessions } from "./inventory.ts";

export const ANTIGRAVITY_COMMANDS = commandProfile({
  behaviors: { goal: { prefix: "/goal" }, swarm: { prefix: "/swarm", reserved: ["board"] } },
  options: ["task", "model", "effort", "agent", "project", "mode"],
  efforts: ["none", "low", "medium", "high", "xhigh", "max"],
  resume: true,
  fork: false,
  inventory: { listModels, listSessions, listAgents },
  queries: {
    version: query([cli.Version], "text", "local"),
    help: query(["--help"], "text", "local"),
    listModels: query(["models"], "text", "account"),
    listAgents: query(["agents"], "text", "configured"),
    listSessions: query([cli.Conversations, "list"], "text", "saved", "--limit"),
    listMcpServers: query(["mcp", "list"], "text", "configured"),
    listPlugins: query(["plugin", "list", "--json"], "json", "configured"),
    usage: query(["usage", "--json"], "json", "quota"),
    serverStatus: query(["server", "status"], "text", "local"),
    remoteStatus: query(["remote-control", "status"], "text", "local"),
  },
  interactive(request) {
    const args: string[] = [];
    if (request.model) args.push(cli.Model, request.model);
    if (request.effort) args.push(cli.Effort, request.effort);
    if (request.agent) args.push(cli.Agent, request.agent);
    if (request.project) args.push("--project", request.project);
    if (request.mode) args.push(cli.Mode, request.mode);
    if (request.action !== "start") args.push(request.session === "latest" ? cli.Continue : `${cli.Conversation}=${request.session.id}`);
    if (request.task !== undefined) args.push(`${cli.PromptInteractive}=${request.task}`);
    return args;
  },
});
