import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths, saveConfig } from "../config";
import { tempHome } from "../test/home";
import { EXAMPLE } from "../test/plugins";
import exampleEvents from "../test/plugins/example/events";
import { renderBlock } from "./blocks";
import { createConversation } from "./conversations";
import { runDaemon } from "./daemon/daemon";
import { drainEvents, emitCore, queueEvent } from "./events";
import { availablePlugins, linksFor, registerBuiltins, type BuiltinPlugin } from "./plugins";
import { loadForCheck } from "./plugins/loader";
import { definePlugin, noHooks, on, type Plugin } from "./plugins/types";
import { newRun, writeRun } from "./runner/runs";
import { stopAgent } from "./runner/runtime";
import { contextMessages, openTranscript } from "./transcript";

const home = tempHome("events");

const heard: { plugin: string; event: string; payload: unknown; from: string }[] = [];
const shell = (name: string, extra: Partial<Plugin>): Plugin => definePlugin({ name, description: name, tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), guard: [], bundles: [], retention: [], provides: [], uses: [], emits: [], on: [], ui: null, background: null, ...extra });
const builtin = (plugin: Plugin): BuiltinPlugin => ({ name: plugin.name, dir: `/x/${plugin.name}`, index: async () => ({ default: plugin }), ui: null, background: null });
const hearer = shell("hearer", { on: [
  on("example/shown", async (pin, ctx) => { heard.push({ plugin: ctx.plugin, event: "example/shown", payload: pin, from: ctx.from }); }),
  on("core/agent.stopped", async (agent, ctx) => { heard.push({ plugin: ctx.plugin, event: "core/agent.stopped", payload: agent, from: ctx.from }); }),
  on("core/plugin.enabled", async (p, ctx) => { heard.push({ plugin: ctx.plugin, event: "core/plugin.enabled", payload: p, from: ctx.from }); }),
  on("core/plugin.disabled", async (p, ctx) => { heard.push({ plugin: ctx.plugin, event: "core/plugin.disabled", payload: p, from: ctx.from }); }),
] });
const broken = shell("broken", { on: [on("example/shown", async () => { throw new Error("listener bug"); })] });
const contract = (name: string) => { const found = exampleEvents.find(c => c.name === name); if (found === undefined) throw new Error(`no ${name}`); return found; };

async function withPlugins(names: string[], run: () => Promise<void>): Promise<void> {
  heard.length = 0;
  registerBuiltins([EXAMPLE, builtin(hearer), builtin(broken)]);
  await saveConfig({ plugins: names });
  try { await run(); } finally { registerBuiltins([]); await saveConfig({ plugins: [] }); }
}

describe("events", () => {
  test("a plugin event goes through the conversation's queue: listeners get the checked payload, and its display becomes a box that is saved, restored and drawn by the same contract", async () => {
    await withPlugins(["example", "hearer", "broken"], async () => {
      const c = await createConversation(home.path(), "e");
      const pin = { id: "p1", text: "ship on friday", by: "user", total: 1 };
      expect(await linksFor(c.id, "example").emit("example/shown", pin)).toEqual({ ok: true, data: null });
      expect(heard).toEqual([]);
      const chat = openTranscript(paths.transcript(c.id, "orchestrator"));
      expect(await drainEvents(c.id, chat)).toEqual([{ event: "example/shown", listeners: 1, boxed: true }]);
      expect(await drainEvents(c.id, chat)).toEqual([]);
      expect(heard).toEqual([{ plugin: "hearer", event: "example/shown", payload: pin, from: "example" }]);
      const [box] = openTranscript(paths.transcript(c.id, "orchestrator")).all().flatMap(e => e.type === "block" ? [e] : []);
      if (box === undefined) throw new Error("no box");
      expect([box.plugin, box.kind, box.title, box.model, box.data]).toEqual(["example", "example/shown", "shown by the user", "The user showed pin p1: ship on friday", pin]);
      expect(renderBlock(box, contract("example/shown").display, 40).lines.map(l => l.map(s => s.text).join(""))).toEqual(["◆ p1  ship on friday", "by user · 1 pin in this conversation"]);
      expect(contextMessages([box])).toEqual([{ role: "user", content: [{ type: "text", text: "[block from plugin example: shown by the user] The user showed pin p1: ship on friday" }] }]);
    });
  });

  test("a sender sends only its own declared events, with a payload its contract accepts and within the size cap; a forged sender is dropped", async () => {
    await withPlugins(["example", "hearer"], async () => {
      const c = await createConversation(home.path(), "s");
      const pin = { id: "p1", text: "x", by: "user", total: 1 };
      const foreign = await linksFor(c.id, "hearer").emit("example/shown", pin);
      expect(foreign.ok ? "" : foreign.error).toContain("sends only its own");
      const cases: [unknown, string][] = [[{ ...pin, total: 0 }, "total"], [{ id: "p1" }, "text"], [{ ...pin, text: "x".repeat(20_000) }, "bytes"]];
      for (const [payload, why] of cases) {
        const sent = await queueEvent(c.id, "example", contract("example/shown"), payload);
        expect(sent.ok ? "" : sent.error).toContain(why);
      }
      mkdirSync(paths.events(c.id), { recursive: true });
      writeFileSync(join(paths.events(c.id), "000000000000001-forged.json"), JSON.stringify({ id: "f", name: "example/shown", from: "hearer", payload: pin }));
      expect(await drainEvents(c.id, null)).toEqual([]);
      expect(heard).toEqual([]);
    });
  });

  test("stopping an agent sends core/agent.stopped, which a listener gets typed and from core, with no box", async () => {
    await withPlugins(["hearer"], async () => {
      const c = await createConversation(home.path(), "stop");
      const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
      await writeRun({ ...newRun({ conversation: c.id, agent: "worker-fix", role: "worker", bundle: "worker", branch: "fix", runner: "plain" }), state: "running", pid: child.pid, handle: String(child.pid) });
      expect(await stopAgent(c.id, "worker-fix")).toBe("stopped worker-fix");
      await child.exited;
      expect(await drainEvents(c.id, openTranscript(paths.transcript(c.id, "orchestrator")))).toEqual([{ event: "core/agent.stopped", listeners: 1, boxed: false }]);
      expect(heard).toEqual([{ plugin: "hearer", event: "core/agent.stopped", payload: { agent: "worker-fix", role: "worker", branch: "fix", state: "stopped" }, from: "core" }]);
    });
  });

  test("the daemon delivers queued events, a listener's own event becomes a box, plugins switched on and off are reported, and the box survives a reopen", async () => {
    await withPlugins(["example", "hearer"], async () => {
      const c = await createConversation(home.path(), "d");
      const daemon = async (): Promise<void> => { expect(await runDaemon({ conversation: c.id, run: "r", exitWhenIdle: true, model: null, log: () => {} })).toBe(0); };
      await daemon();
      expect((await emitCore(c.id, "core/agent.reported", { agent: "worker-fix", role: "worker", branch: "fix", state: "reported" })).ok).toBe(true);
      await daemon();
      await saveConfig({ plugins: ["hearer"] });
      await daemon();
      await saveConfig({ plugins: ["example", "hearer"] });
      await daemon();
      expect(heard.map(h => [h.event, h.payload])).toEqual([["core/plugin.disabled", { plugin: "example" }], ["core/plugin.enabled", { plugin: "example" }]]);
      const entries = openTranscript(paths.transcript(c.id, "orchestrator")).all();
      expect(entries.flatMap(e => e.type === "block" ? [[e.plugin, e.kind, e.data]] : [])).toEqual([["example", "example/reported", { agent: "worker-fix", branch: "fix" }]]);
    });
  });

  test("events are checked when plugins load: names, core events, declared receivers and the reserved name core", async () => {
    const write = (name: string, extra: string): string => {
      const dir = join(home.path(), "checks", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.ts"), `export default { name: "${name}", description: "x", tools: [], prompt: [], skills: [], storage: [], hooks: { beforeTool: [], afterTool: [], beforeRequest: [], onInput: [] }, bundles: [], ui: null, background: null, ${extra} };\n`);
      return dir;
    };
    const listens = (event: string): string => `on: [{ event: "${event}", run: async () => {} }]`;
    const cases: [string, string, boolean][] = [
      ["good", listens("core/agent.reported"), true], ["typo", listens("core/agent.reportd"), false], ["core", listens("x/y"), false], ["peer", listens("tasks/merged"), true],
      ["sends", `emits: [{ name: "sends/done", about: "a", check: () => ({ ok: true, data: null }), display: null }]`, true],
      ["poser", `emits: [{ name: "other/done", about: "a", check: () => ({ ok: true, data: null }), display: null }]`, false],
    ];
    for (const [name, extra, loads] of cases) expect([name, (await loadForCheck(write(name, extra), name)).ok]).toEqual([name, loads]);
    registerBuiltins([EXAMPLE, builtin(shell("wrong", { on: [{ event: "example/unpinned", run: async () => {} }] }))]);
    try { expect((await availablePlugins(null, false)).problems.map(p => p.problem)).toEqual(["listens to example/unpinned, which example does not declare"]); }
    finally { registerBuiltins([]); }
  });
});
