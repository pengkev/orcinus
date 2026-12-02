import { z } from "zod";
import { fail, ok, parseJson, type Result } from "../../config/result";

const method = "oauth-personal";
const initialized = z.object({
  protocolVersion: z.literal(1),
  authMethods: z.array(z.object({ id: z.string(), type: z.string().optional() })).optional(),
  agentCapabilities: z.object({ auth: z.object({ logout: z.object({}).nullish() }).nullish() }).optional(),
});
const acknowledgement = z.strictObject({ _meta: z.record(z.string(), z.unknown()).optional() });
const envelope = z.object({ jsonrpc: z.literal("2.0"), id: z.unknown().optional(), method: z.string().optional(), result: z.unknown().optional(), error: z.unknown().optional() });

export function loginAntigravityBrowser(signal: AbortSignal | null, path = process.env.PATH ?? ""): Promise<Result<null>> {
  return changeAuthentication("authenticate", signal, path);
}

export function logoutAntigravity(signal: AbortSignal | null, path = process.env.PATH ?? ""): Promise<Result<null>> {
  return changeAuthentication("logout", signal, path);
}

async function changeAuthentication(action: "authenticate" | "logout", signal: AbortSignal | null, path: string): Promise<Result<null>> {
  const label = action === "logout" ? "sign-out" : "sign-in";
  const retry = action === "logout" ? "/logout gemini" : "/login gemini";
  const invalid = `Antigravity returned an unexpected ${label} response. Update agy and retry ${retry}.`;
  const cancelled = `Gemini ${label} was cancelled.`;
  if (signal?.aborted === true) return fail(cancelled);
  const binary = path.length === 0 ? null : Bun.which("agy", { PATH: path });
  if (binary === null) return fail(`Gemini requires Google’s Antigravity CLI (agy) on PATH. Install it and retry ${retry}.`);
  const deadline = AbortSignal.timeout(action === "logout" ? 15_000 : 5 * 60 * 1000);
  const stopped = signal === null ? deadline : AbortSignal.any([signal, deadline]);
  const interrupted = () => fail(deadline.aborted ? `Google ${label} timed out. Retry ${retry}.` : cancelled);
  try {
    const proc = Bun.spawn([binary, "acp"], { stdin: "pipe", stdout: "pipe", stderr: "ignore", detached: true });
    const reader = proc.stdout.getReader();
    const closeReader = (): void => { reader.cancel().catch(() => {}); };
    const kill = (): void => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { process.kill(-proc.pid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch {} }
      }
      closeReader();
    };
    const exited = proc.exited.then(() => setTimeout(closeReader, 500));
    const send = async (id: number, name: string, params: object): Promise<void> => {
      await proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: name, params }) + "\n");
      await proc.stdin.flush();
    };
    stopped.addEventListener("abort", kill, { once: true });
    let complete = false;
    try {
      await send(1, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "orca", version: "1" } });
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let pending = "", bytes = 0, expected = 1;
      for (;;) {
        const chunk = await reader.read();
        if (stopped.aborted) return interrupted();
        if (chunk.done) return fail(`Antigravity closed before confirming Google ${label}. Retry ${retry}.`);
        bytes += chunk.value.byteLength;
        if (bytes > 256 * 1024) return fail(invalid);
        const lines = (pending + decoder.decode(chunk.value, { stream: true })).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim().length === 0) continue;
          const json = parseJson(line);
          const message = json.ok ? envelope.safeParse(json.data) : null;
          if (message === null || !message.success) return fail(invalid);
          const rpc = message.data;
          if (rpc.method !== undefined && rpc.id === undefined) continue;
          if (rpc.id !== expected || rpc.method !== undefined) return fail(invalid);
          if (rpc.error !== undefined) return fail(`Antigravity could not confirm Google ${label}. Retry ${retry}.`);
          if (expected === 2) {
            if (!acknowledgement.safeParse(rpc.result).success) return fail(invalid);
            complete = true;
            return ok(null);
          }
          const init = initialized.safeParse(rpc.result);
          if (!init.success) return fail(invalid);
          expected = 2;
          if (action === "logout") {
            const capability = init.data.agentCapabilities?.auth?.logout;
            if (capability === null || capability === undefined) return fail("This Antigravity CLI does not support sign-out from Orca. Open agy and run /logout.");
            await send(2, action, {});
          } else {
            if (init.data.authMethods?.some(m => m.id === method && (m.type === undefined || m.type === "agent")) !== true)
              return fail("This Antigravity CLI does not offer Google personal browser sign-in. Update agy and retry /login gemini.");
            await send(2, action, { methodId: method });
          }
        }
      }
    } finally {
      stopped.removeEventListener("abort", kill);
      if (!complete) kill();
      try { await proc.stdin.end(); } catch {}
      const grace = setTimeout(kill, 500);
      clearTimeout(await exited);
      clearTimeout(grace);
      closeReader();
    }
  } catch {
    return stopped.aborted ? interrupted() : fail(`Could not start or communicate with Antigravity for ${label}. Update agy and retry ${retry}.`);
  }
}
