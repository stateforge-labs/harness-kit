// A stand-in model on 127.0.0.1 that keeps what each model request carried.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  readonly key: string;
  readonly beta: readonly string[];
  readonly body: Readonly<Record<string, unknown>>;
}

const MESSAGES_PATH = "/v1/messages";
const BETA_HEADER = "anthropic-beta";
const KEY_HEADER = "x-api-key";
const ID_SUFFIX = "000000000000000000000001";

const frame = (event: unknown): string => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`;

/** The stream as the answer number `n` of a model: the program counts turns by message and tool call ids. */
export function numbered(n: number, stream: readonly unknown[]): readonly unknown[] {
  return JSON.parse(JSON.stringify(stream).replaceAll(ID_SUFFIX, `${n}${ID_SUFFIX}`)) as readonly unknown[];
}

/** A wait in a script: what comes after it is not sent before it settles. */
export type Wait = () => Promise<void>;

const isWait = (part: unknown): part is Wait => typeof part === "function";

async function play(res: ServerResponse, script: readonly unknown[]): Promise<void> {
  for (const part of script) {
    if (isWait(part)) await part();
    else res.write(frame(part));
  }
  res.end();
}

/** Answers model request number n with `scripts[n]`, and with the last script after that. A function in a script is a wait. `asked` runs while a request waits for its answer. */
export async function recordingMessagesApi(scripts: readonly (readonly unknown[])[], asked: () => Promise<void> = () => Promise.resolve()) {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      if (req.method !== "POST" || (req.url ?? "").split("?")[0] !== MESSAGES_PATH) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      const beta = String(req.headers[BETA_HEADER] ?? "").split(",");
      requests.push({ key: String(req.headers[KEY_HEADER] ?? ""), beta, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      await asked();
      const script = scripts[Math.min(requests.length, scripts.length) - 1] ?? [];
      res.writeHead(200, { "content-type": "text/event-stream" });
      await play(res, script);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return { baseUrl: `http://127.0.0.1:${port}`, requests, close };
}
