/** The part of the OpenCode library this child uses, as it is read structurally. */
export type LibraryContent = { readonly type: "text"; readonly text: string } | { readonly type: "file"; readonly uri: string; readonly mime: string };

/** `truncated: false` keeps the library from cutting a result itself and writing the whole of it to a file. */
export interface ToolOutcome {
  readonly content: readonly LibraryContent[];
  readonly metadata: { readonly truncated: false };
}

export interface ModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant: string;
}

export interface LibraryTool {
  readonly name: string;
  readonly description: string;
  readonly input: unknown;
  readonly options: { readonly codemode: false };
  readonly execute: (input: unknown, context: ToolContext) => Promise<ToolOutcome>;
}

export interface ToolContext {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface ToolDraft {
  list(): readonly { readonly id: string }[];
  remove(id: string): void;
  add(tool: LibraryTool): void;
}

export interface SystemPart {
  readonly type: string;
  readonly text: string;
}

export interface ContextEvent {
  readonly tools: Record<string, unknown>;
  readonly system: SystemPart[];
  readonly messages: { readonly role: string }[];
}

export interface RetryEvent {
  readonly attempt: number;
  readonly error: { readonly retryAfterMs?: number };
  decision: { readonly retry: boolean; readonly delay?: number };
}

export interface RequestEvent {
  readonly kind: string;
  readonly request: Request;
  response?: Response;
}

export interface ExecutionEvent {
  readonly tool: string;
}

export interface PluginContext {
  readonly tool: {
    transform(edit: (draft: ToolDraft) => void): Promise<unknown>;
    hook(name: "execute.before", hook: (event: ExecutionEvent) => void): Promise<unknown>;
    list(): Promise<readonly { readonly id: string }[]>;
  };
  readonly session: {
    hook(name: "context" | "compaction", hook: (event: ContextEvent) => void): Promise<unknown>;
    hook(name: "retry", hook: (event: RetryEvent) => void): Promise<unknown>;
    hook(name: "http.request", hook: (event: RequestEvent) => Promise<void>): Promise<unknown>;
  };
}

export interface Plugin {
  readonly id: string;
  readonly setup: (context: PluginContext) => Promise<void>;
}

export interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: string;
}

export interface LibraryEvent {
  readonly type: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

interface Location {
  readonly directory: string;
}

export interface SessionData {
  readonly info: Readonly<Record<string, unknown>>;
  readonly messages: readonly Readonly<Record<string, unknown>>[];
}

export interface Library {
  readonly experimental: {
    readonly session: {
      export(input: { readonly sessionID: string }): Promise<SessionData>;
      import(data: SessionData): Promise<unknown>;
    };
  };
  readonly events: { subscribe(): AsyncIterable<LibraryEvent> };
  readonly plugin: { list(input: { readonly location: Location }): Promise<{ readonly data: readonly { readonly id: string; readonly state: { readonly status: string } }[] }> };
  readonly agent: { list(input: { readonly location: Location }): Promise<{ readonly data: readonly { readonly id: string; readonly permissions: readonly PermissionRule[] }[] }> };
  readonly sessions: {
    create(input: { readonly location: Location; readonly agent: string; readonly model?: ModelRef }): Promise<{ readonly id: string }>;
    prompt(input: { readonly sessionID: string; readonly text: string }): Promise<unknown>;
    interrupt(input: { readonly sessionID: string }): Promise<unknown>;
  };
  close(): Promise<void>;
}

export interface LibraryModule {
  readonly OpenCode: { create(options: Readonly<Record<string, unknown>>): Promise<Library> };
}
