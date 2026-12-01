
import Anthropic from "@anthropic-ai/sdk";
import { fail, loadConfig, ok, type Config, type Result } from "../config";
import { activeProfile, type ProviderName } from "./auth";
import { claudeCredentials, readClaudeTokens } from "./auth";
import { codexCredentials, readCodexTokens } from "./auth";
import { anthropic, CLAUDE_BETAS } from "./anthropic";
import { openai } from "./openai";
import { chatProvider } from "./chat";
import { providerFor } from "./model";
import type { Provider } from "./provider";
import { metered, recordRetry } from "./usage";

const keyByOrigin = new Map([
  ["https://api.openai.com", "OPENAI_API_KEY"],
  ["https://openrouter.ai", "OPENROUTER_API_KEY"],
  ["https://api.anthropic.com", "ANTHROPIC_API_KEY"],
]);

export function modelCredentialVariables(config: Config): string[] {
  return [...keyByOrigin.values(), config.apiKeyEnv.trim()];
}

export async function modelProvider(model: string, config: Config): Promise<Result<Provider>> {
  if (config.modelTransport === "subscription") {
    const name = providerFor(model);
    return provider(name, { profile: name === "anthropic" ? config.account : config.openaiAccount,
      promptCache: config.anthropicPromptCache });
  }
  const configured = config.apiBaseUrl.trim();
  const fromEnv = process.env.OPENAI_BASE_URL?.trim() ?? "";
  const base = configured !== "" ? configured : fromEnv !== "" ? fromEnv : "https://api.openai.com/v1";
  const url = URL.parse(base);
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return fail("set apiBaseUrl to an HTTP(S) API base URL without credentials, a query, or a fragment");
  }
  const customKey = config.apiKeyEnv.trim();
  const defaultKey = keyByOrigin.get(url.origin) ??
    (configured === "" && fromEnv !== "" && process.env.OPENAI_API_KEY !== undefined ? "OPENAI_API_KEY" : "");
  const keyEnv = customKey !== "" ? customKey : defaultKey;
  const key = keyEnv === "" ? null : process.env[keyEnv]?.trim();
  if (key === undefined || key === "") return fail(`set ${keyEnv} in the environment for the model API`);
  return ok(metered(chatProvider({ url, key, outputTokens: config.modelOutputTokens })));
}

export async function provider(name: ProviderName, options: { promptCache?: boolean; profile?: string } = {}): Promise<Result<Provider>> {
  const config = await loadConfig();
  const profile = activeProfile(options.profile ?? "");
  if (name === "anthropic") {
    if (process.env.ANTHROPIC_CUSTOM_HEADERS?.split("\n").some((line) => /^\s*authorization\s*:/i.test(line)) === true) {
      return fail("custom anthropic authorization headers are unsupported; use /login anthropic for claude code subscription access.");
    }
    if ((await readClaudeTokens(profile)) === null) return fail(`claude profile '${profile}' is not signed in; run /login anthropic ${profile}.`);
    return ok(metered({ account: `${name}:${profile}`, ...anthropic(new Anthropic({
      apiKey: null, authToken: null, baseURL: "https://api.anthropic.com",
      credentials: claudeCredentials(profile),
      defaultHeaders: { "anthropic-beta": CLAUDE_BETAS, "x-api-key": null },
      fetchOptions: { redirect: "error" },
    }), { promptCache: options.promptCache ?? (config.anthropicPromptCache === true), recovery: { enabled: true, account: `${name}:${profile}`, onRetry: event => recordRetry("anthropic", event) } }) }));
  }
  if ((await readCodexTokens(profile)) === null) return fail(`codex profile '${profile}' is not signed in; run /login openai ${profile}.`);
  return ok(metered({ account: `${name}:${profile}`, ...openai(codexCredentials(profile), { recovery: { enabled: true, account: `${name}:${profile}`, onRetry: event => recordRetry("openai", event) } }) }));
}
