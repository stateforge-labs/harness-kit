// A stand-in model on 127.0.0.1 that keeps what each model request carried.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  readonly beta: readonly string[];
  readonly body: Readonly<Record<string, unknown>>;
}

const MESSAGES_PATH = "/v1/messages";
const BETA_HEADER = "anthropic-beta";

const frame = (event: unknown): string => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`;

/** Answers model request number n with `scripts[n]`, and with the last script after that. */
export async function recordingMessagesApi(scripts: readonly (readonly unknown[])[]) {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST" || (req.url ?? "").split("?")[0] !== MESSAGES_PATH) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      const beta = String(req.headers[BETA_HEADER] ?? "").split(",");
      requests.push({ beta, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      const script = scripts[Math.min(requests.length, scripts.length) - 1] ?? [];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(script.map(frame).join(""));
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
