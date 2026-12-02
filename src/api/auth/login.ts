import { fail, ok, type Result } from "../../config";
import { importClaudeCode, loginClaude } from "./claude";
import { importCodex, loginCodex } from "./codex";
import { parseProfile, type LoginOptions } from "./oauth";
import type { ProviderName } from "./accounts";

export const LOGIN_USAGE = "usage: login gemini [name], or login anthropic|openai [profile] [--import]";

type ProfileLogin = { provider: ProviderName; profile: string; imported: boolean };
export type LoginRequest = ProfileLogin | { provider: "antigravity"; name: string | null };

export function parseLogin(args: string[]): Result<LoginRequest> {
  const [alias = "", ...rest] = args;
  if (alias === "gemini" || alias === "antigravity") {
    const name = rest[0] ?? null;
    if (rest.length > 1 || (name !== null && !parseProfile(name).ok)) {
      return fail("usage: /login gemini [name] (for example, /login gemini work)");
    }
    return ok({ provider: "antigravity", name });
  }
  const provider = alias === "claude" ? "anthropic" : alias === "codex" ? "openai" : alias;
  if (provider !== "anthropic" && provider !== "openai") return fail(LOGIN_USAGE);
  const flags = rest.filter(a => a.startsWith("--"));
  const names = rest.filter(a => !a.startsWith("--"));
  if (names.length > 1 || flags.length > 1 || flags.some(f => f !== "--import" && f !== "--from-claude-code" && f !== "--from-codex")) return fail(LOGIN_USAGE);
  return ok({ provider, profile: names.at(0) ?? "default", imported: flags.length > 0 });
}

export async function signIn(request: ProfileLogin, options: LoginOptions): Promise<Result<null>> {
  if (request.imported) return request.provider === "anthropic" ? importClaudeCode(request.profile) : importCodex(request.profile);
  return request.provider === "anthropic" ? loginClaude(request.profile, options) : loginCodex(request.profile, options);
}
