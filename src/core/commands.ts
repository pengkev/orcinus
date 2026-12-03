import { checkAntigravityProfile, forgetAntigravityProfile, selectAntigravityProfile } from "../api/auth/antigravity-profiles";
import { runAntigravity } from "../api/auth/antigravity";
import { loginAntigravityBrowser, logoutAntigravity } from "../api/auth/antigravity-browser";
import { accountPatch, accounts, apiKeyProfiles, claudeProfiles, codexProfiles, forgetApiKey, parseLogin, saveApiKey, signIn, type Account, type KeyLogin, type ProviderName } from "../api/auth";
import { providerFor } from "../api/model";
import { join } from "node:path";
import { z } from "zod";
import { fail, loadConfig, ok, paths, saveConfig, type Result } from "../config";
import { writeAtomic, type Conversation } from "./conversations";
import { readStatus } from "./daemon/channel";
import { cancel, checkAntigravityDaemon, compactNow, reloadDaemon } from "./daemon/client";
import { renameConversation } from "./lifecycle";
import { enabledOf, hostRegistry } from "./host/remote";
import { chooseRunner, runnerNames } from "./runner/runtime";
import { accountChoices, effortChoices, fastChoices, learnModel, modelChoices, selectSubscription, setEffort, setFast, setModel, subscriptionModels, useAccount, type Choice } from "./settings";
import { openTranscript } from "./transcript";
import { setTrust } from "./trust";

export type CommandContext = {
  conversation: () => Promise<Result<Conversation>>;
  directory: string;
  ensureDaemon: (conversation: string) => Promise<Result<number>>;
  stopAgents: (conversation: string) => Promise<string[]>;
  write: (text: string) => void;
  openBrowser: (url: string) => Promise<void>;
  handOver: (argv: string[]) => Promise<Result<number>>;
  secret: (prompt: string) => Promise<Result<string>>;
  signal: AbortSignal | null;
};

export type Choices = { title: string; choices: Choice<string>[] };
export type Ask =
  | { kind: "pick"; choices: (ctx: CommandContext) => Promise<Result<Choices>> }
  | { kind: "input"; prompt: string; initial: (ctx: CommandContext) => Promise<string> };
export type Run = (args: string[], ctx: CommandContext) => Promise<Result<string>>;
export type CoreCommand = { name: string; args: string; description: string; scoped: boolean; ask: Ask | null; run: Run | null };

const modelOf = async (conversation: Conversation): Promise<string> => conversation.model ?? (await loadConfig()).model;

function withConversation<T>(use: (conversation: Conversation, ctx: CommandContext) => Promise<Result<T>>): (ctx: CommandContext) => Promise<Result<T>> {
  return async ctx => {
    const conversation = await ctx.conversation();
    return conversation.ok ? use(conversation.data, ctx) : conversation;
  };
}

const one = (args: string[]): string => args.join(" ").trim();

const OPENROUTER_EFFORT = "OpenRouter accounts do not support reasoning effort. Use /model to choose a model.";
const OPENROUTER_FAST = "OpenRouter accounts do not support fast mode. Use /model to choose a model.";

async function setModelCommand(args: string[], ctx: CommandContext): Promise<Result<string>> {
  const wanted = one(args);
  if (wanted.length === 0) return fail("usage: model <model>");
  return withConversation(async conversation => {
    const saved = await setModel(conversation, wanted);
    return saved.ok ? ok(`model ${wanted} from the next request`) : saved;
  })(ctx);
}

async function effortCommand(args: string[], ctx: CommandContext): Promise<Result<string>> {
  const level = one(args);
  if (level.length === 0) return fail("usage: effort <level|default>");
  return withConversation(async conversation => {
    if (conversation.antigravity !== null) return fail("Google manages reasoning effort for this chat. Use /model to choose a model.");
    const model = await modelOf(conversation);
    if (providerFor(model) === "openrouter") return fail(OPENROUTER_EFFORT);
    await learnModel(model);
    const saved = await setEffort(conversation, level);
    return saved.ok ? ok(`effort for ${model}: ${level} from the next request`) : saved;
  })(ctx);
}

async function fastCommand(args: string[], ctx: CommandContext): Promise<Result<string>> {
  const arg = one(args);
  if (arg !== "on" && arg !== "off") return fail("usage: fast on|off");
  return withConversation(async conversation => {
    if (conversation.antigravity !== null) return fail("Google manages speed for this chat. Use /model to choose a model.");
    const model = await modelOf(conversation);
    if (providerFor(model) === "openrouter") return fail(OPENROUTER_FAST);
    await learnModel(model);
    const saved = await setFast(conversation, arg === "on");
    return saved.ok ? ok(`fast for ${model}: ${arg} from the next request`) : saved;
  })(ctx);
}

async function signInSubscription(name: string, existingOnly: boolean, ctx: CommandContext): Promise<Result<string>> {
  const conversation = await ctx.conversation();
  if (conversation.ok) {
    const ready = await checkAntigravityDaemon(conversation.data.id, true);
    if (!ready.ok) return ready;
  }
  const selected = await selectAntigravityProfile(name, existingOnly, async (profile, switching) => {
    if (switching) {
      ctx.write(`Choose the Google account for gemini:${profile}.`);
      const loggedOut = await logoutAntigravity(ctx.signal, process.env.PATH ?? "");
      if (!loggedOut.ok) return loggedOut;
    }
    const remote = [process.env.SSH_CONNECTION, process.env.SSH_TTY].some(value => value !== undefined && value.length > 0);
    if (remote) {
      ctx.write(`Follow Google’s terminal sign-in for gemini:${profile}.`);
      return runAntigravity("login", ctx.handOver, process.env.PATH ?? "", null);
    }
    ctx.write(`Waiting for Google sign-in for gemini:${profile}. If a browser opens, choose the account you want to use.`);
    return loginAntigravityBrowser(ctx.signal, process.env.PATH ?? "");
  }, ctx.signal);
  if (!selected.ok) return selected;
  const profile = selected.data;
  const id = `gemini:${profile}`;
  if (!conversation.ok) return ok(`saved ${id}. Select /accounts ${id} inside a chat.`);
  const ready = await checkAntigravityDaemon(conversation.data.id, true);
  if (!ready.ok) return fail(`${id} is saved. ${ready.error} Then select /accounts ${id}.`);
  const used = await selectSubscription(conversation.data, profile, ctx.signal);
  if (!used.ok) return fail(`${id} is saved. ${used.error}`);
  return ok(`${existingOnly ? "using" : "signed in to Google and saved"} ${id} for this chat.${used.data} /model lists available models.`);
}

async function accountsCommand(args: string[], ctx: CommandContext): Promise<Result<string>> {
  const id = one(args);
  if (id.length === 0) return fail("usage: accounts <account>");
  if (id.startsWith("gemini:")) return signInSubscription(id.slice("gemini:".length), true, ctx);
  return withConversation(async conversation => {
    const found = (await accounts()).find(a => a.ok && a.id === id);
    if (found === undefined) return fail(`no account ${id}; accounts lists them`);
    const used = await useAccount(conversation, found);
    return used.ok ? ok(used.data.note) : used;
  })(ctx);
}

const LOGOUT_USAGE = "usage: /logout gemini [name] | /logout openrouter|openai|anthropic <name> (API-key accounts)";

async function logoutCommand(args: string[], ctx: CommandContext): Promise<Result<string>> {
  const [provider, name] = args;
  if ((provider === "openrouter" || provider === "openai" || provider === "anthropic") && name !== undefined && args.length === 2) {
    const removed = await forgetApiKey(provider, name);
    return removed.ok ? removed : fail(`${removed.error}. ${LOGOUT_USAGE}`);
  }
  if (provider !== "gemini" || args.length > 2) return fail(LOGOUT_USAGE);
  const chat = await ctx.conversation();
  return forgetAntigravityProfile(name ?? null, chat.ok ? chat.data.antigravity?.profile ?? null : null, () => logoutAntigravity(ctx.signal, process.env.PATH ?? ""), ctx.signal);
}

function subscriptionProfiles(provider: ProviderName): string[] {
  switch (provider) {
    case "anthropic": return claudeProfiles();
    case "openai": return codexProfiles();
    case "openrouter": return [];
  }
}

async function saveKey(request: KeyLogin, ctx: CommandContext): Promise<Result<null>> {
  const id = `${request.provider}:${request.profile}`;
  if (subscriptionProfiles(request.provider).includes(request.profile)) return fail(`${id} is a subscription sign-in; choose another name for the API key.`);
  const typed = await ctx.secret(`API key for ${id}: `);
  if (!typed.ok) return typed;
  ctx.write(`Checking the API key for ${id}…`);
  return saveApiKey(request.provider, request.profile, typed.data, fetch, ctx.signal);
}

async function loginCommand(args: string[], ctx: CommandContext): Promise<Result<string>> {
  const request = parseLogin(args);
  if (!request.ok) return request;
  if (request.data.provider === "gemini") return signInSubscription(request.data.profile, false, ctx);
  const { provider, profile } = request.data;
  const id = `${provider}:${profile}`;
  const keyed = "apiKey" in request.data;
  if (!keyed && provider !== "openrouter" && apiKeyProfiles(provider).includes(profile)) return fail(`${id} is an API-key account; /logout ${provider} ${profile} first or choose another name.`);
  const signed = "apiKey" in request.data ? await saveKey(request.data, ctx)
    : await signIn(request.data, { write: ctx.write, openBrowser: ctx.openBrowser, ...(ctx.signal === null ? {} : { signal: ctx.signal }) });
  if (!signed.ok) return signed;
  const conversation = await ctx.conversation();
  if (!conversation.ok) {
    await saveConfig(accountPatch(provider, profile));
    return ok(`${id} ${keyed ? "API key saved" : "signed in"}`);
  }
  const account: Account | undefined = (await accounts()).find(a => a.provider === provider && a.profile === profile);
  if (account === undefined || !account.ok) return fail(`signed in to ${id}, but it does not show as signed in yet`);
  const used = await useAccount(conversation.data, account);
  return used.ok ? ok(`signed in to ${id}; ${used.data.note}`) : used;
}

const VIEW_CLEAR = z.object({ head: z.string().nullable(), at: z.number() });
export type ViewClear = z.infer<typeof VIEW_CLEAR>;
const viewClearFile = (conversation: string): string => join(paths.conversation(conversation), "view-clear.json");

export async function readViewClear(conversation: string): Promise<ViewClear | null> {
  const file = Bun.file(viewClearFile(conversation));
  if (!(await file.exists())) return null;
  const parsed = VIEW_CLEAR.safeParse(await file.json().catch((): unknown => null));
  return parsed.success ? parsed.data : null;
}

async function clearView(conversation: string): Promise<void> {
  const head = openTranscript(paths.transcript(conversation, "orchestrator")).head();
  await writeAtomic(viewClearFile(conversation), JSON.stringify({ head, at: Date.now() }));
}

const turning = async (conversation: string): Promise<boolean> => (await readStatus(conversation).catch(() => null))?.state === "turn";

const pick = (choices: (ctx: CommandContext) => Promise<Result<Choices>>): Ask => ({ kind: "pick", choices });

export const COMMANDS: CoreCommand[] = [
  { name: "model", args: "[model]", description: "switch the chat's model", scoped: true, run: setModelCommand,
    ask: pick(withConversation(async conversation => {
      const offered = conversation.antigravity === null ? await modelChoices(await modelOf(conversation)) : await subscriptionModels(conversation.antigravity);
      return offered.ok ? ok({ title: "switch model   (/accounts for another provider)", choices: offered.data }) : offered;
    })) },
  { name: "effort", args: "[level|default]", description: "set the reasoning effort for the chat's model", scoped: true, run: effortCommand,
    ask: pick(withConversation(async conversation => {
      if (conversation.antigravity !== null) return fail("Google manages reasoning effort for this chat. Use /model to choose a model.");
      const model = await modelOf(conversation);
      if (providerFor(model) === "openrouter") return fail(OPENROUTER_EFFORT);
      await learnModel(model);
      return ok({ title: `effort for ${model}   (/effort <level|default> sets directly)`, choices: effortChoices(model, conversation.effort) });
    })) },
  { name: "fast", args: "[on|off]", description: "turn fast mode on or off for the chat's model", scoped: true, run: fastCommand,
    ask: pick(withConversation(async conversation => {
      if (conversation.antigravity !== null) return fail("Google manages speed for this chat. Use /model to choose a model.");
      const model = await modelOf(conversation);
      if (providerFor(model) === "openrouter") return fail(OPENROUTER_FAST);
      await learnModel(model);
      return ok({ title: `fast mode for ${model}   (/fast on|off sets directly)`, choices: fastChoices(conversation.fast).map(c => ({ ...c, value: c.value ? "on" : "off" })) });
    })) },
  { name: "accounts", args: "[account]", description: "list saved accounts, or select one for its provider", scoped: true, run: accountsCommand,
    ask: pick(async ctx => {
      const conversation = await ctx.conversation();
      const listed = await accountChoices(conversation.ok ? await modelOf(conversation.data) : (await loadConfig()).model, conversation.ok ? conversation.data.antigravity : null);
      if (listed.length === 0) return fail("no accounts; login signs in");
      return ok({ title: "accounts: enter selects an account", choices: listed });
    }) },
  { name: "login", args: "gemini <name> | openai|anthropic <name> [--import|--key] | openrouter <name> [--key]", description: "sign in to Anthropic, OpenAI, Google or OpenRouter, or save an Anthropic, OpenAI or OpenRouter API key", scoped: true, run: loginCommand,
    ask: pick(async () => ok({ title: "sign in   (/login <provider> <name>)", choices: [
      { value: "anthropic", label: "anthropic ", detail: "claude subscription", current: false },
      { value: "openai", label: "openai    ", detail: "chatgpt / codex subscription", current: false },
      { value: "gemini", label: "gemini    ", detail: "Google account for Gemini", current: false },
      { value: "openrouter", label: "openrouter", detail: "OpenRouter account", current: false },
      { value: "anthropic --key", label: "anthropic ", detail: "API key", current: false },
      { value: "openai --key", label: "openai    ", detail: "API key", current: false },
      { value: "openrouter --key", label: "openrouter", detail: "API key", current: false },
    ] })) },
  { name: "logout", args: "gemini [name] | openrouter|openai|anthropic <name>", description: "sign out of Google, forget a saved Google account label, or remove an API-key account", scoped: true, ask: null, run: logoutCommand },
  { name: "gemini", args: "", description: "open Google’s CLI in the current project", scoped: true, ask: null,
    run: async (_args, ctx) => {
      const chat = await ctx.conversation();
      const subscription = chat.ok ? chat.data.antigravity : null;
      if (subscription !== null) {
        const active = await checkAntigravityProfile(subscription.profile);
        if (!active.ok) return active;
      }
      const session = await runAntigravity("chat", ctx.handOver, process.env.PATH ?? "", subscription?.model ?? null);
      return session.ok ? ok("back from Gemini") : session;
    } },
  { name: "mux", args: "[runner]", description: "choose where new agents start (plain or a runner plugin); running ones stay", scoped: true,
    run: async (args, ctx) => withConversation(async conversation => {
      const name = one(args);
      if (name.length === 0) return fail("usage: mux <runner>");
      const chosen = await chooseRunner(conversation.id, name);
      return chosen.ok ? ok(`new agents start in ${chosen.data}; running ones stay where they are`) : chosen;
    })(ctx),
    ask: pick(withConversation(async conversation => {
      const names = await runnerNames(conversation.id);
      const current = (await loadConfig()).runner;
      return ok({ title: "runner for new agents", choices: names.map(name => ({ value: name, label: name, detail: "", current: name === current })) });
    })) },
  { name: "notifications", args: "[on|off]", description: "turn terminal notifications and tab status (OSC 9/777/99, BEL, 9;4, 7501) on or off; saved in config.toml", scoped: false,
    run: async args => {
      const arg = one(args);
      if (arg !== "on" && arg !== "off") return fail("usage: notifications on|off");
      const saved = await saveConfig({ notifications: arg === "on" });
      return ok(`notifications ${saved.notifications ? "on" : "off"} (channel ${saved.notificationChannel})`);
    },
    ask: pick(async () => {
      const on = (await loadConfig()).notifications;
      return ok({ title: "terminal notifications and tab status   (/notifications on|off sets directly)", choices: [
        { value: "on", label: "on", detail: "", current: on },
        { value: "off", label: "off", detail: "", current: !on },
      ] });
    }) },
  { name: "compact", args: "", description: "compact the chat's context now", scoped: true, ask: null,
    run: async (_args, ctx) => withConversation(async (conversation, c) => {
      if (conversation.antigravity !== null) return fail("Google manages this chat’s native context.");
      await compactNow(conversation.id);
      const started = await c.ensureDaemon(conversation.id);
      return started.ok ? ok("compacting…") : fail(`daemon: ${started.error}`);
    })(ctx) },
  { name: "rename", args: "\"name\"", description: "rename the chat (and its bubble while that still has the old name)", scoped: true,
    ask: { kind: "input", prompt: "rename to ", initial: async ctx => { const c = await ctx.conversation(); return c.ok ? c.data.name : ""; } },
    run: async (args, ctx) => withConversation(async conversation => {
      const renamed = await renameConversation(conversation.id, args.join(" "));
      if (!renamed.ok) return renamed;
      return ok(`renamed to ${renamed.data.conversation.name}${renamed.data.bubble === null ? "" : " (its bubble too)"}`);
    })(ctx) },
  { name: "stop", args: "", description: "stop the chat's current turn; agents keep running (the TUI's first Ctrl+C)", scoped: true, ask: null,
    run: async (_args, ctx) => withConversation(async conversation => {
      if (!(await turning(conversation.id))) return ok("nothing is running");
      await cancel(conversation.id);
      return ok("cancelling…");
    })(ctx) },
  { name: "reload", args: "", description: "reload the chat's plugins: its plugin host restarts at once with the installed plugin code, watchers and tabs; turns, inbox, memory and agents keep running", scoped: true, ask: null,
    run: async (_args, ctx) => withConversation(async (conversation, c) => reloadDaemon(conversation.id, c.ensureDaemon))(ctx) },
  { name: "kill", args: "", description: "stop the chat's turn and every agent it runs (the TUI's second Ctrl+C: it does it for every open chat, then quits)", scoped: true, ask: null,
    run: async (_args, ctx) => withConversation(async (conversation, c) => {
      if (await turning(conversation.id)) await cancel(conversation.id).catch(() => undefined);
      const stopped = await c.stopAgents(conversation.id).catch((): string[] => []);
      return ok(stopped.length === 0 ? "turn stopped; no agents were running" : `stopped ${stopped.join(", ")}`);
    })(ctx) },
  { name: "clear-chat", args: "", description: "clear the chat's view in a running TUI; the transcript, memory and agent context are unchanged, and a restart shows it again", scoped: true, ask: null,
    run: async (_args, ctx) => withConversation(async conversation => {
      await clearView(conversation.id);
      return ok("chat view cleared; the transcript, memory and agent context are unchanged, and a restart shows it again");
    })(ctx) },
  { name: "trust", args: "[folder]", description: "trust a folder again: its instructions, skills and plugins load (restart agents to pick them up)", scoped: false, ask: null,
    run: async (args, ctx) => { const folder = args[0] ?? ctx.directory; await setTrust(folder, true); return ok(`trusted ${folder}`); } },
  { name: "untrust", args: "[folder]", description: "keep a folder's instructions, skills and plugins off", scoped: false, ask: null,
    run: async (args, ctx) => { const folder = args[0] ?? ctx.directory; await setTrust(folder, false); return ok(`untrusted ${folder}`); } },
  { name: "plugins", args: "", description: "open the Plugins page (CLI: orca plugin list)", scoped: false, ask: null, run: null },
  { name: "close", args: "", description: "close the TUI; the daemon and agents keep running", scoped: false, ask: null, run: null },
  { name: "close-tab", args: "", description: "close the chat's tab; the chat stays", scoped: false, ask: null, run: null },
  { name: "help", args: "", description: "show the keys and commands (CLI: orca help)", scoped: false, ask: null, run: null },
  { name: "quit", args: "", description: "quit the TUI; the daemon and agents keep running (same as /close)", scoped: false, ask: null, run: null },
];

export const command = (name: string): CoreCommand | null => COMMANDS.find(c => c.name === name) ?? null;

export const rejectsArguments = (c: CoreCommand, args: string[]): boolean => c.args.length === 0 && args.length > 0;

export function commandUsage(c: CoreCommand): string {
  return `orca ${c.name}${c.args.length > 0 ? ` ${c.args}` : ""}${c.scoped ? " [--conversation id]" : ""}`;
}

export type PluginCommand = { plugin: string; name: string; description: string };

export async function pluginCommands(conversation: string): Promise<PluginCommand[]> {
  const registry = await hostRegistry(conversation);
  if (!registry.ok) return [];
  return enabledOf(registry.data).flatMap(plugin => plugin.manifest.contributes.commands.map(c => ({ plugin: plugin.name, name: c.name, description: c.description })));
}
