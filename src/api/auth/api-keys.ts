import { existsSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, paths, type Result } from "../../config";
import type { ProviderName } from "./accounts";
import { loginOAuth, parseProfile, validateProfile, withCredentialLock, writeTokens, type Fetch, type LoginOptions } from "./oauth";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const OPENROUTER_AUTHORIZE_URL = "https://openrouter.ai/auth";
export const OPENROUTER_KEYS_URL = `${OPENROUTER_BASE_URL}/auth/keys`;
export const OPENAI_API_BASE_URL = "https://api.openai.com/v1";
export const ANTHROPIC_API_BASE_URL = "https://api.anthropic.com";

const keyDir = (provider: ProviderName) => join(paths.runtime, "auth", "api-keys", provider);

export const apiKeyPath = (provider: ProviderName, profile: string) => join(keyDir(provider), `${validateProfile(profile)}.json`);

const apiKey = z.string().trim().min(1).max(1024).regex(/^[\x21-\x7e]+$/);
const storedKey = z.object({ apiKey });

export function apiKeyProfiles(provider: ProviderName): string[] {
  if (!existsSync(keyDir(provider))) return [];
  return readdirSync(keyDir(provider)).filter((f) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.json$/.test(f))
    .map((f) => f.slice(0, -5)).filter((p) => p !== "env").sort();
}

export async function readApiKey(provider: ProviderName, profile: string): Promise<string | null> {
  const named = parseProfile(profile);
  if (!named.ok) return null;
  const file = Bun.file(apiKeyPath(provider, named.data));
  if (!(await file.exists())) return null;
  const parsed = storedKey.safeParse(await file.json().catch((): unknown => null));
  return parsed.success ? parsed.data.apiKey : null;
}

const LABEL: Record<ProviderName, string> = { anthropic: "Anthropic", openai: "OpenAI", openrouter: "OpenRouter" };

function keyCheck(provider: ProviderName, key: string): { url: string; headers: Record<string, string> } {
  switch (provider) {
    case "anthropic": return { url: `${ANTHROPIC_API_BASE_URL}/v1/models?limit=1`, headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } };
    case "openai": return { url: `${OPENAI_API_BASE_URL}/models`, headers: { authorization: `Bearer ${key}` } };
    case "openrouter": return { url: `${OPENROUTER_BASE_URL}/key`, headers: { authorization: `Bearer ${key}` } };
  }
}

async function checkKey(provider: ProviderName, key: string, fetcher: Fetch, signal: AbortSignal | null): Promise<Result<null>> {
  const label = LABEL[provider];
  const check = keyCheck(provider, key);
  const timeout = AbortSignal.timeout(15_000);
  let response: Response;
  try {
    response = await fetcher(check.url, { method: "GET", redirect: "error", headers: { ...check.headers, accept: "application/json" },
      signal: signal === null ? timeout : AbortSignal.any([signal, timeout]) });
  } catch (error) {
    if (signal?.aborted === true) return fail(`${label} API key entry cancelled.`);
    return fail(`could not reach ${label} to check the API key: ${errorMessage(error)}`);
  }
  await response.body?.cancel().catch(() => {});
  if (response.status === 401 || response.status === 403) return fail(`${label} rejected this API key; nothing was saved.`);
  if (!response.ok) return fail(`${label} could not check the API key (HTTP ${String(response.status)}); nothing was saved.`);
  return ok(null);
}

export async function saveApiKey(provider: ProviderName, profile: string, key: string, fetcher: Fetch, signal: AbortSignal | null): Promise<Result<null>> {
  const named = parseProfile(profile);
  if (!named.ok) return named;
  const parsed = apiKey.safeParse(key);
  if (!parsed.success) return fail(`the ${LABEL[provider]} API key must be one line of printable characters; nothing was saved.`);
  const checked = await checkKey(provider, parsed.data, fetcher, signal);
  if (!checked.ok) return checked;
  if (signal?.aborted === true) return fail(`${LABEL[provider]} API key entry cancelled.`);
  const path = apiKeyPath(provider, named.data);
  await withCredentialLock(path, () => writeTokens(path, { apiKey: parsed.data }));
  return ok(null);
}

export async function forgetApiKey(provider: ProviderName, profile: string): Promise<Result<string>> {
  const named = parseProfile(profile);
  if (!named.ok) return named;
  const path = apiKeyPath(provider, named.data);
  if (!existsSync(path)) return fail(`no API-key account ${provider}:${named.data}`);
  await withCredentialLock(path, () => rm(path, { force: true }));
  return ok(`removed API-key account ${provider}:${named.data}`);
}

const mintedKey = z.object({ key: apiKey });

async function exchangeOpenRouterCode(profile: string, code: string, verifier: string, fetcher: Fetch, signal: AbortSignal): Promise<Result<null>> {
  let response: Response;
  try {
    response = await fetcher(OPENROUTER_KEYS_URL, {
      method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
    });
  } catch (error) {
    if (signal.aborted) return fail("OpenRouter login cancelled.");
    return fail(`could not reach OpenRouter to finish the login: ${errorMessage(error)}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return fail(`OpenRouter refused the login (HTTP ${String(response.status)}); nothing was saved. Try again, or use --key.`);
  }
  const parsed = mintedKey.safeParse(await response.json().catch((): unknown => null));
  if (!parsed.success) return fail("OpenRouter returned an unreadable key; nothing was saved.");
  if (signal.aborted) return fail("OpenRouter login cancelled.");
  const path = apiKeyPath("openrouter", profile);
  await withCredentialLock(path, () => writeTokens(path, { apiKey: parsed.data.key }, signal));
  return ok(null);
}

export async function loginOpenRouter(profile: string, options: LoginOptions): Promise<Result<null>> {
  const named = parseProfile(profile);
  if (!named.ok) return named;
  return loginOAuth({
    label: "OpenRouter", prompt: "sign in with your OpenRouter account in your browser:", authorizeURL: OPENROUTER_AUTHORIZE_URL,
    query: ({ challenge, state, redirectUri }) => ({ callback_url: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state, key_label: `orca (${named.data})` }),
    denialOmitsState: true, port: 0, callbackPath: "/callback",
    async exchange(body, fetcher, signal) {
      const code = body.code, verifier = body.code_verifier;
      if (code === undefined || verifier === undefined) return fail("OpenRouter login did not return a code; try again.");
      return exchangeOpenRouterCode(named.data, code, verifier, fetcher, signal);
    },
  }, options);
}
