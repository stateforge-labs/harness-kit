export const Command = {
  Hook: "hook",
  Agent: "agent",
  Login: "login",
  Logout: "logout",
  Status: "status",
  Warm: "warm",
  InstallHelper: "install-helper",
  Version: "version",
} as const;

/** The commands that run the G12 CLI. */
export const CLI_COMMANDS: ReadonlySet<string> = new Set([Command.Agent, Command.Login, Command.Logout, Command.Status, Command.Warm]);

export const PRODUCT = "harness-hooks";
export const OP_HOOK = "hook";
export const OP_FORGET = "forget";
export const HARNESS_PATTERN = /^[a-z0-9-]{1,32}$/;
export const EMPTY_ANSWER = "{}";
export const EXIT_OK = 0;
export const USAGE = `usage: ${PRODUCT} hook <harness> [<Event>]`;
/** Bun marks the files inside a compiled executable with this path prefix. */
export const COMPILED_PREFIX = "/$bunfs/";
export const FAIL_CLOSED_HARNESSES = { claude: "claude", codex: "codex", antigravity: "antigravity" } as const;
export const SESSION_START = "SessionStart";
export const HTTP_OK = 200;
export const HTTP_UNAUTHORIZED = 401;
export const HTTP_FORBIDDEN = 403;
/** Left for the direct call when the agent cannot be reached. */
export const DIRECT_BUDGET_MS = 1500;
export const DIRECT_LOCK_NAME = "direct.lock";
export const DIRECT_LOCK_POLL_MS = 25;
/** An agent that answers `bad_request` to op `hook` is older than this client: the direct call replaces it. */
export const REASON_BAD_REQUEST = "bad_request";
/** Reasons that mean "no login": they get the once-per-session notice. */
export const NOTICE_REASONS: ReadonlySet<string> = new Set(["not_logged_in", "refresh_failed", "insecure_url"]);
export const ReplyStatus = { Reply: "reply", Down: "down", Broken: "broken", Late: "late" } as const;
