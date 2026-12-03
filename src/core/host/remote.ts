import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, parseJson, paths, type Result } from "../../config";
import { pluginData } from "../bubbles";
import type { LoopHooks } from "../loop/hooks";
import type { AfterTool, Attach, BeforeRequest, BeforeTool, BeforeToolResult, Links, OnInput, PluginContext, Retention, Row, Runner, Section } from "../plugins/types";
import type { Tool, ToolContext, ToolResult } from "../tools/registry";
import type { Role } from "../types";
import { hostCall, type Frontend } from "./client";
import { parallelMatch, type ManifestTool } from "./manifest";
import { RegistryRecord, type Registry, type RegistryPlugin } from "./plugin";
import { AttachRecord, ToolAnswerRecord, ToolResultRecord, type CallerInfo } from "./protocol";

const registryFile = (conversation: string): string => join(paths.host(conversation), "registry.json");

export async function hostRegistry(conversation: string): Promise<Result<Registry>> {
  const live = await hostCall(conversation, "registry", {}, RegistryRecord);
  if (live.ok) return live;
  const raw = parseJson(await Bun.file(registryFile(conversation)).text().catch(() => ""));
  const cached = raw.ok ? RegistryRecord.safeParse(raw.data) : null;
  if (cached === null || !cached.success) return live;
  return ok({ ...cached.data, problems: [...cached.data.problems, { name: "host", dir: "", problem: `${live.error} (using the last known plugin list; plugin tools fail and tool.before hooks block until it is back)` }] });
}

export function enabledOf(registry: Registry): RegistryPlugin[] {
  return registry.enabled.flatMap(name => { const found = registry.plugins.find(p => p.name === name); return found === undefined ? [] : [found]; });
}

const Unknown = z.unknown();

function caller(ctx: ToolContext): CallerInfo {
  return { conversation: ctx.conversation, agent: ctx.agent, role: ctx.role, branch: ctx.branch, cwd: ctx.cwd, data: ctx.data, trusted: ctx.trusted, pluginSkills: ctx.pluginSkills, callId: ctx.callId, model: ctx.model };
}

function hookCaller(ctx: PluginContext): CallerInfo {
  return { conversation: ctx.conversation, agent: ctx.agent, role: ctx.role, branch: ctx.branch, cwd: ctx.cwd, data: paths.data(ctx.conversation), trusted: false, pluginSkills: [], callId: "", model: "" };
}

export function remoteTool(conversation: string, plugin: string, entry: ManifestTool): Tool {
  return {
    spec: { name: entry.name, description: entry.description, input_schema: { ...entry.input, type: "object" } },
    parallel: input => parallelMatch(entry.parallel, input),
    async run(input, ctx) {
      const answer = await hostCall(conversation, "tool", { plugin, tool: entry.name, input, caller: caller(ctx) }, ToolAnswerRecord, { frontend: null, signal: ctx.signal, repeat: false });
      if (!answer.ok) throw new Error(answer.error);
      if (answer.data.ok === false) throw new Error(typeof answer.data.content === "string" ? answer.data.content : "the plugin tool failed");
      return answer.data.content;
    },
  };
}

const BeforeAnswer = z.discriminatedUnion("action", [
  z.object({ action: z.literal("run"), input: z.record(z.string(), z.unknown()) }), z.object({ action: z.literal("block"), reason: z.string() }), z.object({ action: z.literal("ask"), question: z.string() }),
]);
const AfterAnswer = z.object({ ok: z.boolean(), content: ToolResultRecord });
const RequestAnswer = z.object({ system: z.string(), messages: z.array(z.custom<never>(() => true)), tools: z.array(z.custom<never>(() => true)) });
const InputAnswer = z.discriminatedUnion("action", [z.object({ action: z.literal("keep"), text: z.string() }), z.object({ action: z.literal("drop"), reason: z.string() })]);

const appendNotice = (content: ToolResult, notice: string): ToolResult => typeof content === "string" ? `${content}\n${notice}` : [...content, { type: "text", text: notice }];

export function remoteHooks(conversation: string, plugins: RegistryPlugin[], role: Role, contextFor: (plugin: string) => PluginContext): LoopHooks {
  const hooks: LoopHooks = { beforeTool: [], afterTool: [], beforeRequest: [], onInput: [] };
  for (const plugin of plugins) {
    const entries = plugin.manifest.contributes.hooks.filter(h => h.roles === null || h.roles.some(r => r === role));
    if (entries.length === 0) continue;
    const ctx = contextFor(plugin.name);
    const wants = (event: string, tool: string): boolean => entries.some(h => h.event === event && (h.tools === null || h.tools.includes(tool)));
    const call = <T>(event: string, payload: unknown, schema: z.ZodType<T>, c: PluginContext): Promise<Result<T>> =>
      hostCall(conversation, "hook", { plugin: plugin.name, event, payload, caller: hookCaller(c) }, schema, { frontend: null, signal: null, repeat: event !== "core/tool.after" });
    if (entries.some(h => h.event === "core/tool.before")) {
      const hook: BeforeTool = async (tool, c): Promise<BeforeToolResult> => {
        if (!wants("core/tool.before", tool.name)) return { action: "run", input: tool.input };
        const answer = await call("core/tool.before", tool, BeforeAnswer, c);
        if (!answer.ok) throw new Error(`${answer.error}; the call is blocked until the plugin host answers`);
        return answer.data;
      };
      hooks.beforeTool.push({ hook, ctx });
    }
    if (entries.some(h => h.event === "core/tool.after")) {
      const hook: AfterTool = async (tool, result, c) => {
        if (!wants("core/tool.after", tool.name)) return result;
        const answer = await call("core/tool.after", { ...tool, ok: result.ok, content: result.content }, AfterAnswer, c);
        return answer.ok ? answer.data : { ok: result.ok, content: appendNotice(result.content, `(plugin ${plugin.name} did not see this result: ${answer.error})`) };
      };
      hooks.afterTool.push({ hook, ctx });
    }
    if (entries.some(h => h.event === "core/request.before")) {
      const hook: BeforeRequest = async (request, c) => {
        const answer = await call("core/request.before", request, RequestAnswer, c);
        if (!answer.ok) throw new Error(answer.error);
        return answer.data;
      };
      hooks.beforeRequest.push({ hook, ctx });
    }
    if (entries.some(h => h.event === "core/input")) {
      const hook: OnInput = async (message, c) => {
        const answer = await call("core/input", message, InputAnswer, c);
        if (!answer.ok) throw new Error(answer.error);
        return answer.data;
      };
      hooks.onInput.push({ hook, ctx });
    }
  }
  return hooks;
}

const LaunchAnswer = z.object({ handle: z.string(), pid: z.number().nullable() });
const AliveAnswer = z.array(z.string()).nullable();
const AttachAnswer = z.union([z.object({ ok: z.literal(true), data: AttachRecord }), z.object({ ok: z.literal(false), error: z.string() })]);

export function remoteRunner(conversation: string, name: string): Runner {
  const settled = <T>(result: Result<T>): T => { if (!result.ok) throw new Error(result.error); return result.data; };
  return {
    name,
    start: async launch => settled(await hostCall(conversation, "runner", { name, op: "start", launch }, LaunchAnswer)),
    alive: async which => settled(await hostCall(conversation, "runner", { name, op: "alive", conversation: which }, AliveAnswer)),
    stop: async (which, agent) => { settled(await hostCall(conversation, "runner", { name, op: "stop", conversation: which, agent }, Unknown)); },
    attach: async (which, label): Promise<Result<Attach>> => {
      const answer = await hostCall(conversation, "runner", { name, op: "attach", conversation: which, label }, AttachAnswer);
      return answer.ok ? answer.data : answer;
    },
  };
}

const Settled = z.array(z.object({ id: z.string(), at: z.string() }));

export function remoteRetention(conversation: string, plugin: string, entry: { tab: string; archiveAfterDays: number | null; purgeAfterDays: number }): Retention {
  const call = async <T>(op: string, extra: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> => {
    const answer = await hostCall(conversation, "retention", { plugin, tab: entry.tab, op, ...extra }, schema);
    if (!answer.ok) throw new Error(answer.error);
    return answer.data;
  };
  return {
    tab: entry.tab, archiveAfterDays: entry.archiveAfterDays, purgeAfterDays: entry.purgeAfterDays,
    settled: () => call("settled", {}, Settled),
    locate: id => call("locate", { id }, z.string().nullable()),
    purge: async ids => { await call("purge", { ids }, Unknown); },
  };
}

const ServiceAnswer = z.union([z.object({ ok: z.literal(true), data: z.unknown() }), z.object({ ok: z.literal(false), error: z.string() })]);
const EmitAnswer = z.union([z.object({ ok: z.literal(true), data: z.null() }), z.object({ ok: z.literal(false), error: z.string() })]);

export function remoteLinks(conversation: string, from: string): Links {
  return {
    async call(plugin, service, input) {
      const answer = await hostCall(conversation, "service", { from, plugin, service, input }, ServiceAnswer);
      return answer.ok ? answer.data : answer;
    },
    async emit(event, payload) {
      const answer = await hostCall(conversation, "emit", { from, event, payload }, EmitAnswer);
      return answer.ok ? answer.data : answer;
    },
    async runner() {
      const { selectedRunner } = await import("../runner/runtime");
      return selectedRunner(conversation);
    },
    async runnerNamed(name) {
      const { runners } = await import("../runner/runtime");
      return (await runners(conversation)).find(r => r.name === name) ?? null;
    },
  };
}

export function remoteContext(conversation: string, plugin: string, agent: string, role: Role, branch: string | null, cwd: string): PluginContext {
  return { plugin, conversation, agent, role, branch, cwd, data: scope => pluginData(conversation, plugin, scope), links: remoteLinks(conversation, plugin) };
}

const RowsAnswer = z.array(z.object({ id: z.string(), name: z.string(), status: z.string(), info: z.string(), tone: z.enum(["normal", "good", "warn", "bad", "dim"]) }));
const SectionsAnswer = z.array(z.object({ title: z.string(), lines: z.array(z.string()) }));
export const CountsAnswer = z.array(z.object({ plugin: z.string(), id: z.string(), n: z.number().nullable(), text: z.string().nullable() }));

export async function tabRows(conversation: string, plugin: string, tab: string): Promise<Row[]> {
  const answer = await hostCall(conversation, "tab.rows", { plugin, tab }, RowsAnswer);
  if (!answer.ok) throw new Error(answer.error);
  return answer.data;
}

export async function tabDetails(conversation: string, plugin: string, tab: string, row: Row): Promise<Section[]> {
  const answer = await hostCall(conversation, "tab.details", { plugin, tab, row }, SectionsAnswer);
  if (!answer.ok) throw new Error(answer.error);
  return answer.data;
}

export async function tabAction(conversation: string, plugin: string, tab: string, key: string, row: Row | null, frontend: Frontend): Promise<void> {
  const answer = await hostCall(conversation, "tab.action", { plugin, tab, key, row }, Unknown, { frontend, signal: null, repeat: false });
  if (!answer.ok) throw new Error(answer.error);
}

export async function runPluginCommand(conversation: string, plugin: string, name: string, args: string, frontend: Frontend): Promise<Result<null>> {
  const answer = await hostCall(conversation, "command", { plugin, name, args }, Unknown, { frontend, signal: null, repeat: false });
  return answer.ok ? ok(null) : fail(answer.error);
}

export const pluginCounts = (conversation: string): Promise<Result<z.infer<typeof CountsAnswer>>> => hostCall(conversation, "status", {}, CountsAnswer);

export async function statusCounts(conversation: string): Promise<z.infer<typeof CountsAnswer>> {
  const answer = await pluginCounts(conversation);
  return answer.ok ? answer.data : [];
}

export async function memoryText(conversation: string, plugin: string): Promise<string> {
  const answer = await hostCall(conversation, "memory", { plugin }, z.string().nullable());
  if (!answer.ok) return `(${plugin}: ${errorMessage(answer.error)})`;
  return answer.data ?? "";
}
