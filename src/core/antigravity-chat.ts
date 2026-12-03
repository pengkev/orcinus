import { join } from "node:path";
import { z } from "zod";
import { runAntigravityAcp } from "../api/antigravity-acp";
import { runAntigravityTurn, type AntigravityTurn, type AntigravityReply } from "../api/antigravity-turn";
import { checkAntigravityProfile } from "../api/auth/antigravity-profiles";
import type { Provider } from "../api/provider";
import { errorCode, errorMessage, fail, ok, paths, type Result } from "../config";
import { writeAtomic, type Conversation } from "./conversations";
import { geminiSourceHome, openGeminiBridge } from "./antigravity-bridge";
import { ensureDataDirs } from "./bubbles";
import { ensureBuiltinSkills } from "./builtin-skills";
import { withImages } from "./images";
import { consume, format } from "./inbox";
import type { RunResult } from "./loop/agent";
import { createToolDispatch } from "./loop/dispatch";
import { onInput } from "./loop/hooks";
import type { Assembled } from "./plugins/assemble";
import type { SessionInput } from "./session";
import type { Spans } from "./spans";
import { closeInterrupted, type Transcript } from "./transcript";
import type { Message } from "./types";
import { web_search } from "./tools/web-search";

const Resume = z.array(z.object({ profile: z.string(), id: z.string().min(1), transport: z.enum(["cli", "acp"]).default("cli") }));
const failed = (error: string): RunResult => ({ status: "failed", text: "", error });
const done = (text: string): RunResult => ({ status: "done", text, error: null });
const unmanaged = (): Promise<never> => Promise.reject(new Error("Gemini chats have no Orca-managed model for plugin requests."));

export const geminiToolProvider: Provider = { name: "anthropic", complete: unmanaged, models: unmanaged };

async function readResume(file: string): Promise<Result<z.infer<typeof Resume>>> {
  let data: unknown;
  try { data = await Bun.file(file).json(); }
  catch (error) { return errorCode(error) === "ENOENT" ? ok([]) : fail(errorMessage(error)); }
  const state = Resume.safeParse(data);
  if (!state.success) return fail("Could not read the saved Gemini conversation IDs.");
  return ok(state.data);
}

async function runWithTools(turn: AntigravityTurn, input: SessionInput, assembled: Assembled, spans: Spans, trusted: boolean, profile: string, searchPath: string): Promise<Result<AntigravityReply>> {
  const data = await ensureDataDirs(input.conversation);
  if (!data.ok) return data;
  const tools = assembled.tools.filter(tool => tool !== web_search);
  const pluginSkills = [...assembled.skills, ...await ensureBuiltinSkills()];
  const dispatch = createToolDispatch({
    conversation: input.conversation, agent: input.agent, role: assembled.bundle.role, branch: input.branch, cwd: turn.cwd,
    data: data.data, trusted, pluginSkills, guard: assembled.guard, runtime: input.runtime, hooks: assembled.hooks, emit: input.emit, signal: input.signal, tools, spans,
  });
  const toolModel = { model: turn.model ?? "Gemini default", provider: geminiToolProvider, settings: null };
  const bridge = await openGeminiBridge({
    specs: tools.map(tool => tool.spec), system: assembled.system, signal: input.signal,
    historyDir: join(paths.conversation(input.conversation), "gemini", profile),
    run: async (name, args, signal) => {
      const result = await dispatch.run({ id: crypto.randomUUID(), name, input: args }, toolModel, signal);
      return result.ok ? ok(result.content) : fail(typeof result.content === "string" ? result.content : "Orca could not complete the tool call.");
    },
  }, geminiSourceHome());
  if (!bridge.ok) return bridge;
  try {
    return await runAntigravityAcp({ ...turn, cwd: bridge.data.cwd }, searchPath, {
      geminiDir: bridge.data.geminiHome, agentName: bridge.data.agent, toolNames: tools.map(tool => tool.spec.name),
    });
  } finally { await bridge.data.close(); }
}

export async function runAntigravityChat(input: SessionInput, selected: NonNullable<Conversation["antigravity"]>, directory: string, trusted: boolean,
  transcript: Transcript, assembled: Assembled, spans: Spans): Promise<RunResult> {
  const stopped = () => input.signal.aborted;
  const cancelled: RunResult = { status: "cancelled", text: "", error: null };
  const model = selected.model ?? "Gemini default";
  const user: Message[] = [];
  try {
    const last = transcript.all().findLast(entry => entry.type === "meta");
    const plugins = assembled.plugins.map(plugin => plugin.name);
    if (last?.type !== "meta" || last.model !== model || last.plugins.join(",") !== plugins.join(","))
      await transcript.append({ type: "meta", role: "orchestrator", agent: input.agent, model, plugins });
    input.emit({ kind: "start", agent: input.agent, role: "orchestrator", model });
    await closeInterrupted(transcript);
    const seen = new Set(transcript.all().flatMap(entry => entry.type === "message" ? entry.inbox.map(m => m.id) : []));
    await consume(input.conversation, input.agent, seen, () => true, async messages => {
      const kept: Message[] = [];
      for (const message of messages) {
        const result = await onInput(assembled.hooks, message);
        if (result.dropped !== null) { input.emit({ kind: "notice", text: `input dropped by ${result.dropped}` }); continue; }
        kept.push(result.message);
        if (result.message.from === "user") user.push(result.message);
      }
      const content = withImages(kept.length === 0 ? "[input withdrawn by a plugin]" : format(kept), kept.flatMap(m => m.images));
      await transcript.append({ type: "message", inbox: messages, message: { role: "user", content } });
      if (kept.length > 0) input.emit({ kind: "input", messages: kept });
    });
    if (stopped()) return cancelled;
    if (user.length === 0) return input.compactRequested() ? failed("Gemini manages context for this chat.") : done("");
    if (!trusted) return failed("Gemini needs a trusted conversation folder. Review the folder before using /trust.");
    if (user.some(message => message.images.length > 0)) return failed("Gemini in Orca accepts text only. Your message and images are saved. Resend the text or choose an account that accepts images.");
    const host = assembled.problems.find(problem => problem.name === "host");
    if (host !== undefined) return failed(`Could not verify the Gemini chat’s plugin configuration: ${host.problem}`);
    if (assembled.hooks.beforeRequest.length > 0) {
      const names = [...new Set(assembled.hooks.beforeRequest.map(bound => bound.ctx.plugin))].join(", ");
      return failed(`Gemini manages its own model requests. The request hook from ${names} requires an Orca-managed model.`);
    }
    const active = await checkAntigravityProfile(selected.profile);
    if (!active.ok) return failed(active.error);
    const file = join(paths.conversation(input.conversation), "antigravity.json");
    const resumed = await readResume(file);
    if (!resumed.ok) return stopped() ? cancelled : failed(resumed.error);
    const sessions = resumed.data;
    const managed = sessions.find(session => session.profile === selected.profile && session.transport === "acp");
    const plain = sessions.find(session => session.profile === selected.profile && session.transport === "cli");
    const useBridge = managed !== undefined || plugins.length > 0 || assembled.guard.length > 0 || assembled.hooks.beforeTool.length > 0 || assembled.hooks.afterTool.length > 0;
    const transport = useBridge ? "acp" : "cli";
    const conversationId = (useBridge ? managed : plain)?.id ?? null;
    if (useBridge && managed === undefined && plain !== undefined)
      input.emit({ kind: "notice", text: "Starting a Gemini session with Orca tools. Earlier messages are in this chat’s transcript." });
    const turn = {
      prompt: user.map(message => message.text).join("\n\n"), cwd: directory, model: selected.model, conversationId, signal: input.signal,
      onText: (text: string) => input.emit({ kind: "text", text }),
    };
    const searchPath = process.env.PATH ?? "";
    const reply = await spans.time("model", model, () => useBridge
      ? runWithTools(turn, input, assembled, spans, trusted, selected.profile, searchPath)
      : runAntigravityTurn(turn, searchPath), result => result.ok ? {} : { error: result.error });
    if (!reply.ok) return stopped() ? cancelled : failed(reply.error);
    if (reply.data.conversationId !== conversationId) {
      const keep = sessions.filter(session => session.profile !== selected.profile || session.transport !== transport);
      await writeAtomic(file, JSON.stringify([...keep, { profile: selected.profile, id: reply.data.conversationId, transport }]));
    }
    await transcript.append({ type: "message", inbox: [], message: { role: "assistant", content: reply.data.text } });
    return done(reply.data.text);
  } catch (error) {
    return stopped() ? cancelled : failed(errorMessage(error));
  }
}
