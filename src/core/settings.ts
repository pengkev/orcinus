import { modelProvider, provider } from "../api";
import { accounts, type Account, type ProviderName } from "../api/auth";
import { modelCapabilities, providerFor } from "../api/model";
import { loadConfig, ok, fail, saveConfig, type Config, type Result } from "../config";
import { saveConversation, type Conversation } from "./conversations";
import { learnCatalog } from "./session";

export type Choice<T> = { value: T; label: string; detail: string; current: boolean };

export const RECENT_MODELS = 6;

export function recentModels(ids: string[], current: string): string[] {
  const head = ids.slice(0, RECENT_MODELS);
  return ids.includes(current) && !head.includes(current) ? [...head, current] : head;
}

function selectedAccount(model: string, config: Config): { provider: ProviderName; profile: string } {
  const name = providerFor(model);
  const configured = name === "anthropic" ? config.account : config.openaiAccount;
  return { provider: name, profile: configured.length > 0 ? configured : "default" };
}

export async function learnModel(model: string): Promise<boolean> {
  const config = await loadConfig();
  if (config.modelTransport === "chat") return false;
  const loaded = await modelProvider(model, config);
  return loaded.ok ? learnCatalog(model, loaded.data, true) : false;
}

export async function modelChoices(model: string): Promise<Result<Choice<string>[]>> {
  const config = await loadConfig();
  const loaded = await modelProvider(model, config);
  if (!loaded.ok) return loaded;
  const label = config.modelTransport === "chat" ? "chat API" : loaded.data.name;
  try {
    const ids = await loaded.data.models();
    return ok(recentModels(ids, model).map(id => ({ value: id, label: id, detail: label, current: id === model })));
  } catch (error) { return fail(`${label}: ${error instanceof Error ? error.message : String(error)}`); }
}

export function effortChoices(model: string, effort: string | null): Choice<string>[] {
  const current = effort ?? "default";
  return ["default", ...modelCapabilities(model).effort].map(value => ({ value, label: value, detail: "", current: value === current }));
}

export function fastChoices(fast: boolean): Choice<boolean>[] {
  return [{ value: false, label: "off", detail: "", current: !fast }, { value: true, label: "on", detail: "", current: fast }];
}

export async function accountChoices(model: string): Promise<Choice<Account>[]> {
  const config = await loadConfig();
  const selected = selectedAccount(model, config);
  return (await accounts(config.modelTransport === "subscription" ? selected : undefined)).filter(a => a.ok)
    .map(a => ({ value: a, current: a.active, label: a.id.padEnd(22), detail: a.source }));
}

export async function setModel(conversation: Conversation, model: string): Promise<Result<Conversation>> {
  const effort = modelCapabilities(model).effort.some(e => e === conversation.effort) ? conversation.effort : null;
  const fast = conversation.fast && modelCapabilities(model).fast;
  const next = { ...conversation, model, effort, fast };
  await saveConversation(next);
  return ok(next);
}

export async function setEffort(conversation: Conversation, level: string): Promise<Result<Conversation>> {
  const config = await loadConfig();
  if (config.modelTransport === "chat" && level !== "default") return fail("effort overrides require modelTransport = \"subscription\"");
  const model = conversation.model ?? config.model;
  if (level !== "default" && !modelCapabilities(model).effort.some(e => e === level)) return fail(`effort ${level} is unsupported for ${model}`);
  const next = { ...conversation, effort: level === "default" ? null : level };
  await saveConversation(next);
  return ok(next);
}

export async function setFast(conversation: Conversation, on: boolean): Promise<Result<Conversation>> {
  const config = await loadConfig();
  if (config.modelTransport === "chat" && on) return fail("fast mode requires modelTransport = \"subscription\"");
  const model = conversation.model ?? config.model;
  if (on && !modelCapabilities(model).fast) return fail(`fast mode is unsupported for ${model}`);
  const next = { ...conversation, fast: on };
  await saveConversation(next);
  return ok(next);
}

export async function useAccount(conversation: Conversation, account: Account): Promise<Result<{ conversation: Conversation; note: string }>> {
  const config = await loadConfig();
  if (config.modelTransport === "chat") return fail("account selection requires modelTransport = \"subscription\"");
  const model = conversation.model ?? config.model;
  const profile = account.profile === "default" ? "" : account.profile;
  if (providerFor(model) === account.provider) {
    await saveConfig(account.provider === "anthropic" ? { account: profile } : { openaiAccount: profile });
    return ok({ conversation, note: `using ${account.id} from the next request` });
  }
  const loaded = await provider(account.provider, { profile: account.profile });
  if (!loaded.ok) return loaded;
  const offered = await loaded.data.models().catch((): string[] => []);
  const next = offered.at(0);
  if (next === undefined) return fail(`${account.provider} offers no models for ${account.id}; this chat keeps ${model}`);
  await saveConfig(account.provider === "anthropic" ? { account: profile } : { openaiAccount: profile });
  const moved = await setModel(conversation, next);
  if (!moved.ok) return moved;
  return ok({ conversation: moved.data, note: `using ${account.id}; the model changed from ${model} to ${next} (model picks another)` });
}
