/** The numbers and words of a child process tree that an agent engine starts. */
export const TreeProcess = {
  StderrBytes: 8192,
  PollMs: 50,
  KillAfterMs: 2500,
  GiveUpMs: 6000,
  Stdio: ["pipe", "pipe", "pipe"],
  WindowsPlatform: "win32",
  ExitEvent: "exit",
  CloseEvent: "close",
  ErrorEvent: "error",
  DataEvent: "data",
  Signal: { Kill: "SIGKILL", Probe: 0 },
} as const;
