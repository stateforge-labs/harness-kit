import { commandProfile, query } from "../core/commands.ts";
import { ClaudeCli as cli } from "./constants.ts";
import { listSessions } from "./inventory.ts";

const SUBCOMMANDS = new Set([
  "accept-program", "agents", "attach", "auth", "auto-mode", "doctor", "gateway", "help", "import", "install", "kill",
  "logs", "mcp", "plugin", "plugins", "purge", "respawn", "rm", "setup-token", "stop", "ultrareview", "update", "upgrade",
]);

export const CLAUDE_COMMANDS = commandProfile({
  behaviors: {
    goal: { prefix: "/goal", reserved: ["clear", "stop", "off", "reset", "none", "cancel"] },
    ultracode: { prefix: "ultracode:" },
  },
  options: ["task", "model", "effort", "agent", "mode"],
  accepts: { task: value => !SUBCOMMANDS.has(value.trim()) },
  efforts: ["low", "medium", "high", "xhigh", "max"],
  resume: true,
  fork: true,
  inventory: { listSessions },
  queries: {
    version: query([cli.Version], "text", "local"),
    help: query(["--help"], "text", "local"),
    listSessions: query(["agents", "--json"], "json", "active"),
    listMcpServers: query(["mcp", "list"], "text", "configured"),
    listPlugins: query(["plugin", "list", "--json"], "json", "configured"),
    authStatus: query(["auth", "status", "--json"], "json", "account"),
  },
  interactive(request) {
    const args: string[] = [];
    if (request.model) args.push(cli.Model, request.model);
    if (request.effort) args.push(cli.Effort, request.effort);
    if (request.agent) args.push("--agent", request.agent);
    if (request.mode) args.push("--permission-mode", request.mode);
    if (request.action !== "start") {
      args.push(request.session === "latest" ? "--continue" : `--resume=${request.session.id}`);
      if (request.action === "fork") args.push("--fork-session");
    }
    if (request.task !== undefined) args.push("--", request.task);
    return args;
  },
});
