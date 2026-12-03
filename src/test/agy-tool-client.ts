import { createInterface } from "node:readline";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

const argv = process.argv.slice(2);
if (!argv.includes("acp") || !argv.includes("--agent") || !argv.includes("--gemini-dir")) throw new Error("expected a tool-restricted ACP agent");
const directory = argv[argv.indexOf("--gemini-dir") + 1];
if (directory === undefined) throw new Error("missing Gemini directory");
const saved = z.object({ mcpServers: z.object({ orca: z.object({ url: z.url(), headers: z.record(z.string(), z.string()) }) }) });
const server = saved.parse(await Bun.file(join(directory, "config/mcp_config.json")).json()).mcpServers.orca;
const sessionId = "gemini-with-hooks";
const reply = (id: number, result: unknown): void => { console.log(JSON.stringify({ jsonrpc: "2.0", id, result })); };
for await (const line of createInterface({ input: process.stdin })) {
  const msg = z.object({ id: z.number(), method: z.string() }).parse(JSON.parse(line));
  if (msg.method === "initialize") reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  else if (msg.method === "session/new") reply(msg.id, { sessionId });
  else if (msg.method === "session/prompt") {
    const client = new Client({ name: "agy-fixture", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
      const tools = (await client.listTools()).tools.map(tool => tool.name);
      const blocked = await client.callTool({ name: "bash", arguments: { command: "touch denied" } });
      const allowed = await client.callTool({ name: "bash", arguments: { command: "touch original" } });
      const text = JSON.stringify({ tools, blocked, allowed });
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }));
      reply(msg.id, { stopReason: "end_turn" });
    } finally { await client.close(); }
  } else throw new Error(`unexpected ACP method ${msg.method}`);
}
