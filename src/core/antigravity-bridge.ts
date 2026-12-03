import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool as ApiTool } from "@anthropic-ai/sdk/resources/messages";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ToolSchema, type CallToolResult, type ContentBlock } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { errorMessage, fail, ok, type Result } from "../config";
import type { ToolResult } from "./tools/registry";

type BridgeInput = {
  specs: ApiTool[];
  historyDir: string;
  run: (name: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<Result<ToolResult>>;
  signal: AbortSignal;
  system: string;
};

type Bridge = {
  agent: string;
  geminiHome: string;
  cwd: string;
  mcpServer: { name: string; url: string; token: string };
  close: () => Promise<void>;
};

const agent = "orca-tools";
const serverName = "orca";
const denied = ["read_file", "write_file", "command", "unsandboxed", "read_url", "execute_url", "download_url"];

function content(result: ToolResult): ContentBlock[] {
  if (typeof result === "string") return [{ type: "text", text: result }];
  return result.map(block => {
    if (block.type === "text") return { type: "text", text: block.text };
    const src = block.source;
    switch (src.type) {
      case "base64": return { type: "image", data: src.data, mimeType: src.media_type };
      case "url": return { type: "text", text: src.url };
      case "file": return { type: "text", text: `Provider image file: ${src.file_id}` };
    }
  });
}

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function privateHome(bridge: Omit<Bridge, "close">, source: string, input: BridgeInput, names: string[]): void {
  const config = join(bridge.geminiHome, "config");
  const runtime = join(bridge.geminiHome, "antigravity-cli");
  mkdirSync(join(config, "agents"), { recursive: true, mode: 0o700 });
  mkdirSync(runtime, { mode: 0o700 });
  mkdirSync(bridge.cwd, { mode: 0o700 });
  const native = join(source, "antigravity-cli");
  for (const name of ["brain", "conversations"]) {
    const target = join(input.historyDir, name);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    symlinkSync(target, join(runtime, name), "dir");
  }
  for (const name of ["installation_id", "jetski_state.pbtxt"]) {
    const target = join(native, name);
    if (existsSync(target)) symlinkSync(target, join(runtime, name), "file");
  }
  const { name, url, token } = bridge.mcpServer;
  writeFileSync(join(config, "mcp_config.json"), JSON.stringify({
    mcpServers: { [name]: { url, headers: { Authorization: `Bearer ${token}` }, enabledTools: names,
      tools: Object.fromEntries(names.map(tool => [tool, { eager: true }])) } },
  }), { mode: 0o600 });
  writeFileSync(join(runtime, "settings.json"), JSON.stringify({
    agentMode: "", toolPermission: "request-review",
    permissions: { deny: denied.map(action => `${action}(*)`), allow: names.map(tool => `mcp(${name}/${tool})`) },
  }), { mode: 0o600 });
  writeFileSync(join(config, "agents", `${agent}.md`), [
    "---", `name: ${agent}`, "description: Orca conversation tools", "mainAgent: true", "subagent: false",
    "tools: [read_file]", "inheritMcp: true", "---", input.system,
    `Use the ${name} MCP server for tools. Its available tools are ${names.join(", ")}.`,
  ].join("\n"), { mode: 0o600 });
}

export function geminiSourceHome(): string {
  const configured = z.string().min(1).safeParse(process.env.ORCA_GEMINI_HOME);
  return configured.success ? configured.data : join(homedir(), ".gemini");
}

export async function openGeminiBridge(input: BridgeInput, source: string): Promise<Result<Bridge>> {
  if (input.signal.aborted) return fail("Gemini turn was cancelled.");
  const tools = input.specs.map(spec => ToolSchema.safeParse({ name: spec.name, description: spec.description, inputSchema: spec.input_schema }));
  const catalog = tools.flatMap(parsed => parsed.success ? [parsed.data] : []);
  if (catalog.length !== tools.length) return fail("Gemini could not load the Orca tool definitions.");
  const allowed = new Set(catalog.map(tool => tool.name));
  const controller = new AbortController();
  const turn = AbortSignal.any([input.signal, controller.signal]);
  const token = crypto.randomUUID();
  let pending: Promise<unknown> = Promise.resolve();
  let listener: Bun.Server<undefined> | null = null;
  let home: string | null = null;
  let closing: Promise<void> | null = null;
  async function close(): Promise<void> {
    closing ??= dispose();
    await closing;
  }
  async function dispose(): Promise<void> {
    input.signal.removeEventListener("abort", cancel);
    controller.abort();
    const current = listener;
    listener = null;
    if (current !== null) await current.stop(true);
    if (home !== null) { rmSync(home, { recursive: true, force: true }); home = null; }
  }
  function cancel(): void { void close().catch(() => {}); }
  try {
    home = mkdtempSync(join(tmpdir(), "orca-gemini-"));
    listener = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.hostname !== "127.0.0.1" || url.pathname !== "/mcp" || request.headers.has("origin") ||
          request.headers.get("authorization") !== `Bearer ${token}` || turn.aborted) return new Response(null, { status: 403 });
        if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
        const server = new Server({ name: "orca", version: "1" }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: catalog }));
        server.setRequestHandler(CallToolRequestSchema, async (call, extra) => {
          const { name, arguments: args } = call.params;
          if (!allowed.has(name)) return toolError("Tool unavailable for this agent.");
          const signal = AbortSignal.any([turn, request.signal, extra.signal]);
          const result = pending.then(async () => {
            if (signal.aborted) return toolError("Gemini tool call was cancelled.");
            const outcome = await input.run(name, args ?? {}, signal);
            return outcome.ok ? { content: content(outcome.data) } : toolError(outcome.error);
          }).catch((error: unknown) => toolError(errorMessage(error)));
          pending = result;
          return await result;
        });
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        try {
          await server.connect(transport);
          return await transport.handleRequest(request);
        } finally { await server.close(); }
      },
    });
    const bridge = {
      geminiHome: home, agent, cwd: join(home, "workspace"),
      mcpServer: { name: serverName, url: new URL("/mcp", listener.url).href, token },
    };
    privateHome(bridge, source, input, [...allowed]);
    input.signal.addEventListener("abort", cancel, { once: true });
    return ok({ ...bridge, close });
  } catch (error) {
    await close();
    return fail(`Could not prepare Gemini’s Orca tools: ${errorMessage(error)}`);
  }
}
