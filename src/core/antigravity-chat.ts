import { join } from "node:path";
import { z } from "zod";
import { runAntigravityTurn } from "../api/antigravity-turn";
import { checkAntigravityProfile } from "../api/auth/antigravity-profiles";
import { errorCode, errorMessage, fail, ok, paths, type Result } from "../config";
import { writeAtomic, type Conversation } from "./conversations";
import { withImages } from "./images";
import { consume, format } from "./inbox";
import type { RunResult } from "./loop/agent";
import { onInput } from "./loop/hooks";
import type { Assembled } from "./plugins/assemble";
import type { SessionInput } from "./session";
import type { Spans } from "./spans";
import { closeInterrupted, type Transcript } from "./transcript";
import type { Message } from "./types";

const Resume = z.array(z.object({ profile: z.string(), id: z.string().min(1) }));
const failed = (error: string): RunResult => ({ status: "failed", text: "", error });
const done = (text: string): RunResult => ({ status: "done", text, error: null });

async function readResume(file: string): Promise<Result<z.infer<typeof Resume>>> {
  let data: unknown;
  try { data = await Bun.file(file).json(); }
  catch (error) { return errorCode(error) === "ENOENT" ? ok([]) : fail(errorMessage(error)); }
  const state = Resume.safeParse(data);
  if (!state.success) return fail("Could not read the saved Gemini conversation IDs.");
  return ok(state.data);
}

export async function runAntigravityChat(input: SessionInput, selected: NonNullable<Conversation["antigravity"]>, directory: string, trusted: boolean,
  transcript: Transcript, assembled: Assembled, spans: Spans): Promise<RunResult> {
  const stopped = () => input.signal.aborted;
  const cancelled: RunResult = { status: "cancelled", text: "", error: null };
  const model = selected.model ?? "Gemini default";
  const user: Message[] = [];
  try {
    const last = transcript.all().findLast(entry => entry.type === "meta");
    if (last?.type !== "meta" || last.model !== model || last.plugins.length > 0)
      await transcript.append({ type: "meta", role: "orchestrator", agent: input.agent, model, plugins: [] });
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
    if (assembled.guard.length > 0 || assembled.hooks.beforeTool.length > 0 || assembled.hooks.beforeRequest.length > 0)
      return failed("An enabled Orca plugin has tool or request hooks that Gemini cannot enforce. Use an Orca-managed model for this chat.");
    const active = await checkAntigravityProfile(selected.profile);
    if (!active.ok) return failed(active.error);
    const file = join(paths.conversation(input.conversation), "antigravity.json");
    const resumed = await readResume(file);
    if (!resumed.ok) return stopped() ? cancelled : failed(resumed.error);
    const sessions = resumed.data;
    const conversationId = sessions.find(session => session.profile === selected.profile)?.id ?? null;
    const reply = await spans.time("model", model, () => runAntigravityTurn({
      prompt: user.map(message => message.text).join("\n\n"), cwd: directory, model: selected.model, conversationId, signal: input.signal,
      onText: text => input.emit({ kind: "text", text }),
    }, process.env.PATH ?? ""), result => result.ok ? {} : { error: result.error });
    if (!reply.ok) return stopped() ? cancelled : failed(reply.error);
    if (reply.data.conversationId !== conversationId) {
      sessions.push({ profile: selected.profile, id: reply.data.conversationId });
      await writeAtomic(file, JSON.stringify(sessions));
    }
    await transcript.append({ type: "message", inbox: [], message: { role: "assistant", content: reply.data.text } });
    return done(reply.data.text);
  } catch (error) {
    return stopped() ? cancelled : failed(errorMessage(error));
  }
}
