export const HookEvent = {
  SessionStart: "session.context",
  Prompt: "session.prompt",
  BeforeTool: "tool.execute.before",
  AfterTool: "tool.execute.after",
  Stop: "session.experimental.idle",
} as const;

export const HookValue = {
  Agent: "build",
  Provider: "account",
  Delivery: "steer",
  Completed: "completed",
  MessagePrefix: "prompt-",
  ContextLabel: "Hook additional context: ",
  ContextGap: "\n\n",
} as const;
