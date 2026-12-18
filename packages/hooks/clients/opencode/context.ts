import type { HookArea } from "./hooks.ts";

type HookFn = (input: unknown) => Promise<void>;

export type PluginContext = Record<HookArea, { hook(name: string, fn: HookFn): unknown }> & {
  client?: {
    app?: { log?(input: { body: { service: string; level: string; message: string } }): unknown };
    tui?: { showToast?(input: { body: { message: string; variant: string } }): unknown };
  };
  session: { synthetic?(input: { sessionID: string; text: string }): Promise<unknown> };
  event: { subscribe(filter: undefined, options: Record<string, never>): Promise<AsyncIterable<{ type?: unknown; data?: unknown }>> };
};
