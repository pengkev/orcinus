import { claudeProfiles, readClaudeTokens } from "./claude";
import { codexProfiles, readCodexTokens } from "./codex";
import { validateProfile } from "./oauth";
import { apiKeyProfiles, readApiKey } from "./api-keys";
import { loadConfig, type Config } from "../../config";

export type ProviderName = "anthropic" | "openai" | "openrouter";

export type AccountRef = { provider: ProviderName; profile: string };
export const accountId = (ref: AccountRef) => `${ref.provider}:${ref.profile}`;

export type Account = {
  id: string;
  provider: ProviderName;
  profile: string;
  ok: boolean;
  active: boolean;
  source: string;
};

export const activeProfile = (configured: string) => validateProfile(configured !== "" ? configured : "default");

export function configuredProfile(config: Config, name: ProviderName): string {
  switch (name) {
    case "anthropic": return config.account;
    case "openai": return config.openaiAccount;
    case "openrouter": return config.openrouterAccount;
  }
}

export function accountPatch(name: ProviderName, profile: string): Partial<Config> {
  const saved = profile === "default" ? "" : profile;
  switch (name) {
    case "anthropic": return { account: saved };
    case "openai": return { openaiAccount: saved };
    case "openrouter": return { openrouterAccount: saved };
  }
}

export async function legacyProfile(name: ProviderName): Promise<string> {
  return activeProfile(configuredProfile(await loadConfig(), name));
}

const SUBSCRIPTIONS: Record<ProviderName, { profiles: () => string[]; signedIn: (profile: string) => Promise<boolean>; source: string } | null> = {
  anthropic: { profiles: claudeProfiles, signedIn: profile => readClaudeTokens(profile).then(tokens => tokens !== null), source: "claude code (claude subscription)" },
  openai: { profiles: codexProfiles, signedIn: profile => readCodexTokens(profile).then(tokens => tokens !== null), source: "codex (chatgpt subscription)" },
  openrouter: null,
};

export async function accounts(selected?: AccountRef): Promise<Account[]> {
  const out: Account[] = [];
  const names: ProviderName[] = ["anthropic", "openai", "openrouter"];
  const add = (name: ProviderName, profile: string, ok: boolean, source: string, retry: string): void => {
    out.push({ id: `${name}:${profile}`, provider: name, profile, ok, active: selected?.provider === name && selected.profile === profile,
      source: ok ? source : `not signed in or invalid credentials; orca login ${name} ${profile}${retry}` });
  };
  for (const name of names) {
    const keys = apiKeyProfiles(name);
    const subscription = SUBSCRIPTIONS[name];
    if (subscription !== null) for (const profile of subscription.profiles()) {
      if (keys.includes(profile)) continue;
      add(name, profile, await subscription.signedIn(profile).catch(() => false), subscription.source, "");
    }
    for (const profile of keys) add(name, profile, await readApiKey(name, profile).then(key => key !== null, () => false), `${name} (API key)`, name === "openrouter" ? "" : " --key");
  }
  return out;
}
