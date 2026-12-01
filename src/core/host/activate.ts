import { join } from "node:path";
import { z } from "zod";
import { asRecord, errorMessage, fail, ok, type Result } from "../../config";
import { BLOCK_MODEL_CHARS, BLOCK_TITLE_CHARS } from "../blocks";
import { pluginData } from "../bubbles";
import { registerPluginModules } from "../plugins/modules";
import type { PluginSource } from "../plugins/loader";
import type { BackgroundContext, PluginContext, Row, Runner, Section, UiHost } from "../plugins/types";
import type { ToolResult } from "../tools/registry";
import type { AfterAnswer, BeforeAnswer, Box, Caller, Contract, Disposable, Host, TabProvider, ToolReply, Ui } from "./api";
import { activationEvents, countLabel, fillTemplate, firstTemplate, type Manifest, type ManifestCommand } from "./manifest";
import { cleanParts } from "./parts";
import type { BoxData, HostPlugin, HostRetention } from "./plugin";

export type HostEnv = {
  conversation: string;
  directory: string;
  log: (text: string) => void;
  send: (from: string, event: string, payload: unknown) => Promise<Result<unknown[]>>;
  background: (plugin: string) => BackgroundContext;
};

type Handler = (payload: unknown, from: string) => Promise<unknown>;
type ToolHandler = (input: unknown, caller: Caller) => Promise<ToolReply>;
type CommandHandler = (args: string[], ui: Ui) => Promise<Result<string>>;
type Timer = { ms: number; run: () => Promise<void>; handle: ReturnType<typeof setTimeout> | null; running: boolean };

type Registrations = {
  tools: Map<string, ToolHandler>;
  on: Map<string, Handler[]>;
  boxes: Map<string, (payload: unknown) => Box>;
  commands: Map<string, CommandHandler>;
  tabs: Map<string, TabProvider>;
  status: Map<string, () => Promise<number | null>>;
  timers: Set<Timer>;
};

const empty = (): Registrations => ({ tools: new Map(), on: new Map(), boxes: new Map(), commands: new Map(), tabs: new Map(), status: new Map(), timers: new Set() });

const ActivateModule = z.object({ activate: z.custom<(host: Host<Contract>) => Promise<void>>(value => typeof value === "function") });

const TIMEOUT_MS = 30_000;
const clip = (text: string | null, max: number): string | null => text === null ? null : text.length > max ? `${text.slice(0, max - 1)}…` : text;

async function withTimeout<T>(what: string, work: Promise<T>, ms = TIMEOUT_MS): Promise<T> {
  const clock: { timer: ReturnType<typeof setTimeout> | undefined } = { timer: undefined };
  const timeout = new Promise<never>((_resolve, reject) => { clock.timer = setTimeout(() => { reject(new Error(`${what} timed out after ${String(ms / 1000)}s`)); }, ms); });
  try { return await Promise.race([work, timeout]); }
  finally { clearTimeout(clock.timer); }
}

const textOf = (content: ToolResult): string => typeof content === "string" ? content : content.map(block => block.type === "text" ? block.text : "[image]").join("\n");

const schemaOf = (raw: Record<string, unknown>): z.ZodType => {
  try { return z.fromJSONSchema(raw); } catch { return z.unknown(); }
};

const BeforeRecord = z.discriminatedUnion("action", [
  z.object({ action: z.literal("allow") }), z.object({ action: z.literal("block"), reason: z.string() }),
  z.object({ action: z.literal("rewrite"), input: z.record(z.string(), z.unknown()) }), z.object({ action: z.literal("ask"), question: z.string() }),
]);
const AfterRecord = z.discriminatedUnion("action", [
  z.object({ action: z.literal("keep") }), z.object({ action: z.literal("append"), text: z.string() }), z.object({ action: z.literal("replace"), ok: z.boolean(), text: z.string() }),
]);
const MemoryRecord = z.object({ title: z.string(), text: z.string() });
const SettledRecord = z.object({ items: z.array(z.object({ id: z.string(), at: z.string(), path: z.string().nullable() })) });
const LaunchRecord = z.object({ handle: z.string(), pid: z.number().nullable() });
const AliveRecord = z.object({ agents: z.array(z.string()).nullable() });
const AttachRecord = z.union([z.object({ kind: z.literal("shown"), note: z.string() }), z.object({ kind: z.literal("terminal"), argv: z.array(z.string()) }), z.object({ kind: z.literal("failed"), error: z.string() })]);

function withNulls(input: Record<string, unknown>, schema: Record<string, unknown>): Record<string, unknown> {
  const properties = asRecord(schema.properties);
  if (properties === null) return input;
  const out: Record<string, unknown> = { ...input };
  for (const key of Object.keys(properties)) if (!(key in out)) out[key] = null;
  return out;
}

function splitArgs(command: ManifestCommand, raw: string): string[] {
  const words = raw.trim().length === 0 ? [] : raw.trim().split(/\s+/);
  const rest = command.args.findIndex(arg => arg.type === "rest");
  if (rest === -1) return words;
  return [...words.slice(0, rest), words.slice(rest).join(" ")];
}

function argsProblem(command: ManifestCommand, args: string[]): string | null {
  for (const [index, arg] of command.args.entries()) {
    const value = args[index];
    if (arg.type === "rest") continue;
    if (value === undefined || value.length === 0) return `usage: ${command.name} ${command.args.map(a => `<${a.name}>`).join(" ")}`;
    if (arg.type === "integer" && !/^-?\d+$/.test(value)) return `${arg.name} must be a whole number`;
  }
  return null;
}

export async function manifestPlugin(dir: string, manifest: Manifest, source: PluginSource, hash: string, env: HostEnv): Promise<HostPlugin> {
  const name = manifest.name;
  const c = manifest.contributes;
  const problems: string[] = [];
  let registered = empty();
  let disposables: Disposable[] = [];
  let activation: Promise<Result<null>> | null = null;
  const schemas = new Map(c.tools.map(tool => [tool.name, schemaOf(tool.input)]));
  const payloads = new Map(Object.entries(c.events).map(([event, entry]) => [event, schemaOf(entry.payload)]));
  const hearsAll = new Set([...c.hooks.map(h => h.event), ...c.hears, "core/memory.collect", "core/retention.settled", "core/retention.purge",
    "core/agent.launch", "core/agent.alive", "core/agent.stop", "core/agent.attach", "core/conversation.removing", "core/host.stopping", "core/tick"]);

  const declared = (kind: string, id: string, known: boolean): void => {
    if (!known) throw new Error(`${name} registers ${kind} ${id}, which plugin.json does not declare`);
  };
  const keep = (dispose: () => void): Disposable => {
    let done = false;
    const disposable = { dispose: () => { if (done) return; done = true; dispose(); } };
    disposables.push(disposable);
    return disposable;
  };
  const map = <V>(registry: Map<string, V>, key: string, value: V): Disposable => {
    registry.set(key, value);
    return keep(() => { if (registry.get(key) === value) registry.delete(key); });
  };

  const host: Host<Contract> = {
    plugin: name, conversation: env.conversation, directory: env.directory,
    data: scope => pluginData(env.conversation, name, scope),
    tool: (tool, run) => { declared("tool", tool, c.tools.some(t => t.name === tool)); return map(registered.tools, tool, run); },
    on: (event, run) => {
      declared("a handler for", event, hearsAll.has(event) || event.startsWith(`${name}/`));
      const list = registered.on.get(event) ?? [];
      registered.on.set(event, [...list, run]);
      return keep(() => { registered.on.set(event, (registered.on.get(event) ?? []).filter(h => h !== run)); });
    },
    send: async (event, payload) => env.send(name, event, payload),
    box: (event, show) => { declared("a box for", event, c.events[event]?.box === true); return map(registered.boxes, event, show); },
    command: (command, run) => { declared("command", command, c.commands.some(x => x.name === command)); return map(registered.commands, command, run); },
    tab: (tab, provider) => { declared("tab", tab, c.tabs.some(t => t.id === tab)); return map(registered.tabs, tab, provider); },
    status: (id, count) => { declared("status", id, c.status.some(s => s.id === id)); return map(registered.status, id, count); },
    every: (ms, run) => {
      const timer: Timer = { ms: Math.max(100, ms), run, handle: null, running: false };
      registered.timers.add(timer);
      return keep(() => { if (timer.handle !== null) clearTimeout(timer.handle); timer.handle = null; registered.timers.delete(timer); });
    },
    notify: text => env.background(name).notify(text),
    tell: (agent, text) => env.background(name).tell(agent, text),
    agents: () => env.background(name).agents(),
  };

  let timersOn: (() => boolean) | null = null;
  const startTimers = (): void => {
    const on = timersOn;
    if (on === null) return;
    for (const timer of registered.timers) {
      if (timer.handle !== null || timer.running) continue;
      const tick = (): void => {
        timer.handle = null;
        if (!registered.timers.has(timer)) return;
        if (!on()) { timer.handle = setTimeout(tick, timer.ms); return; }
        timer.running = true;
        void timer.run().catch((error: unknown) => { env.log(`${name}/every: ${errorMessage(error)}\n`); })
          .finally(() => { timer.running = false; if (registered.timers.has(timer)) timer.handle = setTimeout(tick, timer.ms); });
      };
      timer.handle = setTimeout(tick, 0);
    }
  };

  const activate = async (): Promise<Result<null>> => {
    activation ??= (async (): Promise<Result<null>> => {
      if (manifest.main === null) return ok(null);
      registerPluginModules();
      let module: unknown;
      try { module = await import(join(dir, manifest.main)); }
      catch (error) { return fail(`${manifest.main} does not load: ${errorMessage(error)}`); }
      const parsed = ActivateModule.safeParse(module);
      if (!parsed.success) return fail(`${manifest.main} must export activate(host)`);
      try { await withTimeout(`${name} activate`, parsed.data.activate(host)); }
      catch (error) { return fail(`activate: ${errorMessage(error)}`); }
      for (const tool of c.tools) if (!registered.tools.has(tool.name)) problems.push(`tool ${tool.name} is declared but activate registered no handler`);
      for (const tab of c.tabs) if (!registered.tabs.has(tab.id)) problems.push(`tab ${tab.id} is declared but activate registered no provider`);
      for (const command of c.commands) if (!registered.commands.has(command.name)) problems.push(`command ${command.name} is declared but activate registered no handler`);
      startTimers();
      return ok(null);
    })();
    const done = await activation;
    if (!done.ok && !problems.includes(done.error)) problems.push(done.error);
    return done;
  };
  const active = async (): Promise<void> => {
    const done = await activate();
    if (!done.ok) throw new Error(`plugin ${name}: ${done.error}`);
  };

  const answers = async (event: string, payload: unknown, from: string): Promise<unknown[]> => {
    await active();
    const out: unknown[] = [];
    for (const handler of registered.on.get(event) ?? []) out.push(await withTimeout(`${name} ${event}`, handler(payload, from)));
    return out;
  };
  const caller = (ctx: PluginContext, data: string): Caller => ({ agent: ctx.agent, role: ctx.role, branch: ctx.branch, cwd: ctx.cwd, data, signal: new AbortController().signal });
  const matches = (event: string, tool: string, role: string): boolean => c.hooks.some(h => h.event === event && (h.tools === null || h.tools.includes(tool)) && (h.roles === null || h.roles.some(r => r === role)));
  const ask = async (ui: UiHost, command: ManifestCommand, args: string[]): Promise<boolean> => {
    if (command.confirm === null) return true;
    const values: Record<string, unknown> = Object.fromEntries(command.args.map((arg, i) => [arg.name, args[i] ?? ""]));
    return ui.confirm(fillTemplate(command.confirm, values) ?? command.confirm);
  };
  const frontend = (ui: UiHost): Ui => ({ confirm: question => ui.confirm(question), pick: (title, options) => ui.pick(title, options), input: (prompt, initial) => ui.input(prompt, initial) });
  const runCommand = async (command: ManifestCommand, args: string[], ui: UiHost): Promise<void> => {
    await active();
    const run = registered.commands.get(command.name);
    if (run === undefined) throw new Error(`${name} registered no handler for command ${command.name}`);
    const problem = argsProblem(command, args);
    if (problem !== null) { ui.note(problem); return; }
    if (!await ask(ui, command, args)) { ui.note(`${command.name}: not done`); return; }
    const result = await run(args, frontend(ui));
    ui.note(result.ok ? result.data : `${command.name}: ${result.error}`);
  };
  const runnerFor = (runner: { name: string }): Runner => ({
    name: runner.name,
    start: async launch => LaunchRecord.parse((await answers("core/agent.launch", launch, "core"))[0]),
    alive: async conversation => AliveRecord.parse((await answers("core/agent.alive", { conversation }, "core"))[0] ?? { agents: null }).agents,
    stop: async (conversation, agent) => { await answers("core/agent.stop", { conversation, agent }, "core"); },
    attach: async (conversation, label) => {
      const answer = AttachRecord.parse((await answers("core/agent.attach", { conversation, label }, "core"))[0] ?? { kind: "failed", error: `${runner.name} cannot attach` });
      return answer.kind === "failed" ? fail(answer.error) : ok(answer);
    },
  });

  return {
    name, dir, source, hash, shape: "manifest", manifest,
    problems: () => problems,
    active: () => activation !== null,
    label: (tool, input) => firstTemplate(c.tools.find(t => t.name === tool)?.view?.label ?? [], input),
    async tool(tool, input, ctx) {
      const entry = c.tools.find(t => t.name === tool);
      if (entry === undefined) throw new Error(`${name} declares no tool ${tool}`);
      const checked = (schemas.get(tool) ?? z.unknown()).safeParse(input);
      if (!checked.success) return { content: `refused: ${checked.error.issues.map(i => `${i.path.join(".")} ${i.message}`.trim()).join("; ")}`, ok: true, view: null };
      await active();
      const run = registered.tools.get(tool);
      if (run === undefined) throw new Error(`${name} registered no handler for tool ${tool}`);
      const reply = await run(withNulls(input, entry.input), { agent: ctx.agent, role: ctx.role, branch: ctx.branch, cwd: ctx.cwd, data: ctx.data, signal: ctx.signal });
      const label = firstTemplate(entry.view?.label ?? [], input);
      const view = reply.view === null ? (label === null ? null : { label, summary: null, failed: !reply.ok, fold: [] })
        : { label, summary: reply.view.summary, failed: reply.view.failed, fold: reply.view.fold === null ? [] : [reply.view.fold] };
      return { content: reply.text, ok: reply.ok, view };
    },
    async before(call, ctx) {
      if (!matches("core/tool.before", call.name, ctx.role)) return { action: "run", input: call.input };
      let current = call.input;
      await active();
      for (const handler of registered.on.get("core/tool.before") ?? []) {
        const answer: BeforeAnswer = BeforeRecord.parse(await withTimeout(`${name} core/tool.before`, handler({ tool: call.name, input: current, caller: caller(ctx, "") }, "core")));
        switch (answer.action) {
          case "allow": break;
          case "rewrite": current = answer.input; break;
          case "block": return { action: "block", reason: answer.reason };
          case "ask": return { action: "ask", question: answer.question };
        }
      }
      return { action: "run", input: current };
    },
    async after(call, result, ctx) {
      if (!matches("core/tool.after", call.name, ctx.role)) return result;
      let current = result;
      await active();
      for (const handler of registered.on.get("core/tool.after") ?? []) {
        const answer: AfterAnswer = AfterRecord.parse(await withTimeout(`${name} core/tool.after`, handler({ tool: call.name, input: call.input, caller: caller(ctx, ""), ok: current.ok, text: textOf(current.content) }, "core")));
        switch (answer.action) {
          case "keep": break;
          case "append": current = { ok: current.ok, content: typeof current.content === "string" ? current.content + answer.text : [...current.content, { type: "text", text: answer.text }] }; break;
          case "replace": current = { ok: answer.ok, content: answer.text }; break;
        }
      }
      return current;
    },
    request: async shape => shape,
    input: async message => ({ action: "keep", text: message.text }),
    async rows(tab) { await active(); return await registered.tabs.get(tab)?.rows() ?? []; },
    async details(tab, row: Row): Promise<Section[]> { await active(); return await registered.tabs.get(tab)?.details(row.id) ?? []; },
    async action(tab, key, row, ui) {
      const action = c.tabs.find(t => t.id === tab)?.actions.find(a => a.key === key);
      if (action === undefined) throw new Error(`${name} tab ${tab} has no action ${key}`);
      const command = c.commands.find(x => x.name === action.command);
      if (command === undefined) throw new Error(`${name} tab ${tab} action ${key} names no command`);
      if (row === null) { ui.note(`${action.label}: pick a row first`); return; }
      const values: Record<string, unknown> = { row: row.id, name: row.name, status: row.status };
      await runCommand(command, action.args.map(arg => fillTemplate(arg, values) ?? arg), ui);
    },
    async count(id) {
      const entry = c.status.find(s => s.id === id);
      await active();
      const count = registered.status.get(id);
      if (entry === undefined || count === undefined) return { id, n: null, text: null };
      const n = await count();
      return { id, n, text: n === null || n <= 0 ? null : countLabel(entry.one, entry.many, n) };
    },
    async command(command, args, ui) {
      const entry = c.commands.find(x => x.name === command);
      if (entry === undefined) throw new Error(`${name} has no command ${command}`);
      await runCommand(entry, splitArgs(entry, args), ui);
    },
    async memory() {
      if (c.memory === null) return null;
      const answer = (await answers("core/memory.collect", { agent: "orchestrator" }, "core"))[0];
      return answer === undefined ? null : MemoryRecord.parse(answer).text;
    },
    runner: async () => c.runner === null ? null : runnerFor(c.runner),
    retention(tab): HostRetention | null {
      if (!c.retention.some(r => r.tab === tab)) return null;
      const settled = async () => SettledRecord.parse((await answers("core/retention.settled", { tab }, "core"))[0] ?? { items: [] }).items;
      return {
        settled: async () => (await settled()).map(item => ({ id: item.id, at: item.at })),
        locate: async id => (await settled()).find(item => item.id === id)?.path ?? null,
        purge: async ids => { await answers("core/retention.purge", { tab, ids }, "core"); },
      };
    },
    async listen(event, payload, ctx) {
      if (!c.hears.includes(event) && c.events[event] === undefined) return { delivered: 0, answers: [] };
      const handlers = (await activate()).ok ? registered.on.get(event) ?? [] : [];
      let delivered = 0;
      const out: unknown[] = [];
      for (const handler of handlers) {
        try { out.push(await withTimeout(`${name} ${event}`, handler(payload, ctx.from))); delivered++; }
        catch (error) { env.log(`${name} on ${event}: ${errorMessage(error)}\n`); }
      }
      return { delivered, answers: out };
    },
    check(event, payload) {
      const schema = payloads.get(event);
      if (schema === undefined) return null;
      const parsed = schema.safeParse(payload);
      return parsed.success ? ok(parsed.data) : fail(`${event} payload: ${parsed.error.issues.map(i => `${i.path.join(".")} ${i.message}`.trim()).join("; ")}`);
    },
    box(event, payload): BoxData | null {
      const show = registered.boxes.get(event);
      if (show === undefined) return null;
      try {
        const box = show(payload);
        return { title: clip(box.title, BLOCK_TITLE_CHARS), model: clip(box.model, BLOCK_MODEL_CHARS), parts: cleanParts(box.parts) };
      } catch (error) { env.log(`${name} box ${event}: ${errorMessage(error)}\n`); return null; }
    },
    service: async service => fail(`${name} is a plugin.json plugin; send it ${name}/${service} as an event instead`),
    async start(_ctx, _log, on) {
      timersOn = on;
      if (activationEvents(manifest).includes("onStart")) await activate();
      startTimers();
    },
    async lifecycle(which) {
      if (activation === null) return;
      await answers(which === "stop" ? "core/host.stopping" : "core/conversation.removing", { conversation: env.conversation }, "core").catch((error: unknown) => { env.log(`${name} ${which}: ${errorMessage(error)}\n`); });
    },
    async dispose() {
      for (const disposable of [...disposables].reverse()) { try { disposable.dispose(); } catch (error) { env.log(`${name} dispose: ${errorMessage(error)}\n`); } }
      disposables = [];
      registered = empty();
      activation = null;
      await Promise.resolve();
    },
  };
}
