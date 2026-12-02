import { errorMessage, fail, type Result } from "../../config";
import { blockFields } from "../blocks";
import { pluginRefusal } from "../tools/bash/guard";
import type { LoadedPlugin } from "../plugins/loader";
import type { BeforeToolResult, PluginBackground, PluginUi, Watcher } from "../plugins/types";
import { deriveManifest } from "./manifest";
import { linesPart } from "./parts";
import type { HostPlugin } from "./plugin";

const BOX_WIDTH = 76;

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block: unknown) => typeof block === "object" && block !== null && "text" in block && typeof block.text === "string" ? block.text : "[image]").join("\n") : "";

export async function legacyPlugin(loaded: LoadedPlugin, hash: string): Promise<HostPlugin> {
  const problems: string[] = [];
  const loadedUi = await loaded.ui();
  if (!loadedUi.ok) problems.push(`ui: ${loadedUi.error}`);
  const loadedBackground = await loaded.background();
  if (!loadedBackground.ok) problems.push(`background: ${loadedBackground.error}`);
  const ui: PluginUi | null = loadedUi.ok ? loadedUi.data : null;
  const background: PluginBackground | null = loadedBackground.ok ? loadedBackground.data : null;
  const p = loaded.plugin;
  const manifest = deriveManifest(loaded, ui, background);
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;

  const tab = (id: string) => ui?.tabs.find(t => t.id === id) ?? null;
  const schedule = (watcher: Watcher, run: () => Promise<void>, log: (text: string) => void, on: () => boolean): void => {
    const later = (): void => {
      if (stopped) return;
      const timer = setTimeout(() => { timers.delete(timer); tick(); }, watcher.everyMs);
      timers.add(timer);
    };
    const tick = (): void => {
      if (stopped) return;
      if (!on()) { later(); return; }
      void run().catch((error: unknown) => { log(`${p.name}/${watcher.name}: ${errorMessage(error)}\n`); }).finally(later);
    };
    tick();
  };

  return {
    name: p.name, dir: loaded.dir, source: loaded.source, hash, shape: "legacy", manifest,
    problems: () => problems,
    active: () => true,
    label: (name, input) => {
      const line = ui?.toolLines[name];
      if (line === undefined) return null;
      try { return line.label(input); } catch { return null; }
    },
    async tool(name, input, ctx) {
      const entry = p.tools.find(t => t.tool.spec.name === name);
      if (entry === undefined) throw new Error(`${p.name} has no tool ${name}`);
      const content = await entry.tool.run(input, ctx);
      const outcome = { ok: !(typeof content === "string" && content.startsWith("refused:")), text: textOf(content) };
      const line = ui?.toolLines[name];
      const fold = ui?.folds[name];
      const safe = <T>(get: () => T, fallback: T): T => { try { return get(); } catch { return fallback; } };
      const summary = line === undefined ? null : safe(() => line.summary(outcome), null);
      const view = line === undefined && fold === undefined ? null : {
        label: line === undefined ? null : safe(() => line.label(input), null),
        summary: summary?.summary ?? null, failed: summary?.failed ?? false,
        fold: fold === undefined ? [] : safe(() => fold.items(input, outcome), []),
      };
      return { content, ok: null, view };
    },
    async before(call, ctx) {
      let current = call.input;
      for (const hook of p.hooks.beforeTool) {
        const result: BeforeToolResult = await hook({ name: call.name, input: current }, ctx);
        if (result.action !== "run") return result;
        current = result.input;
      }
      if (call.name === "bash" && p.guard.length > 0) {
        const refused = pluginRefusal(p.guard, current, ctx.cwd);
        if (refused !== null) return { action: "block", reason: refused.text };
      }
      return { action: "run", input: current };
    },
    async after(call, result, ctx) {
      let current = result;
      for (const hook of p.hooks.afterTool) current = await hook(call, current, ctx);
      return current;
    },
    async request(shape, ctx) {
      let current = shape;
      for (const hook of p.hooks.beforeRequest) current = await hook(current, ctx);
      return current;
    },
    async input(message, ctx) {
      let current = message;
      for (const hook of p.hooks.onInput) {
        const result = await hook(current, ctx);
        if (result.action === "drop") return result;
        current = { ...current, text: result.text };
      }
      return { action: "keep", text: current.text };
    },
    rows: async (id, ctx) => await tab(id)?.rows(ctx) ?? [],
    details: async (id, row, ctx) => await tab(id)?.details(row, ctx) ?? [],
    async action(id, key, row, host) {
      const action = tab(id)?.actions.find(a => a.key === key);
      if (action === undefined) throw new Error(`${p.name} tab ${id} has no action ${key}`);
      await action.run(row, host);
    },
    async count(id, ctx) {
      const count = ui?.counts.find(c => c.id === id);
      if (count === undefined) return { id, n: null, text: null };
      const n = await count.count(ctx);
      return { id, n, text: n === null || n <= 0 ? null : count.label(n) };
    },
    async command(name, args, host) {
      const command = ui?.commands.find(c => c.name === name);
      if (command === undefined) throw new Error(`${p.name} has no command ${name}`);
      await command.run(args, host);
    },
    memory: async ctx => background?.memory === null || background?.memory === undefined ? null : background.memory.text(ctx),
    runner: async () => background?.runner ?? null,
    retention(id, ctx) {
      const retention = p.retention.find(r => r.tab === id);
      return retention === undefined ? null : { settled: () => retention.settled(ctx), locate: entry => retention.locate(entry, ctx), purge: ids => retention.purge(ids, ctx) };
    },
    async listen(event, payload, ctx) {
      let delivered = 0;
      for (const listener of p.on) {
        if (listener.event !== event) continue;
        try { await listener.run(payload, ctx); delivered++; }
        catch (error) { process.stderr.write(`${p.name} on ${event}: ${errorMessage(error)}\n`); }
      }
      return { delivered, answers: [] };
    },
    check(event, payload) {
      const contract = p.emits.find(c => c.name === event);
      return contract === undefined ? null : contract.check(payload);
    },
    box(event, payload) {
      const display = p.emits.find(c => c.name === event)?.display ?? null;
      if (display === null) return null;
      const fields = blockFields(display, payload);
      let parts: ReturnType<typeof linesPart> = [];
      try { parts = linesPart(display.render(payload, BOX_WIDTH)); } catch { parts = []; }
      return { title: fields.title, model: fields.model, parts };
    },
    async service(name, input, ctx): Promise<Result<unknown>> {
      const found = p.provides.find(s => s.name === name);
      if (found === undefined) return fail(`${p.name} provides no service ${name}; it provides ${p.provides.length === 0 ? "none" : p.provides.map(s => s.name).join(", ")}`);
      try { return await found.run(input, ctx); }
      catch (error) { return fail(`${p.name}/${name} failed: ${errorMessage(error)}`); }
    },
    async start(ctx, log, on) {
      for (const watcher of background?.watchers ?? []) schedule(watcher, () => watcher.run(ctx), log, on);
      await Promise.resolve();
    },
    async lifecycle(which, ctx) {
      const hook = background === null ? null : background[which];
      if (hook !== null) await hook(ctx);
    },
    async dispose() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await Promise.resolve();
    },
  };
}
