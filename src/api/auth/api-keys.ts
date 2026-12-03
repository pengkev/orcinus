import { existsSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, paths, type Result } from "../../config";
import type { ProviderName } from "./accounts";
import { parseProfile, validateProfile, withCredentialLock, writeTokens, type Fetch } from "./oauth";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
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
