import { fail, ok, type Result } from "../../config";
import { importClaudeCode, loginClaude } from "./claude";
import { importCodex, loginCodex } from "./codex";
import { parseProfile, type LoginOptions } from "./oauth";
import type { ProviderName } from "./accounts";

export const LOGIN_USAGE = "usage: login gemini <name> | login openai|anthropic <name> [--import]";

type ProfileLogin = { provider: ProviderName; profile: string; imported: boolean };
export type LoginRequest = ProfileLogin | { provider: "gemini"; profile: string };

export function parseLogin(args: string[]): Result<LoginRequest> {
  const [provider, name, flag] = args;
  if (provider !== "gemini" && provider !== "openai" && provider !== "anthropic") return fail(LOGIN_USAGE);
  if (name === undefined || args.length > 3 || (flag !== undefined && (provider === "gemini" || flag !== "--import"))) return fail(LOGIN_USAGE);
  const profile = parseProfile(name);
  if (!profile.ok) return profile;
  return provider === "gemini" ? ok({ provider, profile: name }) : ok({ provider, profile: name, imported: flag === "--import" });
}

export async function signIn(request: ProfileLogin, options: LoginOptions): Promise<Result<null>> {
  if (request.imported) return request.provider === "anthropic" ? importClaudeCode(request.profile) : importCodex(request.profile);
  return request.provider === "anthropic" ? loginClaude(request.profile, options) : loginCodex(request.profile, options);
}
