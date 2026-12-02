import { z } from "zod";
import { fail, ok, parseJson, type Result } from "../config/result";

type Turn = {
  prompt: string;
  cwd: string;
  model: string | null;
  conversationId: string | null;
  signal: AbortSignal;
  onText: (delta: string) => void;
};

type Reply = { conversationId: string; text: string };

const eventSchema = z.object({ event: z.string(), conversation_id: z.string().optional(), step_update: z.unknown().optional(), result: z.unknown().optional() });
const stepSchema = z.object({ step_type: z.string(), conversation_id: z.string().optional(), text_delta: z.string().optional() });
const resultSchema = z.object({ status: z.string(), error: z.string().nullish() });
const successSchema = z.object({ conversation_id: z.string(), response: z.string() });
const maxOutputBytes = 16 * 1024 * 1024;
const exitGraceMs = 3000;
const invalidStream = "Antigravity returned an invalid event stream.";
const cancelled = "Gemini turn was cancelled.";

function failedStatus(status: string, detail: string): string {
  if (status === "CANCELED" || status === "INTERRUPTED") return cancelled;
  if (status === "WAITING") return "Antigravity needs interactive input. Open /antigravity in this chat.";
  if (status === "ERROR") {
    const diagnostic = detail.slice(0, 8192);
    if (/^invalid model selection\b/i.test(diagnostic)) return "Antigravity rejected the selected model. Choose an available model with /model.";
    if (/\bVALIDATION_REQUIRED\b|\bverify your account (?:to continue|in your browser)\b/i.test(diagnostic))
      return "Google requires account verification. Open /antigravity, follow Google’s verification link, then resend your message.";
    if (/\bUNAUTHENTICATED\b|\binvalid authentication credentials\b/i.test(diagnostic))
      return "Google rejected your sign-in. Run /login gemini for the selected account, then resend your message.";
    if (/\bPERMISSION_DENIED\b|\baccount is not eligible for Antigravity\b/i.test(diagnostic))
      return "Google denied this account access to Antigravity. Open /antigravity for Google’s account details.";
  }
  return "Antigravity could not finish the turn. Open /antigravity to see Google’s diagnostics.";
}

export async function runAntigravityTurn(turn: Turn, searchPath = process.env.PATH ?? ""): Promise<Result<Reply>> {
  const isAborted = (): boolean => turn.signal.aborted;
  if (isAborted()) return fail(cancelled);
  const binary = searchPath.length === 0 ? null : Bun.which("agy", { PATH: searchPath });
  if (binary === null) return fail("Gemini requires Google's Antigravity CLI (agy) on PATH.");
  const args = [binary, "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"];
  if (turn.model !== null) args.push("--model", turn.model);
  if (turn.conversationId !== null) args.push("--conversation", turn.conversationId);
  const input = JSON.stringify({ event: "user", message: { content: turn.prompt } }) + "\n";
  try {
    const proc = Bun.spawn(args, { cwd: turn.cwd, stdin: new Blob([input]), stdout: "pipe", stderr: "ignore", detached: true });
    const reader = proc.stdout.getReader();
    const cancelRead = (): void => { reader.cancel().catch(() => {}); };
    const exited = proc.exited.then(code => ({ code, drainTimer: setTimeout(cancelRead, 1000) }));
    const stop = (): void => {
      try { process.kill(-proc.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch {} }
      cancelRead();
    };
    turn.signal.addEventListener("abort", stop, { once: true });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let conversationId = turn.conversationId;
    function sameConversation(id: string): boolean {
      if (id.trim().length === 0 || (conversationId !== null && id !== conversationId)) return false;
      conversationId = id;
      return true;
    }
    let streamed = "";
    const state: { reply: Reply | null; exitTimer: ReturnType<typeof setTimeout> | null; exitTimedOut: boolean } = { reply: null, exitTimer: null, exitTimedOut: false };
    const waitForExit = (): void => {
      if (state.exitTimer !== null) return;
      state.exitTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) { state.exitTimedOut = true; stop(); }
      }, exitGraceMs);
    };
    let bytes = 0;
    const pending: string[] = [];

    function consume(line: string): string | null {
      if (isAborted()) return cancelled;
      if (line.trim().length === 0) return null;
      const json = parseJson(line);
      if (!json.ok) return invalidStream;
      const parsed = eventSchema.safeParse(json.data);
      if (!parsed.success || state.reply !== null) return invalidStream;
      const event = parsed.data;
      if (event.event === "init" && event.conversation_id !== undefined && !sameConversation(event.conversation_id)) return invalidStream;
      if (event.event === "step_update") {
        const step = stepSchema.safeParse(event.step_update);
        if (!step.success) return invalidStream;
        if (step.data.conversation_id !== undefined && !sameConversation(step.data.conversation_id)) return invalidStream;
        if (step.data.step_type === "agent_response" && step.data.text_delta !== undefined) {
          streamed += step.data.text_delta;
          turn.onText(step.data.text_delta);
        }
      }
      if (event.event === "result") {
        const result = resultSchema.safeParse(event.result);
        if (!result.success) return invalidStream;
        if (result.data.status !== "SUCCESS") return failedStatus(result.data.status, result.data.error ?? "");
        const success = successSchema.safeParse(event.result);
        if (!success.success) return invalidStream;
        const id = success.data.conversation_id;
        if (!sameConversation(id)) return invalidStream;
        if (success.data.response.trim().length === 0) return "Antigravity completed the turn without returning an answer.";
        state.reply = { conversationId: id, text: success.data.response };
        waitForExit();
      }
      return null;
    }

    try {
      for (;;) {
        const chunk = await reader.read();
        if (!chunk.done) {
          bytes += chunk.value.byteLength;
          if (bytes > maxOutputBytes) return fail("Antigravity exceeded the maximum output for a single turn.");
        }
        const text = chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
        const lines = text.split("\n");
        for (const [index, part] of lines.entries()) {
          pending.push(part);
          if (!chunk.done && index === lines.length - 1) break;
          const error = consume(pending.join(""));
          pending.length = 0;
          if (error !== null) return fail(error);
        }
        if (chunk.done) break;
      }
      waitForExit();
      const { code } = await exited;
      if (isAborted()) return fail(cancelled);
      if (state.exitTimedOut) return fail("Antigravity finished its output but did not exit.");
      if (code !== 0) return fail(`Antigravity exited with code ${String(code)}. Open /antigravity for diagnostics.`);
      const result = state.reply;
      if (result === null) return fail("Antigravity exited without a final response.");
      if (result.text.startsWith(streamed) && result.text.length > streamed.length) turn.onText(result.text.slice(streamed.length));
      return ok(result);
    } finally {
      turn.signal.removeEventListener("abort", stop);
      if (proc.exitCode === null && proc.signalCode === null) stop();
      clearTimeout((await exited).drainTimer);
      if (state.exitTimer !== null) clearTimeout(state.exitTimer);
      reader.releaseLock();
    }
  } catch {
    return fail(isAborted() ? cancelled : "Could not start or read the Antigravity turn.");
  }
}
