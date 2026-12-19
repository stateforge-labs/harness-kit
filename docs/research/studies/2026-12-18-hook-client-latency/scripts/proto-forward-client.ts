// Prototype of the AOT hook client in the "agent forwards" design (benchmark only): stdin -> unix socket -> stdout. Fail-open: {}.
import { connect } from "node:net";

const harness = process.argv[2] ?? "claude";
const socket = process.env.PROTO_SOCKET ?? "";
const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const body = Buffer.concat(chunks).toString("utf8");
const out = await new Promise<string>((done) => {
  const timer = setTimeout(() => done("{}"), 2000);
  let buf = "";
  const conn = connect(socket, () => conn.write(`${JSON.stringify({ op: "hook", harness, body })}\n`));
  conn.on("data", (d) => {
    buf += d.toString();
    const end = buf.indexOf("\n");
    if (end < 0) return;
    clearTimeout(timer);
    conn.destroy();
    try {
      const r = JSON.parse(buf.slice(0, end)) as { status: number; body: string };
      done(r.status === 200 ? r.body.trim() : "{}");
    } catch {
      done("{}");
    }
  });
  conn.on("error", () => { clearTimeout(timer); done("{}"); });
});
process.stdout.write(`${out}\n`);
