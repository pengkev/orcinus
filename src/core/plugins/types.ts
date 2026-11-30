import type { MessageParam, Tool as ApiTool } from "@anthropic-ai/sdk/resources/messages";
import type { GuardRule } from "../tools/bash/guard";
import type { MemorySection } from "../loop/rolling";
import type { AgentInfo, Tool, ToolResult } from "../tools/registry";
import type { Message, Role } from "../types";
import type { z } from "zod";
import type { Result } from "../../config";

export type StorageScope = "conversation" | "bubble" | "global";

export type PluginContext = {
  plugin: string;
  conversation: string;
  agent: string;
  role: Role;
  branch: string | null;
  cwd: string;
  data: (scope: StorageScope) => Promise<Result<string>>;
  links: Links;
};

export type BlockPost = { kind: string; data: unknown; title: string | null; model: string | null };
export type PostBlock = (block: BlockPost) => Promise<Result<string>>;

export type Links = {
  call: (plugin: string, service: string, input: unknown) => Promise<Result<unknown>>;
  emit: (event: string, payload: unknown) => Promise<Result<number>>;
  runner: () => Promise<Runner>;
  runnerNamed: (name: string) => Promise<Runner | null>;
  block: PostBlock;
};

export type LinkContext = BackgroundContext & { from: string };
export type Service = { name: string; about: string; run: (input: unknown, ctx: LinkContext) => Promise<Result<unknown>> };
export type PluginEvent = { name: string; about: string; check: (payload: unknown) => Result<unknown> };
export type ListenerBlock = (payload: unknown) => BlockPost | null;
export type Listener = { event: string; run: (payload: unknown, ctx: LinkContext) => Promise<void>; block: ListenerBlock | null };

const parsed = <T>(schema: z.ZodType<T>, value: unknown, what: string): Result<T> => {
  const result = schema.safeParse(value);
  return result.success ? { ok: true, data: result.data } : { ok: false, error: `${what}: ${result.error.issues.map(i => `${i.path.join(".")} ${i.message}`).join("; ")}` };
};

export function defineService<I>(name: string, about: string, input: z.ZodType<I>, run: (input: I, ctx: LinkContext) => Promise<Result<unknown>>): Service {
  return { name, about, run: async (raw, ctx) => { const value = parsed(input, raw, `${name} input`); return value.ok ? run(value.data, ctx) : value; } };
}

export function defineEvent<P>(name: string, about: string, payload: z.ZodType<P>): PluginEvent {
  return { name, about, check: raw => parsed(payload, raw, `${name} payload`) };
}

export function listen<P>(event: string, payload: z.ZodType<P>, run: (payload: P, ctx: LinkContext) => Promise<void>): Listener {
  return { event, run: async (raw, ctx) => { const value = parsed(payload, raw, `${event} payload`); if (value.ok) await run(value.data, ctx); }, block: null };
}

export function blockOn<P>(event: string, payload: z.ZodType<P>, block: (payload: P) => BlockPost | null): Listener {
  return { event, run: async () => {}, block: raw => { const value = parsed(payload, raw, `${event} payload`); return value.ok ? block(value.data) : null; } };
}

export type ToolCallInfo = { name: string; input: Record<string, unknown> };

export type BeforeToolResult =
  | { action: "run"; input: Record<string, unknown> }
  | { action: "block"; reason: string }
  | { action: "ask"; question: string };
export type BeforeTool = (call: ToolCallInfo, ctx: PluginContext) => Promise<BeforeToolResult>;
export type AfterTool = (call: ToolCallInfo, result: { ok: boolean; content: ToolResult }, ctx: PluginContext) => Promise<{ ok: boolean; content: ToolResult }>;
export type RequestShape = { system: string; messages: MessageParam[]; tools: ApiTool[] };
export type BeforeRequest = (request: RequestShape, ctx: PluginContext) => Promise<RequestShape>;
export type OnInput = (message: Message, ctx: PluginContext) => Promise<{ action: "keep"; text: string } | { action: "drop"; reason: string }>;

export type PluginHooks = { beforeTool: BeforeTool[]; afterTool: AfterTool[]; beforeRequest: BeforeRequest[]; onInput: OnInput[] };

export type PluginTool = { tool: Tool; roles: Role[]; replaces: boolean };

export type Bundle = { name: string; role: Role; prompt: string; plugins: string[] };

export type SettledItem = { id: string; at: string };
export type Retention = {
  tab: string;
  archiveAfterDays: number | null;
  purgeAfterDays: number;
  settled: (ctx: BackgroundContext) => Promise<SettledItem[]>;
  locate: (id: string, ctx: BackgroundContext) => Promise<string | null>;
  purge: (ids: string[], ctx: BackgroundContext) => Promise<void>;
};

export type Plugin = {
  name: string;
  description: string;
  tools: PluginTool[];
  prompt: { role: Role; text: string }[];
  skills: string[];
  storage: { scope: StorageScope; about: string }[];
  hooks: PluginHooks;
  guard: GuardRule[];
  bundles: Bundle[];
  retention: Retention[];
  provides: Service[];
  uses: string[];
  emits: PluginEvent[];
  on: Listener[];
  ui: string | null;
  background: string | null;
};

export const noHooks = (): PluginHooks => ({ beforeTool: [], afterTool: [], beforeRequest: [], onInput: [] });

export function definePlugin(plugin: Plugin): Plugin {
  return plugin;
}

export type Tone = "normal" | "good" | "warn" | "bad" | "dim";
export type Row = { id: string; name: string; status: string; info: string; tone: Tone };
export type Section = { title: string; lines: string[] };

export type PickOptions = { current?: number | null; digits?: boolean };

export type UiHost = PluginContext & {
  note: (text: string) => void;
  confirm: (question: string) => Promise<boolean>;
  input: (prompt: string, initial: string) => Promise<string | null>;
  pick: (title: string, options: string[], opts?: PickOptions) => Promise<number | null>;
  say: (text: string) => Promise<void>;
  open: (path: string) => Promise<void>;
  attach: (attach: Attach) => Promise<void>;
};

export type TabAction = { key: string; label: string; run: (row: Row | null, host: UiHost) => Promise<void> };
export type Tab = {
  id: string;
  title: string;
  chord: string | null;
  rows: (ctx: PluginContext) => Promise<Row[]>;
  details: (row: Row, ctx: PluginContext) => Promise<Section[]>;
  actions: TabAction[];
};
export type Count = { id: string; count: (ctx: PluginContext) => Promise<number | null>; label: (n: number) => string };
export type Command = { name: string; description: string; run: (args: string, host: UiHost) => Promise<void> };
export type ToolLine = { label: (input: Record<string, unknown>) => string; summary: (outcome: { ok: boolean; text: string }) => { summary: string; failed: boolean } };
export type Fold = { title: (n: number) => string; items: (input: Record<string, unknown>, outcome: { ok: boolean; text: string }) => string[]; opens: string | null };

export type BlockSpan = { text: string; tone: Tone; bold: boolean; link: string | null };
export type BlockLine = BlockSpan[];
export type BlockSlot = { render: (data: unknown, width: number) => BlockLine[] };

export const span = (text: string, tone: Tone = "normal"): BlockSpan => ({ text, tone, bold: false, link: null });

export type PluginUi = { tabs: Tab[]; counts: Count[]; commands: Command[]; toolLines: Record<string, ToolLine>; folds: Record<string, Fold>; blocks: Record<string, BlockSlot> };

export function defineUi(ui: PluginUi): PluginUi;
export function defineUi(ui: Omit<PluginUi, "blocks">): PluginUi;
export function defineUi(ui: PluginUi | Omit<PluginUi, "blocks">): PluginUi {
  return "blocks" in ui ? ui : { ...ui, blocks: {} };
}

export type BackgroundContext = Omit<PluginContext, "agent" | "role" | "cwd" | "branch"> & {
  directory: string;
  notify: (text: string) => Promise<void>;
  tell: (agent: string, text: string) => Promise<void>;
  agents: () => Promise<AgentInfo[]>;
};
export type Watcher = { name: string; everyMs: number; run: (ctx: BackgroundContext) => Promise<void> };

export type Launch = { conversation: string; agent: string; argv: string[]; cwd: string; env: Record<string, string>; log: string };
export type Runner = {
  name: string;
  start: (launch: Launch) => Promise<{ handle: string; pid: number | null }>;
  alive: (conversation: string) => Promise<string[] | null>;
  stop: (conversation: string, agent: string) => Promise<void>;
  attach: (conversation: string, label: string) => Promise<Result<Attach>>;
};
export type Attach = { kind: "shown"; note: string } | { kind: "terminal"; argv: string[] };
export type BackgroundHook = (ctx: BackgroundContext) => Promise<void>;
export type PluginMemory = { title: string; text: (ctx: BackgroundContext) => Promise<string> };

export type PluginBackground = { watchers: Watcher[]; memory: PluginMemory | null; runner: Runner | null; stop: BackgroundHook | null; remove: BackgroundHook | null };

export function defineBackground(background: PluginBackground): PluginBackground {
  return background;
}

export type { GuardInput, ShellCommand } from "../tools/bash/guard";
export type { GuardRule, MemorySection, Result };
