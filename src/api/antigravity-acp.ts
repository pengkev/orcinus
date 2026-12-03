import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { fail, ok, parseJson, type Result } from "../config/result";
import { agyOutput } from "./auth/antigravity";
import type { AntigravityTurn, AntigravityReply } from "./antigravity-turn";

type Configuration = { geminiDir: string; agentName: string; toolNames: string[] };

const envelope = z.object({
  jsonrpc: z.literal("2.0"), method: z.string().optional(), params: z.unknown().optional(),
  id: z.union([z.number(), z.string()]).optional(), result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});
const init = z.object({ protocolVersion: z.literal(1), agentCapabilities: z.object({ loadSession: z.boolean().optional() }) });
const session = z.object({ sessionId: z.string().trim().min(1).optional() });
const event = z.object({ sessionId: z.string(), update: z.looseObject({ sessionUpdate: z.string(), content: z.unknown().optional() }) });
const toolCall = z.object({ toolCallId: z.string().min(1), name: z.string(), kind: z.literal("other"), args: z.record(z.string(), z.unknown()) });
const permission = z.object({
  sessionId: z.string(), toolCall,
  options: z.array(z.object({ optionId: z.string().min(1), kind: z.string() })),
});
const permissionSession = z.object({ sessionId: z.string() });
const chunk = z.object({ type: z.string(), text: z.string().optional() });
const complete = z.object({ stopReason: z.string() });
const invalid = "Google’s CLI returned an invalid ACP response. Update agy and retry.";
const cancelled = "Gemini turn was cancelled.";
const startupMarkers = ["⚠ failed to construct executor:", "⚠️ failed to construct executor:"];

export async function runAntigravityAcp(turn: AntigravityTurn, searchPath: string, config: Configuration): Promise<Result<AntigravityReply>> {
  if (turn.signal.aborted) return fail(cancelled);
  const binary = searchPath.length === 0 ? null : Bun.which("agy", { PATH: searchPath });
  if (binary === null) return fail("Gemini requires Google's agy CLI on PATH.");
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 30_000);
  const stopped = () => turn.signal.aborted || deadline.signal.aborted;
  const interrupted = () => fail(deadline.signal.aborted ? "Google’s CLI timed out opening the guarded Gemini session." : cancelled);
  try {
    const proc = Bun.spawn([binary, "acp", "--gemini-dir", config.geminiDir, "--agent", config.agentName, "--stdio"], {
      cwd: turn.cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore", detached: true,
    });
    const output = agyOutput(proc, deadline.signal);
    const lines = output.lines(16 * 1024 * 1024);
    let nextId = 0;
    let text = "";
    let emptyReply = "Gemini completed the turn without returning an answer.";
    let streaming = false;
    let sessionId = turn.conversationId;
    let prompting = false;
    const authorized = new Set(config.toolNames.map(name => "mcp_orca_" + name));
    const observed = new Set<string>();
    const pending = new Map<string, z.infer<typeof toolCall>>();
    async function send(data: object): Promise<void> {
      await proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
      await proc.stdin.flush();
    }
    const cancel = (): void => {
      output.finishWithin(300);
      if (prompting && sessionId !== null) send({ method: "session/cancel", params: { sessionId } }).catch(() => {});
    };
    turn.signal.addEventListener("abort", cancel, { once: true });
    async function request(method: string, params: object): Promise<Result<unknown>> {
      if (stopped()) return interrupted();
      const id = ++nextId;
      await send({ id, method, params });
      for (;;) {
        const line = await lines.next();
        if (stopped()) return interrupted();
        if (line.done === true) return fail("Google’s CLI closed before completing " + method + ". Open /gemini for diagnostics.");
        if (line.value === null) return fail("Google’s CLI exceeded the maximum output for this turn.");
        const json = parseJson(line.value);
        const parsed = json.ok ? envelope.safeParse(json.data) : null;
        if (parsed === null || !parsed.success) return fail(invalid);
        const rpc = parsed.data;
        if (rpc.method === undefined) {
          if (rpc.id !== id) return fail(invalid);
          if (rpc.error !== undefined) {
            if (rpc.error.code === -32000 || /UNAUTHENTICATED|authentication required|sign.in required/i.test(rpc.error.message))
              return fail("Google requires sign-in. Run /login gemini <name> for the selected account.");
            if (method === "session/set_config_option") return fail("Google rejected the selected Gemini model. Choose an available model with /model.");
            return fail("Google’s CLI failed " + method + " (ACP " + String(rpc.error.code) + "). Open /gemini for diagnostics.");
          }
          return rpc.result === undefined ? fail(invalid) : ok(rpc.result);
        }
        if (rpc.id !== undefined) {
          if (rpc.method === "session/request_permission") {
            const req = permission.safeParse(rpc.params);
            let decision: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } = { outcome: "cancelled" };
            if (method === "session/prompt" && req.success && req.data.sessionId === sessionId) {
              const call = req.data.toolCall;
              const original = pending.get(call.toolCallId);
              pending.delete(call.toolCallId);
              const once = req.data.options.find(option => option.kind === "allow_once");
              if (original !== undefined && original.name === call.name && isDeepStrictEqual(original.args, call.args) && once !== undefined &&
                  req.data.options.filter(option => option.optionId === once.optionId).length === 1)
                decision = { outcome: "selected", optionId: once.optionId };
            }
            if (decision.outcome === "cancelled" && method === "session/prompt" && permissionSession.safeParse(rpc.params).data?.sessionId === sessionId)
              emptyReply = "Gemini requested a tool call Orca could not approve. Retry using Orca’s tools.";
            await send({ id: rpc.id, result: { outcome: decision } });
          } else await send({ id: rpc.id, error: { code: -32601, message: "Unsupported client method" } });
        } else if (method === "session/prompt" && rpc.method === "session/update") {
          const update = event.safeParse(rpc.params);
          if (!update.success || update.data.sessionId !== sessionId) return fail(invalid);
          const value = update.data.update;
          if (value.sessionUpdate === "tool_call" && typeof value.toolCallId === "string") {
            const call = toolCall.safeParse(value);
            const key = value.toolCallId;
            if (observed.has(key)) pending.delete(key);
            else {
              observed.add(key);
              if (call.success && authorized.has(call.data.name)) pending.set(key, call.data);
            }
          }
          if (value.sessionUpdate === "tool_call_update" && typeof value.toolCallId === "string" &&
              (value.status === "completed" || value.status === "failed" || (value.name !== undefined && value.name !== pending.get(value.toolCallId)?.name)))
            pending.delete(value.toolCallId);
          if (update.data.update.sessionUpdate !== "agent_message_chunk") continue;
          const content = chunk.safeParse(update.data.update.content);
          if (!content.success) return fail(invalid);
          if (content.data.type !== "text") continue;
          if (content.data.text === undefined) return fail(invalid);
          text += content.data.text;
          if (streaming) turn.onText(content.data.text);
          else if (startupMarkers.some(marker => text.startsWith(marker)))
            return fail("Google could not start Orca’s guarded agent. Check its custom agent and tool configuration before retrying.");
          else if (!startupMarkers.some(marker => marker.startsWith(text))) {
            streaming = true;
            turn.onText(text);
          }
        }
      }
    }
    try {
      const initialized = await request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "orca", version: "1" } });
      if (!initialized.ok) return initialized;
      const capabilities = init.safeParse(initialized.data);
      if (!capabilities.success) return fail(invalid);
      if (sessionId !== null && capabilities.data.agentCapabilities.loadSession !== true) return fail("This agy version cannot resume the guarded Gemini conversation.");
      const opened = sessionId === null
        ? await request("session/new", { cwd: turn.cwd, mcpServers: [] })
        : await request("session/load", { cwd: turn.cwd, mcpServers: [], sessionId });
      if (!opened.ok) return opened;
      const ready = session.safeParse(opened.data);
      if (!ready.success || (sessionId !== null && ready.data.sessionId !== undefined && ready.data.sessionId !== sessionId)) return fail(invalid);
      sessionId ??= ready.data.sessionId ?? null;
      if (sessionId === null) return fail(invalid);
      if (turn.model !== null) {
        const selected = await request("session/set_config_option", { sessionId, configId: "model", value: turn.model });
        if (!selected.ok) return selected;
      }
      clearTimeout(timer);
      prompting = true;
      const reply = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: turn.prompt }] });
      if (!reply.ok) return reply;
      const result = complete.safeParse(reply.data);
      if (!result.success) return fail(invalid);
      if (result.data.stopReason !== "end_turn") return fail("Google stopped the Gemini turn (" + result.data.stopReason + ").");
      if (text.trim().length === 0) return fail(emptyReply);
      if (startupMarkers.some(marker => marker.startsWith(text))) turn.onText(text);
      return ok({ conversationId: sessionId, text });
    } finally {
      turn.signal.removeEventListener("abort", cancel);
      output.finishWithin(500);
      try { await proc.stdin.end(); } catch {}
      await output.close();
    }
  } catch {
    return stopped() ? interrupted() : fail("Could not start or communicate with Google's agy CLI.");
  } finally { clearTimeout(timer); }
}
