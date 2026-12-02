import { errorMessage, fail, ok, type Result } from "../../config/result";

export async function runAntigravity(action: "login" | "chat", handOver: (argv: string[]) => Promise<number>, path = process.env.PATH ?? "", model: string | null = null): Promise<Result<null>> {
  const binary = path.length === 0 ? null : Bun.which("agy", { PATH: path });
  if (binary === null) return fail("Gemini requires Google's Antigravity CLI (agy) on PATH. Install it from https://antigravity.google/docs/install/ and retry.");
  const label = action === "login" ? "Gemini sign-in" : "Gemini chat";
  const args = action === "login" ? ["acp", "--login"] : model === null ? [] : ["--model", model];
  try {
    const code = await handOver([binary, ...args]);
    if (code === 0) return ok(null);
    if (code === 130) return fail(`${label} was cancelled.`);
    return fail(`${label} failed (agy exited with code ${String(code)}). Check the terminal output.`);
  } catch (error) {
    return fail(`Could not start ${label}: ${errorMessage(error)}`);
  }
}
