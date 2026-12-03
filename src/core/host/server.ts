import { createServer, type Server, type Socket } from "node:net";
import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { BUILD_ID, errorMessage, fail, loadConfig, ok, parseJson, paths, type Result } from "../../config";
import { pluginData } from "../bubbles";
import { readConversation, writeAtomic } from "../conversations";
import { daemonPid } from "../daemon/channel";
import { queueEvent } from "../events";
import { tryStorageLock } from "../lock";
import { CORE_EVENTS } from "../plugins/core-events";
import { enabledNames } from "../plugins/enable";
import { approvalProblem, availablePlugins, builtinsRevision, manifestFolders, pluginHash, pluginRoots, type PluginProblem } from "../plugins/loader";
import { backgroundContext } from "../plugins/context";
import type { Attach, BackgroundContext, Links, PluginContext, Runner, UiHost } from "../plugins/types";
import { plainRunner } from "../runner/plain";
import { fileConfirm, runtimeFor } from "../runner/runtime";
import { resolveModel } from "../session";
import { geminiToolProvider } from "../antigravity-chat";
import type { Provider } from "../../api";
import type { ToolContext } from "../tools/registry";
import { trustState } from "../trust";
import type { Message } from "../types";
import { manifestPlugin, withTimeout, type HostEnv } from "./activate";
import { legacyPlugin } from "./legacy";
import { HOOK_EVENTS, ManifestRecord, readManifest } from "./manifest";
import type { BoxData, Count, HostPlugin, Registry } from "./plugin";
import { registryPlugin } from "./plugin";
import { CallerRecord, ClientMessage, ToolResultRecord, lines, type CallerInfo, type HostMessage, type StoredView, type UiAsk } from "./protocol";
import { socketFile, socketPathFile, hostLock } from "./where";

export type Delivered = { event: string; listeners: number; boxed: boolean };
export type BoxEntry = { id: string; plugin: string; kind: string; title: string | null; model: string | null; data: unknown; parts: BoxData["parts"] };

type Frontend = (ask: UiAsk) => Promise<unknown>;
type Call = { params: unknown; frontend: Frontend; signal: AbortSignal };
type Method = (call: Call) => Promise<unknown>;

const IDLE_MS = 30_000;
const ENABLED_MS = 1000;
const COUNT_MS = 5000;

export const STARTED = Date.now() - Math.round(process.uptime() * 1000);
const detail = (error: unknown): string => error instanceof Error ? error.stack ?? error.message : String(error);

const RowRecord = z.object({ id: z.string(), name: z.string(), status: z.string(), info: z.string(), tone: z.enum(["normal", "good", "warn", "bad", "dim"]) });
const Queued = z.object({ id: z.string(), name: z.string(), from: z.string(), payload: z.json() });
const MessageRecord = z.custom<Message>(value => z.looseObject({ id: z.string(), from: z.string(), text: z.string() }).safeParse(value).success);
const RequestShapeRecord = z.object({ system: z.string(), messages: z.array(z.custom<never>(() => true)), tools: z.array(z.custom<never>(() => true)) });

const lazyProvider = (conversation: string, caller: CallerInfo): Provider => {
  let resolved: Promise<Provider> | null = null;
  const resolveFor = async (): Promise<Provider> => {
    const meta = await readConversation(conversation);
    if (meta !== null && meta.antigravity !== null && caller.role === "orchestrator") return geminiToolProvider;
    const r = await resolveModel(conversation, caller.model);
    if (!r.ok) throw new Error(r.error);
    return r.data.provider;
  };
  const get = async (): Promise<Provider> => {
    resolved ??= resolveFor();
    return resolved;
  };
  return { name: "anthropic", complete: async req => (await get()).complete(req), models: async () => (await get()).models() };
};

export class PluginHost {
  readonly conversation: string;
  private directory = "";
  private trusted = false;
  private plugins = new Map<string, HostPlugin>();
  private problems: PluginProblem[] = [];
  private fingerprint = "";
  private revision = -1;
  private on = new Set<string>();
  private onAt = 0;
  private boxes: BoxEntry[] = [];
  private refreshing: Promise<void> | null = null;
  private written = "";
  private readonly counting = new Map<string, Promise<Count>>();
  private draining: Promise<{ delivered: Delivered[]; boxes: BoxEntry[] }> = Promise.resolve({ delivered: [], boxes: [] });
  private readonly log: (text: string) => void;

  constructor(conversation: string, log: (text: string) => void) {
    this.conversation = conversation;
    this.log = log;
  }

  private env(): HostEnv {
    return { conversation: this.conversation, directory: this.directory, log: this.log, send: (from, event, payload) => this.sendNow(from, event, payload), background: plugin => this.background(plugin) };
  }

  background(plugin: string): BackgroundContext {
    return backgroundContext(this.conversation, plugin, this.directory, this.links(plugin));
  }

  links(from: string): Links {
    return {
      call: async (plugin, service, input) => {
        const target = await this.enabledPlugin(plugin);
        if (target === null) return fail(`plugin ${plugin} is not on in this bubble`);
        return target.service(service, input, { ...this.background(plugin), from });
      },
      emit: async (event, payload) => this.emit(from, event, payload),
      runner: async () => this.selectedRunner(),
      runnerNamed: async name => (await this.runners()).find(r => r.name === name) ?? null,
    };
  }

  private async key(): Promise<string> {
    const config = await loadConfig();
    const roots = await pluginRoots(this.directory, this.trusted);
    const folders: string[] = [];
    for (const { root } of roots) folders.push(...(await readdir(root).catch((): string[] => [])).map(name => join(root, name)));
    return JSON.stringify([config.approved, folders.sort(), await enabledNames(this.conversation)]);
  }

  async load(): Promise<void> {
    const meta = await readConversation(this.conversation);
    this.directory = meta?.directory ?? "";
    this.trusted = meta === null ? false : await trustState(meta.directory) === "trusted";
    await this.discover(true);
  }

  private async discover(full: boolean): Promise<void> {
    if (full) {
      for (const plugin of this.plugins.values()) await plugin.dispose();
      this.plugins = new Map();
    }
    this.revision = builtinsRevision();
    this.fingerprint = await this.key();
    const found: HostPlugin[] = [];
    const problems: PluginProblem[] = [];
    const legacy = await availablePlugins(this.directory, this.trusted);
    problems.push(...legacy.problems);
    for (const loaded of legacy.plugins.values()) {
      if (this.plugins.has(loaded.plugin.name)) continue;
      const plugin = await legacyPlugin(loaded, loaded.source === "builtin" ? "builtin" : await pluginHash(loaded.dir));
      const derived = ManifestRecord.safeParse(plugin.manifest);
      if (derived.success) found.push(plugin);
      else problems.push({ name: plugin.name, dir: plugin.dir, problem: `its derived plugin.json is invalid: ${derived.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` });
    }
    const config = await loadConfig();
    for (const { root, source } of await pluginRoots(this.directory, this.trusted)) {
      for (const name of await manifestFolders(root)) {
        const dir = join(root, name);
        if (this.plugins.has(name)) continue;
        if (found.some(p => p.name === name) || legacy.plugins.has(name)) { problems.push({ name, dir, problem: `a plugin named ${name} is already loaded` }); continue; }
        const unapproved = source === "user" ? await approvalProblem(name, dir, config.approved) : null;
        if (unapproved !== null) { problems.push({ name, dir, problem: unapproved }); continue; }
        const manifest = await readManifest(dir, name);
        if (!manifest.ok) { problems.push({ name, dir, problem: manifest.error }); continue; }
        found.push(await manifestPlugin(dir, manifest.data, source, await pluginHash(dir), this.env()));
      }
    }
    this.problems = problems.filter(problem => !this.plugins.has(problem.name));
    await this.refreshEnabled(true);
    for (const plugin of found) {
      this.plugins.set(plugin.name, plugin);
      await plugin.start(this.background(plugin.name), this.log, () => this.on.has(plugin.name)).catch((error: unknown) => { this.log(`${plugin.name} start: ${errorMessage(error)}\n`); });
    }
  }

  async refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        if (builtinsRevision() !== this.revision) await this.discover(true);
        else if (await this.key() !== this.fingerprint) await this.discover(false);
      } finally { this.refreshing = null; }
    })();
    await this.refreshing;
  }

  private async refreshEnabled(force: boolean): Promise<Set<string>> {
    if (force || Date.now() - this.onAt > ENABLED_MS) {
      this.on = new Set(await enabledNames(this.conversation));
      this.onAt = Date.now();
    }
    return this.on;
  }

  private async plugin(name: string): Promise<HostPlugin> {
    if (builtinsRevision() !== this.revision) await this.refresh();
    let found = this.plugins.get(name);
    if (found === undefined) { await this.refresh(); found = this.plugins.get(name); }
    if (found === undefined) throw new Error(`plugin ${name} is not loaded in this conversation's plugin host`);
    return found;
  }

  private async enabledPlugin(name: string): Promise<HostPlugin | null> {
    const on = await this.refreshEnabled(false);
    return on.has(name) ? this.plugins.get(name) ?? null : null;
  }

  private async enabled(): Promise<HostPlugin[]> {
    await this.refresh();
    const on = await this.refreshEnabled(true);
    return [...on].flatMap(name => { const found = this.plugins.get(name); return found === undefined ? [] : [found]; });
  }

  async registry(): Promise<Registry> {
    await this.refresh();
    const on = await this.refreshEnabled(true);
    const missing = [...on].filter(name => !this.plugins.has(name) && !this.problems.some(p => p.name === name)).map(name => ({ name, dir: "", problem: "enabled but not installed" }));
    const registry: Registry = { pid: process.pid, build: BUILD_ID, plugins: [...this.plugins.values()].map(registryPlugin), problems: [...this.problems, ...missing], enabled: [...on].sort() };
    const text = JSON.stringify(registry);
    if (text !== this.written) {
      this.written = text;
      await mkdir(paths.host(this.conversation), { recursive: true });
      await writeAtomic(join(paths.host(this.conversation), "registry.json"), text).catch(() => undefined);
    }
    return registry;
  }

  async hashes(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const plugin of await this.enabled()) out[plugin.name] = plugin.hash;
    return out;
  }

  private context(name: string, caller: CallerInfo): PluginContext {
    return { plugin: name, conversation: this.conversation, agent: caller.agent, role: caller.role, branch: caller.branch, cwd: caller.cwd, data: scope => pluginData(this.conversation, name, scope), links: this.links(name) };
  }

  private uiHost(name: string, frontend: Frontend): UiHost {
    const ask = async <T>(question: UiAsk, schema: z.ZodType<T>, fallback: T): Promise<T> => {
      const parsed = schema.safeParse(await frontend(question));
      return parsed.success ? parsed.data : fallback;
    };
    return {
      ...this.context(name, { conversation: this.conversation, agent: "user", role: "orchestrator", branch: null, cwd: this.directory, data: paths.data(this.conversation), trusted: this.trusted, pluginSkills: [], callId: "", model: "" }),
      note: text => { void frontend({ kind: "note", text }).catch(() => undefined); },
      confirm: question => ask({ kind: "confirm", question }, z.boolean(), false),
      input: (prompt, initial) => ask({ kind: "input", prompt, initial }, z.string().nullable(), null),
      pick: (title, options, opts) => ask({ kind: "pick", title, options, opts: { current: opts?.current ?? null, digits: opts?.digits === true } }, z.number().int().nullable(), null),
      say: async text => { await frontend({ kind: "say", text }); },
      open: async path => { await frontend({ kind: "open", path }); },
      attach: async (plan: Attach) => { await frontend({ kind: "attach", attach: plan }); },
    };
  }

  private async view(view: StoredView): Promise<void> {
    await mkdir(paths.host(this.conversation), { recursive: true });
    await appendFile(join(paths.host(this.conversation), "views.jsonl"), `${JSON.stringify(view)}\n`).catch(() => undefined);
  }

  async tool(name: string, tool: string, input: Record<string, unknown>, caller: CallerInfo, signal: AbortSignal): Promise<unknown> {
    const plugin = await this.plugin(name);
    const label = plugin.label(tool, input);
    const whole = plugin.shape === "manifest";
    if (label !== null) await this.view({ id: caller.callId, agent: caller.agent, tool, label, whole, summary: null, failed: false, fold: [] });
    const ctx: ToolContext = {
      conversation: this.conversation, agent: caller.agent, role: caller.role, branch: caller.branch, cwd: caller.cwd, data: caller.data, trusted: caller.trusted,
      pluginSkills: caller.pluginSkills, guard: [], callId: caller.callId, signal, model: caller.model, provider: lazyProvider(this.conversation, caller), settings: null,
      runtime: runtimeFor(this.conversation, caller.agent, fileConfirm(this.conversation, caller.agent, signal)), links: this.links(name),
    };
    const run = await plugin.tool(tool, input, ctx);
    if (run.view !== null) await this.view({ id: caller.callId, agent: caller.agent, tool, ...run.view, label: run.view.label ?? label, whole });
    return { content: run.content, ok: run.ok };
  }

  async hook(name: string, event: (typeof HOOK_EVENTS)[number], payload: unknown, caller: CallerInfo): Promise<unknown> {
    const plugin = await this.plugin(name);
    const ctx = this.context(name, caller);
    switch (event) {
      case "core/tool.before": {
        const call = z.object({ name: z.string(), input: z.record(z.string(), z.unknown()) }).parse(payload);
        return plugin.before(call, ctx);
      }
      case "core/tool.after": {
        const after = z.object({ name: z.string(), input: z.record(z.string(), z.unknown()), ok: z.boolean(), content: ToolResultRecord }).parse(payload);
        return plugin.after({ name: after.name, input: after.input }, { ok: after.ok, content: after.content }, ctx);
      }
      case "core/request.before": return plugin.request(RequestShapeRecord.parse(payload), ctx);
      case "core/input": return plugin.input(MessageRecord.parse(payload), ctx);
    }
  }

  async rows(name: string, tab: string): Promise<unknown> {
    return (await this.plugin(name)).rows(tab, this.uiHost(name, async () => null));
  }

  async details(name: string, tab: string, row: z.infer<typeof RowRecord>): Promise<unknown> {
    return (await this.plugin(name)).details(tab, row, this.uiHost(name, async () => null));
  }

  async action(name: string, tab: string, key: string, row: z.infer<typeof RowRecord> | null, frontend: Frontend): Promise<null> {
    await (await this.plugin(name)).action(tab, key, row, this.uiHost(name, frontend));
    return null;
  }

  async counts(): Promise<unknown> {
    const asked = (await this.enabled()).flatMap(plugin => plugin.manifest.contributes.status.map(status => ({ plugin, id: status.id })));
    const counted = await Promise.all(asked.map(async ({ plugin, id }) => {
      const key = `${plugin.name}\0${id}`;
      const running = this.counting.get(key) ?? plugin.count(id, this.uiHost(plugin.name, async () => null)).finally(() => { this.counting.delete(key); });
      this.counting.set(key, running);
      try { return [{ plugin: plugin.name, ...await withTimeout(`${plugin.name} count ${id}`, running, COUNT_MS) }]; }
      catch (error) { this.log(`${plugin.name} count ${id}: ${errorMessage(error)}\n`); return []; }
    }));
    return counted.flat();
  }

  async command(name: string, command: string, args: string, frontend: Frontend): Promise<null> {
    await (await this.plugin(name)).command(command, args, this.uiHost(name, frontend));
    return null;
  }

  async memory(name: string): Promise<string | null> {
    return (await this.plugin(name)).memory(this.background(name));
  }

  async runners(): Promise<Runner[]> {
    const out: Runner[] = [plainRunner];
    for (const plugin of await this.enabled()) {
      const runner = await plugin.runner();
      if (runner !== null) out.push(runner);
    }
    return out;
  }

  private async selectedRunner(): Promise<Runner> {
    const wanted = (await loadConfig()).runner;
    return (await this.runners()).find(r => r.name === wanted) ?? plainRunner;
  }

  async runner(name: string, op: string, params: Record<string, unknown>): Promise<unknown> {
    const runner = (await this.runners()).find(r => r.name === name);
    if (runner === undefined) throw new Error(`no runner ${name} in this bubble`);
    const text = (key: string): string => z.string().parse(params[key]);
    switch (op) {
      case "start": return runner.start(z.object({ conversation: z.string(), agent: z.string(), argv: z.array(z.string()), cwd: z.string(), env: z.record(z.string(), z.string()), log: z.string() }).parse(params.launch));
      case "alive": return runner.alive(text("conversation"));
      case "stop": await runner.stop(text("conversation"), text("agent")); return null;
      case "attach": return runner.attach(text("conversation"), text("label"));
      default: throw new Error(`unknown runner operation ${op}`);
    }
  }

  async retention(name: string, tab: string, op: string, params: Record<string, unknown>): Promise<unknown> {
    const retention = (await this.plugin(name)).retention(tab, this.background(name));
    if (retention === null) throw new Error(`${name} keeps no retention for ${tab}`);
    switch (op) {
      case "settled": return retention.settled();
      case "locate": return retention.locate(z.string().parse(params.id));
      case "purge": await retention.purge(z.array(z.string()).parse(params.ids)); return null;
      default: throw new Error(`unknown retention operation ${op}`);
    }
  }

  async emit(from: string, event: string, payload: unknown): Promise<Result<null>> {
    if ((event.split("/")[0] ?? "") !== from) return fail(`${from} cannot send ${event}: a plugin sends only its own <plugin>/<event> events`);
    const sender = await this.enabledPlugin(from);
    const legacy = sender?.shape === "legacy" ? sender : null;
    if (legacy === null || legacy.manifest.contributes.events[event] === undefined) {
      if (sender !== null && sender.shape === "manifest" && sender.manifest.contributes.events[event] !== undefined) {
        const sent = await this.sendNow(from, event, payload);
        return sent.ok ? ok(null) : sent;
      }
      return fail(`${from} declares no event ${event} in its events.ts (or it is off in this bubble)`);
    }
    const check = legacy.check(event, payload);
    if (check === null) return fail(`${from} declares no event ${event}`);
    return queueEvent(this.conversation, from, { name: event, about: "", check: raw => legacy.check(event, raw) ?? fail("no contract"), display: null }, payload);
  }

  private async deliver(from: string, event: string, payload: unknown): Promise<{ delivered: number; answers: unknown[] }> {
    let delivered = 0;
    const answers: unknown[] = [];
    for (const plugin of await this.enabled()) {
      const heard = await plugin.listen(event, payload, { ...this.background(plugin.name), from });
      delivered += heard.delivered;
      answers.push(...heard.answers);
    }
    return { delivered, answers };
  }

  private async sendNow(from: string, event: string, payload: unknown): Promise<Result<unknown[]>> {
    if ((event.split("/")[0] ?? "") !== from) return fail(`${from} cannot send ${event}: a plugin sends only its own <plugin>/<event> events`);
    const sender = this.plugins.get(from);
    const checked = sender?.check(event, payload) ?? null;
    if (checked === null) return fail(`${from} declares no event ${event} in its plugin.json`);
    if (!checked.ok) return checked;
    const heard = await this.deliver(from, event, checked.data);
    const box = sender?.box(event, checked.data) ?? null;
    if (box !== null) this.boxes.push({ id: crypto.randomUUID(), plugin: from, kind: event, title: box.title, model: box.model, data: checked.data, parts: box.parts });
    return ok(heard.answers);
  }

  drain(): Promise<{ delivered: Delivered[]; boxes: BoxEntry[] }> {
    const next = this.draining.catch(() => ({ delivered: [], boxes: [] })).then(() => this.drainOnce());
    this.draining = next;
    return next;
  }

  private async drainOnce(): Promise<{ delivered: Delivered[]; boxes: BoxEntry[] }> {
    const dir = paths.events(this.conversation);
    const names = (await readdir(dir).catch((): string[] => [])).filter(name => name.endsWith(".json")).sort();
    const delivered: Delivered[] = [];
    const boxes: BoxEntry[] = this.boxes;
    this.boxes = [];
    for (const file of names) {
      const path = join(dir, file);
      const raw = parseJson(await Bun.file(path).text().catch(() => ""));
      await rm(path, { force: true });
      const queued = raw.ok ? Queued.safeParse(raw.data) : null;
      if (queued === null || !queued.success) continue;
      const { id, name, from, payload } = queued.data;
      const owner = name.split("/")[0] ?? "";
      if (owner !== from) continue;
      const sender = owner === "core" ? null : await this.enabledPlugin(owner);
      const core = CORE_EVENTS.find(c => c.name === name);
      const checked = owner === "core" ? core?.check(payload) ?? null : sender?.check(name, payload) ?? null;
      if (checked === null || !checked.ok) continue;
      const heard = await this.deliver(from, name, checked.data);
      const box = sender?.box(name, checked.data) ?? null;
      if (box !== null) boxes.push({ id, plugin: owner, kind: name, title: box.title, model: box.model, data: payload, parts: box.parts });
      delivered.push({ event: name, listeners: heard.delivered, boxed: box !== null });
    }
    return { delivered, boxes };
  }

  async lifecycle(which: "stop" | "remove"): Promise<string[]> {
    const notes: string[] = [];
    for (const plugin of await this.enabled()) {
      try { await plugin.lifecycle(which, this.background(plugin.name)); }
      catch (error) { notes.push(`${plugin.name} ${which}: ${errorMessage(error)}`); }
    }
    return notes;
  }

  async dispose(): Promise<void> {
    for (const plugin of [...this.plugins.values()].reverse()) await plugin.dispose().catch(() => undefined);
    this.plugins = new Map();
  }
}

const paramsOf = <T>(schema: z.ZodType<T>, params: unknown): T => {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new Error(`bad request: ${parsed.error.issues.map(i => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return parsed.data;
};

const Named = z.object({ plugin: z.string() });
const Tabbed = Named.extend({ tab: z.string() });
const Ops = z.object({ plugin: z.string(), op: z.string() }).loose();

export type HostControl = { stop: () => void; reload: () => Promise<void> };

function methods(host: PluginHost, control: HostControl): Record<string, Method> {
  return {
    hello: async () => ({ pid: process.pid, build: BUILD_ID, started: STARTED, plugins: await host.hashes() }),
    ping: async () => null,
    registry: async () => host.registry(),
    tool: async ({ params, signal }) => {
      const p = paramsOf(Named.extend({ tool: z.string(), input: z.record(z.string(), z.unknown()), caller: CallerRecord }), params);
      return host.tool(p.plugin, p.tool, p.input, p.caller, signal);
    },
    hook: async ({ params }) => {
      const p = paramsOf(Named.extend({ event: z.enum(HOOK_EVENTS), payload: z.unknown(), caller: CallerRecord }), params);
      return host.hook(p.plugin, p.event, p.payload, p.caller);
    },
    "tab.rows": async ({ params }) => { const p = paramsOf(Tabbed, params); return host.rows(p.plugin, p.tab); },
    "tab.details": async ({ params }) => { const p = paramsOf(Tabbed.extend({ row: RowRecord }), params); return host.details(p.plugin, p.tab, p.row); },
    "tab.action": async ({ params, frontend }) => { const p = paramsOf(Tabbed.extend({ key: z.string(), row: RowRecord.nullable() }), params); return host.action(p.plugin, p.tab, p.key, p.row, frontend); },
    status: async () => host.counts(),
    command: async ({ params, frontend }) => { const p = paramsOf(Named.extend({ name: z.string(), args: z.string() }), params); return host.command(p.plugin, p.name, p.args, frontend); },
    memory: async ({ params }) => host.memory(paramsOf(Named, params).plugin),
    runners: async () => (await host.runners()).map(r => r.name),
    runner: async ({ params }) => { const p = paramsOf(z.object({ name: z.string(), op: z.string() }).loose(), params); return host.runner(p.name, p.op, p); },
    retention: async ({ params }) => { const p = paramsOf(Ops.extend({ tab: z.string() }), params); return host.retention(p.plugin, p.tab, p.op, p); },
    emit: async ({ params }) => { const p = paramsOf(z.object({ from: z.string(), event: z.string(), payload: z.unknown() }), params); return host.emit(p.from, p.event, p.payload); },
    service: async ({ params }) => {
      const p = paramsOf(z.object({ from: z.string(), plugin: z.string(), service: z.string(), input: z.unknown() }), params);
      return host.links(p.from).call(p.plugin, p.service, p.input);
    },
    drain: async () => host.drain(),
    lifecycle: async ({ params }) => host.lifecycle(paramsOf(z.object({ which: z.enum(["stop", "remove"]) }), params).which),
    reload: async () => { const before = await host.hashes(); await control.reload(); return { before }; },
    stop: async () => { setTimeout(control.stop, 10); return null; },
  };
}

export const HelloRecord = z.object({ pid: z.number(), build: z.string(), started: z.number().default(0), plugins: z.record(z.string(), z.string()) });

export type Serving = { server: Server; connections: () => number; close: () => Promise<void> };

export function serve(host: PluginHost, socket: string, control: HostControl): Promise<Serving> {
  const sockets = new Set<Socket>();
  const table = methods(host, control);
  const server = createServer(conn => {
    sockets.add(conn);
    conn.setEncoding("utf8");
    const calls = new Map<number, AbortController>();
    const asks = new Map<string, (value: unknown) => void>();
    const send = (message: HostMessage): void => { if (!conn.destroyed) conn.write(`${JSON.stringify(message)}\n`); };
    conn.on("data", lines(line => {
      const raw = parseJson(line);
      const message = raw.ok ? ClientMessage.safeParse(raw.data) : null;
      if (message === null || !message.success) return;
      const m = message.data;
      if (m.kind === "cancel") { calls.get(m.of)?.abort(new Error("cancelled by the caller")); return; }
      if (m.kind === "ui-answer") { asks.get(m.id)?.(m.data); asks.delete(m.id); return; }
      const method = table[m.method];
      if (method === undefined) { send({ kind: "answer", id: m.id, ok: false, error: `unknown method ${m.method}` }); return; }
      const abort = new AbortController();
      calls.set(m.id, abort);
      const frontend: Frontend = ask => new Promise(resolve => {
        const id = crypto.randomUUID();
        asks.set(id, resolve);
        send({ kind: "ui", id, of: m.id, ask });
      });
      void method({ params: m.params, frontend, signal: abort.signal }).then(
        data => { const json = z.json().safeParse(data ?? null); send(json.success ? { kind: "answer", id: m.id, ok: true, data: json.data } : { kind: "answer", id: m.id, ok: false, error: `${m.method} answered something that is not JSON` }); },
        (error: unknown) => { send({ kind: "answer", id: m.id, ok: false, error: errorMessage(error) }); },
      ).finally(() => { calls.delete(m.id); });
    }));
    const drop = (): void => {
      sockets.delete(conn);
      for (const abort of calls.values()) abort.abort(new Error("the caller disconnected"));
      for (const resolve of asks.values()) resolve(null);
    };
    conn.on("close", drop);
    conn.on("error", drop);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => {
      resolve({
        server, connections: () => sockets.size,
        close: () => new Promise<void>(done => { for (const s of sockets) s.destroy(); server.close(() => { done(); }); }),
      });
    });
  });
}

export async function bindHost(conversation: string, log: (text: string) => void, control: (serving: () => Serving | null, host: PluginHost) => HostControl): Promise<Result<{ host: PluginHost; serving: Serving; socket: string; release: () => Promise<void> }>> {
  const dir = paths.host(conversation);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const release = await tryStorageLock(hostLock(conversation), conversation);
  if (release === null) return fail("another plugin host serves this conversation");
  const socket = socketFile(conversation);
  await rm(socket, { force: true });
  const host = new PluginHost(conversation, log);
  let serving: Serving | null = null;
  try {
    await host.load();
    serving = await serve(host, socket, control(() => serving, host));
    await host.registry();
    await writeAtomic(socketPathFile(conversation), socket);
    return ok({ host, serving, socket, release });
  } catch (error) {
    await host.dispose();
    await release();
    return fail(`plugin host did not start: ${errorMessage(error)}`);
  }
}

export async function runHost(conversation: string, log: (text: string) => void): Promise<number> {
  if (await readConversation(conversation) === null) { log(`no conversation ${conversation}\n`); return 1; }
  let stopping: (() => void) | null = null;
  const done = new Promise<void>(resolve => { stopping = resolve; });
  const stop = (): void => { stopping?.(); };
  process.on("unhandledRejection", (reason: unknown) => { log(`a plugin left a rejection unhandled; the host keeps serving: ${detail(reason)}\n`); });
  process.on("uncaughtException", (error: unknown) => { log(`a plugin threw outside a handler; the host keeps serving: ${detail(error)}\n`); });
  const bound = await bindHost(conversation, log, (_serving, host) => ({
    stop,
    reload: async () => { setTimeout(stop, 10); await Promise.resolve(host.conversation); },
  }));
  if (!bound.ok) { log(`${bound.error}\n`); return 70; }
  const { host, serving, socket, release } = bound.data;
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, stop);
  let idleSince = Date.now();
  const idle = setInterval(() => {
    void (async () => {
      if (!await Bun.file(paths.meta(conversation)).exists()) { log(`conversation ${conversation} is gone; stopping\n`); stop(); return; }
      if (serving.connections() > 0) { idleSince = Date.now(); return; }
      if (await daemonPid(conversation) !== null) { idleSince = Date.now(); return; }
      if (Date.now() - idleSince > IDLE_MS) stop();
    })();
  }, 2000);
  log(`plugin host ${String(process.pid)} for ${conversation} (${BUILD_ID})\n`);
  await done;
  clearInterval(idle);
  await rm(socketPathFile(conversation), { force: true });
  await serving.close();
  await host.dispose();
  await rm(socket, { force: true });
  await release();
  return 0;
}
