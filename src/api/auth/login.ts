import { fail, ok, type Result } from "../../config";
import { importClaudeCode, loginClaude } from "./claude";
import { importCodex, loginCodex } from "./codex";
import { loginOpenRouter } from "./api-keys";
import { parseProfile, type LoginOptions } from "./oauth";

export const LOGIN_USAGE = "usage: login gemini <name> | login openai|anthropic <name> [--import|--key] | login openrouter <name> [--key]";

type ProfileLogin = { provider: "anthropic" | "openai" | "openrouter"; profile: string; imported: boolean };
export type KeyLogin = { provider: "anthropic" | "openai" | "openrouter"; profile: string; apiKey: true };
export type LoginRequest = ProfileLogin | KeyLogin | { provider: "gemini"; profile: string };

function parseFlag(provider: LoginRequest["provider"], flag: string | undefined): "browser" | "import" | "key" | null {
  if (provider === "gemini") return flag === undefined ? "browser" : null;
  if (provider === "openrouter") return flag === undefined ? "browser" : flag === "--key" ? "key" : null;
  if (flag === undefined) return "browser";
  return flag === "--import" ? "import" : flag === "--key" ? "key" : null;
}

export function parseLogin(args: string[]): Result<LoginRequest> {
  const [provider, name, flag] = args;
  if (provider !== "gemini" && provider !== "openai" && provider !== "anthropic" && provider !== "openrouter") return fail(LOGIN_USAGE);
  const method = parseFlag(provider, flag);
  if (name === undefined || args.length > 3 || method === null) return fail(LOGIN_USAGE);
  const profile = parseProfile(name);
  if (!profile.ok) return profile;
  if (provider === "gemini") return ok({ provider, profile: name });
  if (method === "key") return ok({ provider, profile: name, apiKey: true });
  return ok({ provider, profile: name, imported: method === "import" });
}

export async function signIn(request: ProfileLogin, options: LoginOptions): Promise<Result<null>> {
  switch (request.provider) {
    case "anthropic": return request.imported ? importClaudeCode(request.profile) : loginClaude(request.profile, options);
    case "openai": return request.imported ? importCodex(request.profile) : loginCodex(request.profile, options);
    case "openrouter": return loginOpenRouter(request.profile, options);
  }
}
