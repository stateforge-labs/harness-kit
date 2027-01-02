import { commandProfile, query } from "../core/commands.ts";
import { CodexCli as cli } from "./constants.ts";
import { listModels } from "./inventory.ts";

export const CODEX_COMMANDS = commandProfile({
  behaviors: { goal: { prefix: "/goal", reserved: ["edit", "pause", "resume", "clear"] } },
  options: ["task", "model", "effort", "profile"],
  accepts: { profile: value => /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(value) },
  efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  resume: true,
  fork: true,
  inventory: { listModels },
  queries: {
    version: query([cli.Version], "text", "local"),
    help: query(["--help"], "text", "local"),
    listModels: query(["debug", "models", "--bundled"], "json", "bundled"),
    listMcpServers: query(["mcp", "list", cli.Json], "json", "configured"),
    listPlugins: query(["plugin", "list", cli.Json], "json", "configured"),
    listFeatures: query(["features", "list"], "text", "local"),
    authStatus: query(["login", "status"], "text", "account"),
  },
  interactive(request) {
    const args: string[] = [];
    if (request.action !== "start") args.push(request.action);
    args.push(cli.NoDaemon);
    if (request.profile) args.push("--profile", request.profile);
    if (request.model) args.push(cli.Model, request.model);
    if (request.effort) args.push(cli.Config, `${cli.ReasoningEffortKey}=${JSON.stringify(request.effort)}`);
    const positionals: string[] = [];
    if (request.action !== "start") {
      if (request.session === "latest") args.push("--last");
      else positionals.push(request.session.id);
    }
    if (request.task !== undefined) positionals.push(request.task);
    if (positionals.length) args.push("--", ...positionals);
    return args;
  },
});
