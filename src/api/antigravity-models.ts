import { execFile } from "node:child_process";
import { z } from "zod";
import { fail, ok, type Result } from "../config/result";

const modelRow = z.tuple([
  z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/),
  z.string().trim().min(1).regex(/^[^\p{Cc}]+$/u),
]);

export type AntigravityModel = { id: string; label: string };

export async function antigravityModels(signal: AbortSignal | null = null, path = process.env.PATH ?? ""): Promise<Result<AntigravityModel[]>> {
  if (signal?.aborted === true) return fail("Gemini model lookup cancelled.");
  const binary = path.length === 0 ? null : Bun.which("agy", { PATH: path });
  if (binary === null) return fail("Gemini model selection requires Google's Antigravity CLI (agy) on PATH.");
  return new Promise((resolve) => {
    const child = execFile(binary, ["models"], {
      encoding: "utf8", timeout: 15_000, maxBuffer: 256 * 1024, killSignal: "SIGKILL",
      ...(signal === null ? {} : { signal }),
    }, (error, stdout) => {
      if (error !== null) {
        if (signal?.aborted === true) return resolve(fail("Gemini model lookup cancelled."));
        if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve(fail("Antigravity's model list exceeded the output limit."));
        if (error.killed === true) return resolve(fail("Gemini model lookup timed out. Try agy models in your terminal."));
        return resolve(fail("Antigravity could not list models. Run agy models in your terminal to see Google's error."));
      }
      const models = new Map<string, AntigravityModel>();
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.includes("\t")) continue;
        const row = modelRow.safeParse(line.split("\t"));
        if (!row.success) return resolve(fail("Antigravity returned an unreadable model list. Check agy models in your terminal."));
        const [id, label] = row.data;
        if (!models.has(id)) models.set(id, { id, label });
      }
      resolve(models.size === 0 ? fail("Antigravity returned no models. Check your account with agy models.") : ok([...models.values()]));
    });
    child.stdin?.end();
  });
}
