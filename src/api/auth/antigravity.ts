import { errorMessage, fail, ok, type Result } from "../../config/result";

export async function runAntigravity(action: "login" | "chat", handOver: (argv: string[]) => Promise<Result<number>>, path: string, model: string | null): Promise<Result<null>> {
  const binary = path.length === 0 ? null : Bun.which("agy", { PATH: path });
  if (binary === null) return fail("Install Google’s agy CLI and add it to PATH. See https://antigravity.google/docs/install/.");
  const label = action === "login" ? "Google sign-in" : "Gemini chat";
  const args = action === "login" ? ["acp", "--login"] : model === null ? [] : ["--model", model];
  try {
    const handed = await handOver([binary, ...args]);
    if (!handed.ok) return fail(`Could not start ${label}: ${handed.error}`);
    const code = handed.data;
    if (code === 0) return ok(null);
    if (code === 130) return fail(`${label} was cancelled.`);
    return fail(`${label} failed (agy exited with code ${String(code)}). Check the terminal output.`);
  } catch (error) {
    return fail(`Could not start ${label}: ${errorMessage(error)}`);
  }
}

type Child = Pick<Bun.Subprocess, "pid" | "exitCode" | "signalCode" | "kill" | "exited"> & { stdout: ReadableStream<Uint8Array> };

export function agyOutput(child: Child, signal: AbortSignal) {
  const reader = child.stdout.getReader();
  const cancelRead = (): void => { reader.cancel().catch(() => {}); };
  const exited = child.exited.then(code => ({ code, drain: setTimeout(cancelRead, 1000) }));
  const kill = (): void => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
    }
    cancelRead();
  };
  signal.addEventListener("abort", kill, { once: true });
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  function finishWithin(ms: number): void {
    if (timer !== null) return;
    timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) { timedOut = true; kill(); }
    }, ms);
  }
  async function* lines(limit: number) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const pending: string[] = [];
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) { yield null; return; }
      const parts = decoder.decode(chunk.value, { stream: true }).split("\n");
      for (const [index, part] of parts.entries()) {
        pending.push(part);
        if (index + 1 === parts.length) break;
        const line = pending.join("");
        pending.length = 0;
        if (line.trim().length > 0) yield line;
      }
    }
    const last = pending.join("") + decoder.decode();
    if (last.trim().length > 0) yield last;
  }
  async function close(): Promise<void> {
    signal.removeEventListener("abort", kill);
    if (timer === null) kill();
    clearTimeout((await exited).drain);
    if (timer !== null) clearTimeout(timer);
    reader.releaseLock();
  }
  return { lines, finishWithin, exited, timedOut: () => timedOut, close };
}
