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
  StoreGraceMs: 10_000,
} as const;

export const RunMessage = {
  EffortUnmeasuredModel: "this model was never measured with an effort word; run it without one",
  EffortNotOfModel: "this model has no such effort word",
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
  StreamBroken: "OpenCode stopped telling what happens in the run",
  BadSchema: "the output schema is no JSON Schema that can be checked",
  UnheldSchema: "the output schema uses a keyword that the check of this harness does not carry out",
  TooManyTries: "the OpenCode child tried one model message more often than a run allows",
  StopHookBroken: "a stop check of the run gave no sound answer",
  NodeRefused: "the OpenCode child needs Node 24.15 or later, up to 26: the program reports",
  NoNodeVersion: "no version",
  ManagedConfig: "a system-wide OpenCode configuration would be read whatever the run says; remove it to run:",
  AnswerTooLarge: "The call itself went well. Its result is too large for this harness to carry, so it is not shown.",
  FailureTooLarge: "The call failed, and what it said is too large for this harness to carry.",
  NeedsModel: "an OpenCode run needs a model: it has no default",
  NeedsKey: "the environment of an OpenCode run carries no api key",
  NoBuiltins: "an OpenCode agent run has no built-in tools: ask for builtins off",
  NotPlanned: "the OpenCode child is planned from the options and started only by a run",
} as const;

export const RunField = {
  Model: "model",
  Builtins: "tools.builtins",
  Settings: "tools.settings",
  OutputSchema: "outputSchema",
  Key: "credential.key",
  Mcp: "tools.mcp",
  Checkpoint: "resume.checkpoint",
  HarnessOptions: "harnessOptions",
} as const;

export const PlanFacts = {
  Entry: "OpenCode.create",
  Note: "OpenCode runs in a child process and is loaded there on the first start",
} as const;

export const StepEvent = {
  Compacted: "session.compaction.ended",
  InputStarted: "session.tool.input.started",
  Called: "session.tool.called",
  TextDelta: "session.text.delta",
  Text: "session.text.ended",
  Ended: "session.step.ended",
  Started: "session.step.started",
} as const;

export const RefusedReason = { UnknownTool: "tool-not-of-this-run" } as const;

export const McpClient = {
  Info: { name: "harness-adapters", version: "1.0.0" },
  Authorization: "authorization",
  Bearer: "Bearer ",
  NameLimit: 128,
  CallTimeoutMs: 2_147_483_647,
  CallMethod: "tools/call",
} as const;

export const McpBlock = { Text: "text", Image: "image", Resource: "resource", Link: "resource_link", PlainText: "text/plain" } as const;

export const McpOutput = { CharsPerToken: 4 } as const;

export const McpMessage = {
  NoValidator: "an output schema needs the optional peer dependency @modelcontextprotocol/sdk",
  NotInstalled: "an MCP server needs the optional peer dependency @modelcontextprotocol/sdk",
  HttpOnly: "an OpenCode agent run reaches MCP servers over HTTP only",
  BearerMissing: "the closed environment carries no value for an endpoint bearer",
  ServerFailed: "the MCP server could not be used",
  RepeatedPage: "the server gave the same page of tools twice",
  NameTooLong: "the name of a tool is longer than",
  BadCall: "this call names no tool of the run, or its input is not an object",
  CallFailed: "the tool call failed",
  CallWentWell: "The call itself went well.",
  CannotCarry: "This harness cannot carry these parts of the result, so they are not shown",
  NoContent: "(the tool returned no content)",
  Link: "A link:",
  UnknownFile: "a file of no named kind",
  UnknownBlock: "a part of no named kind",
} as const;

export const ManagedConfig = ["/etc/opencode/opencode.json", "/etc/opencode/opencode.jsonc"] as const;

export const NodeRange = { OldestMajor: 24, OldestMinor: 15, NewestMajor: 26, Prefix: "v", Separator: ".", Flag: "--version", LimitMs: 30_000 } as const;

export const Finishing = {
  Description: "Gives the final output of this run. Call it once, with the whole output as its input, when the work is done.",
  Accepted: "The output is accepted.",
  Refused: "The output does not fit the schema",
  AlreadyGiven: "The output of this run was already given.",
} as const;

export const ModelError = { Auth: "provider.auth", Quota: "provider.quota", RateLimit: "provider.rate-limit", OverloadedStatus: 529 } as const;

/** What the parent says to a child that asks before a model request. */
export const Asked = { Send: "send", Hold: "hold", Overtried: "overtried" } as const;
export type Asked = (typeof Asked)[keyof typeof Asked];

/** How an output schema is read: the check knows draft 07, ignores newer keywords and, with `$async`, lets every input pass. */
export const SchemaWords = {
  Unheld: new Set(["prefixItems", "unevaluatedProperties", "unevaluatedItems", "dependentSchemas", "dependentRequired", "minContains", "maxContains", "$dynamicRef", "$recursiveRef", "$async"]),
  Named: new Set(["properties", "patternProperties", "$defs", "definitions", "dependencies"]),
  Data: new Set(["const", "enum", "default", "examples"]),
} as const;
