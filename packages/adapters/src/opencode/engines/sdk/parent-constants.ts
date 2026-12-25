import { OPENCODE_SDK_VERSION } from "./constants.ts";

export const InstallPath = {
  Package: ["node_modules", "@opencode", "sdk"],
  Manifest: "package.json",
} as const;

export const InstallMessage = {
  Missing: "OpenCode could not be loaded",
  OtherVersion: "OpenCode has the version",
  Expected: `install @opencode/sdk at exactly ${OPENCODE_SDK_VERSION} and give its directory as installDir`,
} as const;

export const LaunchMessage = {
  NeedsNode: "the OpenCode child runs on Node: give the Node program as binary.path",
} as const;

export const LaunchPath = {
  Child: "./child/main",
  BinaryField: "binary.path",
  Bun: "bun",
  Version: "/v1",
  Slash: "/",
  OwnSettings: "OPENCODE",
} as const;

export const RunTiming = {
  ReadyLimitMs: 120_000,
  InterruptGraceMs: 2500,
  ExitGraceMs: 2500,
} as const;

export const RunMessage = {
  Cancelled: "the agent run was cancelled",
  SpawnFailed: "the OpenCode child could not be started",
  NeverReady: "the OpenCode child did not become ready",
  OtherTools: "the OpenCode child offers other tools than the run has",
  ForeignCall: "the OpenCode child asked for a tool that is not of this run",
  Garbled: "the OpenCode child wrote a line that is not a message of the protocol",
  OutOfPlace: "the OpenCode child sent a message that does not fit the state of the run",
  Exited: "the OpenCode child ended before the run did",
  RunFailed: "the agent run ended with an error",
  Interrupted: "the agent run was interrupted",
  NoServersYet: "this engine has no MCP servers yet",
  NeedsModel: "an OpenCode run needs a model: it has no default",
  NeedsKey: "the environment of an OpenCode run carries no api key",
  NoBuiltins: "an OpenCode agent run has no built-in tools: ask for builtins off",
  NotPlanned: "the OpenCode child is planned from the options and started only by a run",
} as const;

export const RunField = {
  Model: "model",
  Builtins: "tools.builtins",
  Key: "credential.key",
  Mcp: "tools.mcp",
  HarnessOptions: "harnessOptions",
} as const;

export const PlanFacts = {
  Entry: "OpenCode.create",
  Note: "OpenCode runs in a child process and is loaded there on the first start",
  Hooks: "hooks",
} as const;

export const StepEvent = {
  InputStarted: "session.tool.input.started",
  Called: "session.tool.called",
  Text: "session.text.ended",
  Ended: "session.step.ended",
  Started: "session.step.started",
} as const;

export const RefusedReason = { UnknownTool: "tool-not-of-this-run" } as const;
