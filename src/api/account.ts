import Anthropic from "@anthropic-ai/sdk";
import { fail, loadConfig, ok, type Result } from "../config";
import { activeProfile, readApiKey, type ProviderName } from "./auth";
import { claudeCredentials, readClaudeTokens } from "./auth";
import { codexCredentials, readCodexTokens } from "./auth";
import { ANTHROPIC_API_BASE_URL } from "./auth/api-keys";
import { anthropic, CLAUDE_BETAS } from "./anthropic";
import { openai, openaiApiKey } from "./openai";
import { openrouter } from "./openrouter";
import type { RecoveryPolicy } from "./errors";
import type { Provider } from "./provider";
import { metered, recordRetry } from "./usage";

export async function provider(name: ProviderName, options: { promptCache?: boolean; profile?: string } = {}): Promise<Result<Provider>> {
  const config = await loadConfig();
  const profile = activeProfile(options.profile ?? "");
  const account = `${name}:${profile}`;
  const recovery: RecoveryPolicy = { enabled: true, account, onRetry: event => { recordRetry(name, event); } };
  if (name === "anthropic" && process.env.ANTHROPIC_CUSTOM_HEADERS?.split("\n").some((line) => /^\s*authorization\s*:/i.test(line)) === true) {
    return fail(`custom anthropic authorization headers are unsupported. Run /login anthropic ${profile} to use your subscription.`);
  }
  const key = await readApiKey(name, profile);
  if (key !== null) {
    switch (name) {
      case "anthropic": return ok(metered({ account, ...anthropic(new Anthropic({
        apiKey: key, authToken: null, baseURL: ANTHROPIC_API_BASE_URL, fetchOptions: { redirect: "error" },
      }), { promptCache: options.promptCache ?? (config.anthropicPromptCache === true), recovery }, "") }));
      case "openai": return ok(metered({ account, ...openaiApiKey(key, { recovery }) }));
      case "openrouter": return ok(metered({ account, ...openrouter(key, { recovery, retry: null }) }));
    }
  }
  if (name === "openrouter") return fail(`openrouter profile '${profile}' is not signed in; run /login openrouter ${profile}.`);
  if (name === "anthropic") {
    if ((await readClaudeTokens(profile)) === null) return fail(`claude profile '${profile}' is not signed in; run /login anthropic ${profile}.`);
    return ok(metered({ account, ...anthropic(new Anthropic({
      apiKey: null, authToken: null, baseURL: "https://api.anthropic.com",
      credentials: claudeCredentials(profile),
      defaultHeaders: { "anthropic-beta": CLAUDE_BETAS, "x-api-key": null },
      fetchOptions: { redirect: "error" },
    }), { promptCache: options.promptCache ?? (config.anthropicPromptCache === true), recovery: { enabled: true, account, onRetry: event => recordRetry("anthropic", event) } }) }));
  }
  if ((await readCodexTokens(profile)) === null) return fail(`codex profile '${profile}' is not signed in; run /login openai ${profile}.`);
  return ok(metered({ account, ...openai(codexCredentials(profile), { recovery: { enabled: true, account, onRetry: event => recordRetry("openai", event) } }) }));
}
