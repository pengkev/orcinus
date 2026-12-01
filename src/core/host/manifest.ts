import { join } from "node:path";
import { z } from "zod";
import { fail, ok, parseJson, type Result } from "../../config";
import { RoleRecord } from "../roles";
import { CORE_TOOL_NAMES } from "../tools/registry";
import { EVENT_NAME } from "../plugins/contracts";
import type { LoadedPlugin } from "../plugins/loader";
import type { PluginBackground, PluginUi } from "../plugins/types";

export const PLUGIN_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,39}$/;
export const HOOK_EVENTS = ["core/tool.before", "core/tool.after", "core/request.before", "core/input"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

const Schema = z.record(z.string(), z.json());
const Role = RoleRecord;

const FoldRecord = z.object({ one: z.string(), many: z.string(), opens: z.string().nullable().default(null) });
const ViewRecord = z.object({ label: z.array(z.string()).default([]), fold: FoldRecord.nullable().default(null) });
const ToolRecord = z.object({
  name: z.string().regex(TOOL_NAME), roles: z.array(Role).min(1), description: z.string().min(1), input: Schema,
  replaces: z.boolean().default(false), parallel: z.union([z.boolean(), z.record(z.string(), z.array(z.json()))]).default(false),
  view: ViewRecord.nullable().default(null),
});
const HookRecord = z.object({ event: z.enum(HOOK_EVENTS), tools: z.array(z.string()).nullable().default(null), roles: z.array(Role).nullable().default(null) });
const EventRecord = z.object({ about: z.string(), payload: Schema, answer: Schema.nullable().default(null), box: z.boolean().default(false) });
const ArgRecord = z.object({ name: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/), type: z.enum(["string", "integer", "rest"]).default("string") });
const CommandRecord = z.object({ name: z.string().regex(PLUGIN_NAME), description: z.string(), args: z.array(ArgRecord).default([]), confirm: z.string().nullable().default(null) });
const ActionRecord = z.object({ key: z.string().length(1), label: z.string(), command: z.string().nullable().default(null), args: z.array(z.string()).default([]) });
const TabRecord = z.object({ id: z.string().regex(PLUGIN_NAME), title: z.string(), chord: z.string().length(1).nullable().default(null), actions: z.array(ActionRecord).default([]) });
const StatusRecord = z.object({ id: z.string(), one: z.string(), many: z.string() });
const RetentionRecord = z.object({ tab: z.string().min(1), archiveAfterDays: z.number().positive().nullable().default(null), purgeAfterDays: z.number().positive() });
const BundleRecord = z.object({ name: z.string().regex(PLUGIN_NAME), role: Role, prompt: z.string(), plugins: z.array(z.string()) });
const GuardRecord = z.object({ id: z.string(), group: z.enum(["efficiency", "security"]), reason: z.string() });
const ServiceRecord = z.object({ name: z.string(), about: z.string() });

const ContributesRecord = z.object({
  tools: z.array(ToolRecord).default([]),
  prompt: z.array(z.object({ role: Role, text: z.string() })).default([]),
  skills: z.array(z.string()).default([]),
  storage: z.array(z.object({ scope: z.enum(["conversation", "bubble", "global"]), about: z.string() })).default([]),
  hooks: z.array(HookRecord).default([]),
  events: z.record(z.string().regex(EVENT_NAME), EventRecord).default({}),
  hears: z.array(z.string().regex(EVENT_NAME)).default([]),
  commands: z.array(CommandRecord).default([]),
  tabs: z.array(TabRecord).default([]),
  status: z.array(StatusRecord).default([]),
  memory: z.object({ title: z.string() }).nullable().default(null),
  retention: z.array(RetentionRecord).default([]),
  settings: Schema.nullable().default(null),
  runner: z.object({ name: z.string().regex(PLUGIN_NAME) }).nullable().default(null),
  bundles: z.array(BundleRecord).default([]),
  guard: z.array(GuardRecord).default([]),
  services: z.array(ServiceRecord).default([]),
});

export const ManifestRecord = z.object({
  name: z.string().regex(PLUGIN_NAME),
  version: z.string().default("0.0.0"),
  description: z.string().min(1),
  main: z.string().nullable().default(null),
  contributes: ContributesRecord.prefault({}),
  activation: z.array(z.string()).nullable().default(null),
});

export type Manifest = z.infer<typeof ManifestRecord>;
export type Contributes = Manifest["contributes"];
export type ManifestTool = Contributes["tools"][number];
export type ManifestHook = Contributes["hooks"][number];
export type ManifestEvent = Contributes["events"][string];
export type ManifestCommand = Contributes["commands"][number];
export type ManifestTab = Contributes["tabs"][number];
export type ManifestFold = z.infer<typeof FoldRecord>;

export const MANIFEST_FILE = "plugin.json";

const issues = (error: z.ZodError): string => error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ");

export function manifestProblems(manifest: Manifest, folder: string | null): string[] {
  const out: string[] = [];
  const c = manifest.contributes;
  if (folder !== null && manifest.name !== folder) out.push(`name "${manifest.name}" must match its folder "${folder}"`);
  if (manifest.name === "core") out.push("name \"core\" is reserved for the core's events");
  const tools = new Set<string>();
  for (const tool of c.tools) {
    if (tools.has(tool.name)) out.push(`tool ${tool.name} is declared twice`);
    tools.add(tool.name);
    if (CORE_TOOL_NAMES.includes(tool.name) && !tool.replaces) out.push(`tool ${tool.name} has a core tool's name; set replaces: true to replace it`);
    if (tool.input.type !== "object") out.push(`tool ${tool.name}: input must be an object JSON Schema`);
  }
  const prompts = new Set<string>();
  for (const line of c.prompt) {
    const key = `${line.role}\0${line.text}`;
    if (prompts.has(key)) out.push(`prompt line for ${line.role} is declared twice (reviewer is a worker)`);
    prompts.add(key);
  }
  for (const name of Object.keys(c.events)) if (!name.startsWith(`${manifest.name}/`)) out.push(`event ${name} must be named ${manifest.name}/<event>`);
  const commands = new Set<string>();
  for (const command of c.commands) { if (commands.has(command.name)) out.push(`command ${command.name} is declared twice`); commands.add(command.name); }
  for (const tab of c.tabs) for (const action of tab.actions) if (action.command !== null && !commands.has(action.command)) out.push(`tab ${tab.id} action ${action.key} runs command ${action.command}, which is not declared`);
  for (const retention of c.retention) if (!c.tabs.some(tab => tab.id === retention.tab) && manifest.main !== null) out.push(`retention names tab ${retention.tab}, which is not declared`);
  for (const event of manifest.activation ?? []) if (!/^on(Start|Tool:.+|Event:.+|Tab:.+|Command:.+|Status:.+)$/.test(event)) out.push(`activation ${event} is not onStart, onTool:, onEvent:, onTab:, onCommand: or onStatus:`);
  return out;
}

export function parseManifest(raw: unknown, folder: string | null): Result<Manifest> {
  const parsed = ManifestRecord.safeParse(raw);
  if (!parsed.success) return fail(`plugin.json: ${issues(parsed.error)}`);
  const problems = manifestProblems(parsed.data, folder);
  return problems.length === 0 ? ok(parsed.data) : fail(`plugin.json: ${problems.join("; ")}`);
}

export async function readManifest(dir: string, folder: string | null): Promise<Result<Manifest>> {
  const file = Bun.file(join(dir, MANIFEST_FILE));
  if (!await file.exists()) return fail(`no ${MANIFEST_FILE}`);
  const json = parseJson(await file.text());
  return json.ok ? parseManifest(json.data, folder) : fail(`plugin.json is not JSON: ${json.error}`);
}

export function activationEvents(manifest: Manifest): string[] {
  const c = manifest.contributes;
  const events = new Set<string>(manifest.activation ?? []);
  for (const tool of c.tools) events.add(`onTool:${tool.name}`);
  for (const hook of c.hooks) events.add(`onEvent:${hook.event}`);
  for (const name of c.hears) events.add(`onEvent:${name}`);
  for (const tab of c.tabs) events.add(`onTab:${tab.id}`);
  for (const command of c.commands) events.add(`onCommand:${command.name}`);
  for (const status of c.status) events.add(`onStatus:${status.id}`);
  if (c.memory !== null) events.add("onEvent:core/memory.collect");
  if (c.retention.length > 0) events.add("onEvent:core/retention.settled");
  if (c.runner !== null) events.add("onEvent:core/agent.launch");
  for (const [name, event] of Object.entries(c.events)) if (event.box) events.add(`onEvent:${name}`);
  return [...events].sort();
}

const FIELD = /\{([a-zA-Z0-9_.]+)\}/g;

const fieldValue = (values: Record<string, unknown>, path: string): string | null => {
  let current: unknown = values;
  for (const key of path.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return null;
    current = Object.entries(current).find(([name]) => name === key)?.[1];
  }
  if (typeof current === "string") return current;
  if (typeof current === "number" || typeof current === "boolean") return String(current);
  return null;
};

export function fillTemplate(template: string, values: Record<string, unknown>): string | null {
  const state = { missing: false };
  const filled = template.replace(FIELD, (_match, path: string) => {
    const value = fieldValue(values, path);
    if (value === null) { state.missing = true; return ""; }
    return value;
  });
  return state.missing ? null : filled;
}

export function firstTemplate(templates: string[], values: Record<string, unknown>): string | null {
  for (const template of templates) {
    const filled = fillTemplate(template, values);
    if (filled !== null) return filled;
  }
  return null;
}

export const countLabel = (one: string, many: string, n: number): string => (n === 1 ? one : many).replaceAll("{n}", String(n));

export function parallelMatch(rule: ManifestTool["parallel"], input: Record<string, unknown>): boolean {
  if (typeof rule === "boolean") return rule;
  const entries = Object.entries(rule);
  return entries.length > 0 && entries.every(([key, allowed]) => allowed.some(value => JSON.stringify(value) === JSON.stringify(input[key])));
}

const probe = (label: (n: number) => string): { one: string; many: string } | null => {
  try {
    const one = label(1), many = label(7);
    if (!one.includes("1") || !many.includes("7")) return null;
    return { one: one.replace("1", "{n}"), many: many.replace("7", "{n}") };
  } catch { return null; }
};

export function deriveManifest(loaded: LoadedPlugin, ui: PluginUi | null, background: PluginBackground | null): Manifest {
  const p = loaded.plugin;
  const folds = ui?.folds ?? {};
  const hooks: Contributes["hooks"] = [
    ...(p.hooks.beforeTool.length > 0 || p.guard.length > 0 ? [{ event: "core/tool.before" as const, tools: p.hooks.beforeTool.length > 0 ? null : ["bash"], roles: null }] : []),
    ...(p.hooks.afterTool.length > 0 ? [{ event: "core/tool.after" as const, tools: null, roles: null }] : []),
    ...(p.hooks.beforeRequest.length > 0 ? [{ event: "core/request.before" as const, tools: null, roles: null }] : []),
    ...(p.hooks.onInput.length > 0 ? [{ event: "core/input" as const, tools: null, roles: null }] : []),
  ];
  const events: Contributes["events"] = {};
  for (const contract of p.emits) events[contract.name] = { about: contract.about, payload: {}, answer: null, box: contract.display !== null };
  const memory = background?.memory ?? null, runner = background?.runner ?? null;
  return {
    name: p.name, version: "legacy", description: p.description, main: null, activation: null,
    contributes: {
      tools: p.tools.map(entry => {
        const fold = folds[entry.tool.spec.name];
        const titles = fold === undefined ? null : probe(fold.title);
        return {
          name: entry.tool.spec.name, roles: entry.roles, description: entry.tool.spec.description ?? "", input: Schema.catch({ type: "object" }).parse(entry.tool.spec.input_schema),
          replaces: entry.replaces, parallel: false,
          view: fold === undefined ? null : { label: [], fold: { one: titles?.one ?? `{n} ${entry.tool.spec.name}`, many: titles?.many ?? `{n} ${entry.tool.spec.name}`, opens: fold.opens } },
        };
      }),
      prompt: p.prompt, skills: p.skills, storage: p.storage, hooks, events,
      hears: [...new Set(p.on.map(listener => listener.event))],
      commands: (ui?.commands ?? []).map(command => ({ name: command.name, description: command.description, args: [{ name: "args", type: "rest" as const }], confirm: null })),
      tabs: (ui?.tabs ?? []).map(tab => ({ id: tab.id, title: tab.title, chord: tab.chord, actions: tab.actions.map(action => ({ key: action.key, label: action.label, command: null, args: [] })) })),
      status: (ui?.counts ?? []).map(count => ({ id: count.id, ...(probe(count.label) ?? { one: "{n}", many: "{n}" }) })),
      memory: memory === null ? null : { title: memory.title },
      retention: p.retention.map(r => ({ tab: r.tab, archiveAfterDays: r.archiveAfterDays, purgeAfterDays: r.purgeAfterDays })),
      settings: null,
      runner: runner === null ? null : { name: runner.name },
      bundles: p.bundles,
      guard: p.guard.map(rule => ({ id: rule.id, group: rule.group, reason: rule.reason })),
      services: p.provides.map(service => ({ name: service.name, about: service.about })),
    },
  };
}
