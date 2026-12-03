import { agyOutput } from "./auth/antigravity";
import { z } from "zod";
import { fail, ok, parseJson, type Result } from "../config/result";

export type AntigravityTurn = {
  prompt: string;
  cwd: string;
  model: string | null;
  conversationId: string | null;
  signal: AbortSignal;
  onText: (delta: string) => void;
};

export type AntigravityReply = { conversationId: string; text: string };

const eventSchema = z.object({ event: z.string(), conversation_id: z.string().optional(), step_update: z.unknown().optional(), result: z.unknown().optional() });
const stepSchema = z.object({ step_type: z.string(), conversation_id: z.string().optional(), text_delta: z.string().optional() });
const resultSchema = z.object({ status: z.string(), error: z.string().nullish() });
const successSchema = z.object({ conversation_id: z.string(), response: z.string() });
const maxOutputBytes = 16 * 1024 * 1024;
const exitGraceMs = 3000;
const invalidStream = "Google’s CLI returned an invalid event stream.";
const cancelled = "Gemini turn was cancelled.";

function failedStatus(status: string, detail: string): string {
  if (status === "CANCELED" || status === "INTERRUPTED") return cancelled;
  if (status === "WAITING") return "Gemini needs interactive input. Open /gemini in this chat.";
  if (status === "ERROR") {
    const diagnostic = detail.slice(0, 8192);
    if (/^invalid model selection\b/i.test(diagnostic)) return "Google rejected the selected model. Choose an available model with /model.";
    if (/\bVALIDATION_REQUIRED\b|\bverify your account (?:to continue|in your browser)\b/i.test(diagnostic))
      return "Google requires account verification. Open /gemini, follow Google’s verification link, then resend your message.";
    if (/\bUNAUTHENTICATED\b|\binvalid authentication credentials\b/i.test(diagnostic))
      return "Google rejected your sign-in. Run /login gemini <name> for the selected account, then resend your message.";
    if (/\bPERMISSION_DENIED\b|\baccount is not eligible for Antigravity\b/i.test(diagnostic))
      return "Google denied this account access to Gemini. Open /gemini for Google’s account details.";
  }
  return "Gemini could not finish the turn. Open /gemini to see Google’s diagnostics.";
}

export async function runAntigravityTurn(turn: AntigravityTurn, searchPath: string): Promise<Result<AntigravityReply>> {
  const isAborted = (): boolean => turn.signal.aborted;
  if (isAborted()) return fail(cancelled);
  const binary = searchPath.length === 0 ? null : Bun.which("agy", { PATH: searchPath });
  if (binary === null) return fail("Gemini requires Google's agy CLI on PATH.");
  const args = [binary, "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"];
  if (turn.model !== null) args.push("--model", turn.model);
  if (turn.conversationId !== null) args.push("--conversation", turn.conversationId);
  const input = JSON.stringify({ event: "user", message: { content: turn.prompt } }) + "\n";
  try {
    const proc = Bun.spawn(args, { cwd: turn.cwd, stdin: new Blob([input]), stdout: "pipe", stderr: "ignore", detached: true });
    const output = agyOutput(proc, turn.signal);
    let conversationId = turn.conversationId;
    function sameConversation(id: string): boolean {
      if (id.trim().length === 0 || (conversationId !== null && id !== conversationId)) return false;
      conversationId = id;
      return true;
    }
    let streamed = "";
    let reply: AntigravityReply | null = null;

    try {
      for await (const line of output.lines(maxOutputBytes)) {
        if (line === null) return fail("Gemini exceeded the maximum output for a single turn.");
        if (isAborted()) return fail(cancelled);
        const json = parseJson(line);
        if (!json.ok) return fail(invalidStream);
        const parsed = eventSchema.safeParse(json.data);
        if (!parsed.success || reply !== null) return fail(invalidStream);
        const event = parsed.data;
        if (event.event === "init" && event.conversation_id !== undefined && !sameConversation(event.conversation_id)) return fail(invalidStream);
        if (event.event === "step_update") {
          const step = stepSchema.safeParse(event.step_update);
          if (!step.success) return fail(invalidStream);
          if (step.data.conversation_id !== undefined && !sameConversation(step.data.conversation_id)) return fail(invalidStream);
          if (step.data.step_type === "agent_response" && step.data.text_delta !== undefined) {
            streamed += step.data.text_delta;
            turn.onText(step.data.text_delta);
          }
        }
        if (event.event === "result") {
          const result = resultSchema.safeParse(event.result);
          if (!result.success) return fail(invalidStream);
          if (result.data.status !== "SUCCESS") return fail(failedStatus(result.data.status, result.data.error ?? ""));
          const success = successSchema.safeParse(event.result);
          if (!success.success) return fail(invalidStream);
          const id = success.data.conversation_id;
          if (!sameConversation(id)) return fail(invalidStream);
          if (success.data.response.trim().length === 0) return fail("Gemini completed the turn without returning an answer.");
          reply = { conversationId: id, text: success.data.response };
          output.finishWithin(exitGraceMs);
        }
      }
      output.finishWithin(exitGraceMs);
      const { code } = await output.exited;
      if (isAborted()) return fail(cancelled);
      if (output.timedOut()) return fail("Google’s CLI finished its output but did not exit.");
      if (code !== 0) return fail(`Google’s CLI exited with code ${String(code)}. Open /gemini for diagnostics.`);
      if (reply === null) return fail("Google’s CLI exited without a final response.");
      if (reply.text.startsWith(streamed) && reply.text.length > streamed.length) turn.onText(reply.text.slice(streamed.length));
      return ok(reply);
    } finally {
      await output.close();
    }
  } catch {
    return fail(isAborted() ? cancelled : "Could not start or read the Gemini turn.");
  }
}
