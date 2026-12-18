export const AGENT = {
  DirName: "harness-hooks",
  DefaultTmp: "/tmp",
  SocketName: "agent.sock",
  LockName: "start.lock",
  StateName: "harness-hooks",
  CurrentName: "current",
  BinName: "bin",
  WrapperName: "harness-hooks",
  AgentCommand: "agent",
  OpToken: "token",
  OpForget: "forget",
  NoticePrefix: "notice-",
  NoSession: "none",
  DirMode: 0o700,
  FileMode: 0o600,
  UnsafeModeBits: 0o077,
  ReplyMaxBytes: 16 * 1024,
  RetryMs: 40,
  ForgetWaitMs: 1000,
  LockStaleMs: 10_000,
  NoticeKeepMs: 2 * 86_400_000,
  SessionKeyMax: 100,
  /** A JWT: base64url segments and dots. Anything else is not put in a header. */
  ReasonInsecureUrl: "insecure_url",
  /** The agent's `reason` is shown in a notice, so only a short word of lowercase letters and underscores is taken. */
  ReasonPattern: /^[a-z_]{1,32}$/,
  AuthorizationPattern: /^Bearer [A-Za-z0-9._~+/=-]+$/,
} as const;

/** The one line a hook shows when there is no login. */
export const NOT_LOGGED_IN_NOTICE = "harness-hooks: not logged in; run 'harness-hooks login'";

/** What a hook shows when there is no token for another reason than "not logged in" (the agent is down, the URL is not https, a timeout). */
export const loginUnavailableNotice = (reason: string): string => `harness-hooks: login unavailable (${reason})`;

/** The notice for a failed token request: "log in" only when a login helps (not logged in, or the provider refused the stored login), else "login unavailable". */
export const noLoginNotice = (got: { reason: string; definitive?: boolean }): string =>
  got.reason === "not_logged_in" || (got.reason === "refresh_failed" && got.definitive === true) ? NOT_LOGGED_IN_NOTICE : loginUnavailableNotice(got.reason);
