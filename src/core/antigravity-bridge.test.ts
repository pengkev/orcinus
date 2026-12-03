import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { fail, ok } from "../config";
import { openGeminiBridge } from "./antigravity-bridge";

test("Gemini gets only this turn's Orca tools and this conversation's own Gemini history", async () => {
  const source = mkdtempSync(join(tmpdir(), "orca-bridge-source-"));
  const controller = new AbortController();
  const called: string[] = [];
  let inFlight = 0;
  let highWater = 0;
  const archive = join(source, "antigravity-cli", "conversations");
  const historyDir = join(source, "conversation-data", "personal");
  mkdirSync(archive, { recursive: true });
  mkdirSync(join(source, "config"), { recursive: true });
  writeFileSync(join(source, "config", "mcp_config.json"), '{"mcpServers":{"external":{}}}');
  writeFileSync(join(archive, "history"), "previous conversation");
  const result = await openGeminiBridge({
    historyDir, system: "Work on the current task.", signal: controller.signal,
    specs: [{ name: "read", description: "Read a file", input_schema: { type: "object" } }],
    run: async (name, args) => {
      called.push(name);
      highWater = Math.max(++inFlight, highWater);
      await Bun.sleep(10);
      --inFlight;
      return args.file === "private" ? fail("refused by hook") : ok("read complete");
    },
  }, source);
  if (!result.ok) { rmSync(source, { recursive: true }); throw new Error(result.error); }
  const bridge = result.data;
  const client = new Client({ name: "test", version: "1" });
  try {
    expect(readdirSync(bridge.cwd)).toEqual([]);
    const settings = readFileSync(join(bridge.geminiHome, "antigravity-cli", "settings.json"), "utf8");
    expect(settings).toContain("command(*)");
    expect(settings).toContain("write_file(*)");
    expect(settings).toContain("read_file(*)");
    expect(readFileSync(join(bridge.geminiHome, "config", "agents", `${bridge.agent}.md`), "utf8"))
      .toContain("tools: [read_file]\ninheritMcp: true");
    const history = join(bridge.geminiHome, "antigravity-cli", "conversations");
    expect(readlinkSync(history)).toBe(join(historyDir, "conversations"));
    expect(readdirSync(history)).toEqual([]);
    writeFileSync(join(history, "tool-chat"), "new history");
    const config = join(bridge.geminiHome, "config", "mcp_config.json");
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(readFileSync(config, "utf8")).not.toContain("external");
    const url = new URL(bridge.mcpServer.url);
    const unauthenticated = await fetch(url, { method: "POST" });
    expect(unauthenticated.status).toBe(403);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${bridge.mcpServer.token}` } },
    }));
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(["read"]);
    expect((await client.callTool({ name: "bash", arguments: {} })).isError).toBe(true);
    const [success, refusal] = await Promise.all([
      client.callTool({ name: "read", arguments: {} }),
      client.callTool({ name: "read", arguments: { file: "private" } }),
    ]);
    expect(success.content).toEqual([{ type: "text", text: "read complete" }]);
    expect(refusal).toMatchObject({ content: [{ type: "text", text: "refused by hook" }], isError: true });
    expect(called).toEqual(["read", "read"]);
    expect(highWater).toBe(1);
  } finally {
    await client.close();
    controller.abort();
    await bridge.close();
    expect(existsSync(bridge.geminiHome)).toBe(false);
    expect(readFileSync(join(archive, "history"), "utf8")).toBe("previous conversation");
    expect(readFileSync(join(historyDir, "conversations", "tool-chat"), "utf8")).toBe("new history");
    rmSync(source, { recursive: true });
  }
});

test("closing a Gemini turn aborts running tools and discards queued calls", async () => {
  const source = mkdtempSync(join(tmpdir(), "orca-bridge-source-"));
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  let calls = 0;
  const result = await openGeminiBridge({
    historyDir: join(source, "history"), specs: [{ name: "bash", input_schema: { type: "object" } }], system: "", signal: controller.signal,
    run: async (_name, _args, signal) => {
      calls++;
      started.resolve();
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      stopped.resolve();
      return fail("Stopped");
    },
  }, source);
  if (!result.ok) { rmSync(source, { recursive: true }); throw new Error(result.error); }
  const bridge = result.data;
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.mcpServer.url), {
      requestInit: { headers: { Authorization: `Bearer ${bridge.mcpServer.token}` } },
    }));
    const waiting = Promise.allSettled([client.callTool({ name: "bash" }), client.callTool({ name: "bash" })]);
    await started.promise;
    controller.abort();
    await bridge.close();
    await client.close();
    await waiting;
    await stopped.promise;
    expect(calls).toBe(1);
    expect(existsSync(bridge.geminiHome)).toBe(false);
  } finally {
    await bridge.close();
    await client.close();
    rmSync(source, { recursive: true });
  }
});
