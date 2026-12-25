// A stdio MCP server with the tools named in the third argument, split by "|", which appends each called tool to the file of the second.
const fs = require("node:fs");
const [log, names] = process.argv.slice(2);
const tools = names.split("|").map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }));

function resultOf(method, params) {
  if (method === "initialize") return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stdio", version: "1.0.0" } };
  if (method === "tools/list") return { tools };
  if (method === "tools/call") {
    fs.appendFileSync(log, `${params.name}\n`);
    return { content: [{ type: "text", text: "done" }] };
  }
  return {};
}

function answer(line) {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: resultOf(message.method, message.params ?? {}) })}\n`);
}

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop();
  lines.filter((line) => line !== "").forEach(answer);
});
