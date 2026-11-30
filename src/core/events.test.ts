import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { paths, saveConfig } from "../config";
import { tempHome } from "../test/home";
import { EXAMPLE } from "../test/plugins";
import { drainBlocks, renderBlock } from "./blocks";
import { createConversation } from "./conversations";
import { runDaemon } from "./daemon/daemon";
import { drainEvents, emitCore, queueCore } from "./events";
import { linksFor, registerBuiltins, type BuiltinPlugin } from "./plugins";
import { CORE_EVENTS } from "./plugins/core-events";
import { loadForCheck } from "./plugins/loader";
import { blockOn, defineEvent, definePlugin, defineUi, listen, noHooks, span, type Listener, type Plugin, type PluginUi } from "./plugins/types";
import { openTranscript } from "./transcript";

const home = tempHome("events");

const heard: { plugin: string; event: string; payload: unknown }[] = [];
const shell = (name: string, extra: Partial<Plugin>): Plugin => definePlugin({ name, description: name, tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), guard: [], bundles: [], retention: [], provides: [], uses: [], emits: [], on: [], ui: null, background: null, ...extra });
const builtin = (plugin: Plugin, ui: BuiltinPlugin["ui"] = null): BuiltinPlugin => ({ name: plugin.name, dir: `/x/${plugin.name}`, index: async () => ({ default: plugin }), ui, background: null });
const recording = (plugin: string, event: string): Listener => listen(event, z.unknown(), async payload => { heard.push({ plugin, event, payload }); });
const uiFor = (kind: string): PluginUi => defineUi({ tabs: [], counts: [], commands: [], toolLines: {}, folds: {},
  blocks: { [kind]: { render: data => [[span(z.object({ text: z.string() }).parse(data).text)]] } } });
const card = (text: string) => ({ kind: "card", data: { text }, title: null, model: null });

describe("core events", () => {
  test("a core event reaches every listener with its payload; an emit shows at most one box per plugin, through the plugin's own renderer", async () => {
    heard.length = 0;
    const boxes = shell("boxes", { on: [
      recording("boxes", "core/agent.reported"),
      blockOn("core/agent.reported", CORE_EVENTS["agent.reported"], p => card(`${p.agent} reported`)),
      blockOn("core/agent.reported", CORE_EVENTS["agent.reported"], () => card("a second box")),
      blockOn("core/agent.started", CORE_EVENTS["agent.started"], () => null),
    ] });
    const other = shell("other", { on: [recording("other", "core/agent.reported")] });
    registerBuiltins([builtin(boxes, async () => ({ default: uiFor("card") })), builtin(other)]);
    await saveConfig({ plugins: ["boxes", "other"] });
    try {
      const c = await createConversation(home.path(), "e");
      const payload = { agent: "worker-fix", role: "worker", branch: "fix", state: "reported" } as const;
      expect((await emitCore(c.id, "agent.reported", payload)).ok).toBe(true);
      expect((await emitCore(c.id, "agent.started", { ...payload, state: "running" })).ok).toBe(true);
      expect(await drainEvents(c.id)).toEqual([{ event: "core/agent.reported", listeners: 4 }, { event: "core/agent.started", listeners: 1 }]);
      expect(await drainEvents(c.id)).toEqual([]);
      expect(heard).toEqual([{ plugin: "boxes", event: "core/agent.reported", payload }, { plugin: "other", event: "core/agent.reported", payload }]);
      const chat = openTranscript(paths.transcript(c.id, "orchestrator"));
      const boxed = await drainBlocks(c.id, "orchestrator", chat);
      expect(boxed.map(b => [b.plugin, b.data])).toEqual([["boxes", { text: "worker-fix reported" }]]);
      const [first] = boxed;
      if (first === undefined) throw new Error("no box");
      expect(renderBlock(first, uiFor("card").blocks.card ?? null, 40).lines.map(l => l.map(s => s.text).join(""))).toEqual(["worker-fix reported"]);
    } finally { registerBuiltins([]); await saveConfig({ plugins: [] }); }
  });

  test("a payload that does not match the event's schema is refused and never queued", async () => {
    const c = await createConversation(home.path(), "bad");
    const cases: [Parameters<typeof queueCore>[1], unknown][] = [["agent.started", { agent: "a", role: "boss", branch: "b", state: "running" }], ["turn.started", { agent: "a", turns: -1 }], ["compaction", { agent: "a", before: "big", after: 1 }]];
    for (const [name, payload] of cases) expect((await queueCore(c.id, name, payload)).ok).toBe(false);
    expect(await drainEvents(c.id)).toEqual([]);
  });

  test("a plugin event can carry a box too: emitting it posts the listener's block", async () => {
    const sender = shell("sender", { emits: [defineEvent("built", "a build finished: { ok }", z.object({ ok: z.boolean() }))] });
    const shower = shell("shower", { on: [blockOn("sender/built", z.object({ ok: z.boolean() }), p => ({ kind: "card", data: { text: p.ok ? "green" : "red" }, title: "build", model: p.ok ? null : "the build is red" }))] });
    registerBuiltins([builtin(sender), builtin(shower)]);
    await saveConfig({ plugins: ["sender", "shower"] });
    try {
      const c = await createConversation(home.path(), "p");
      const emitted = await linksFor(c.id, "sender").emit("built", { ok: false });
      expect(emitted).toEqual({ ok: true, data: 1 });
      const boxed = await drainBlocks(c.id, "orchestrator", openTranscript(paths.transcript(c.id, "orchestrator")));
      expect(boxed.map(b => [b.plugin, b.title, b.model])).toEqual([["shower", "build", "the build is red"]]);
    } finally { registerBuiltins([]); await saveConfig({ plugins: [] }); }
  });

  test("the daemon delivers queued events, reports plugins switched on and off since it last looked, and the box survives a reopen", async () => {
    heard.length = 0;
    const watcher = shell("watcher", { on: [recording("watcher", "core/plugin.enabled"), recording("watcher", "core/plugin.disabled")] });
    registerBuiltins([EXAMPLE, builtin(watcher)]);
    await saveConfig({ plugins: ["example", "watcher"] });
    try {
      const c = await createConversation(home.path(), "d");
      const daemon = async (): Promise<void> => { expect(await runDaemon({ conversation: c.id, run: "r", exitWhenIdle: true, model: null, log: () => {} })).toBe(0); };
      await daemon();
      expect((await emitCore(c.id, "agent.reported", { agent: "worker-fix", role: "worker", branch: "fix", state: "reported" })).ok).toBe(true);
      await daemon();
      await saveConfig({ plugins: ["watcher"] });
      await daemon();
      await saveConfig({ plugins: ["example", "watcher"] });
      await daemon();
      expect(heard.map(h => [h.event, h.payload])).toEqual([["core/plugin.disabled", { plugin: "example" }], ["core/plugin.enabled", { plugin: "example" }]]);
      const entries = openTranscript(paths.transcript(c.id, "orchestrator")).all();
      expect(entries.flatMap(e => e.type === "block" ? [[e.plugin, e.kind, e.data]] : [])).toEqual([["example", "report", { agent: "worker-fix", branch: "fix" }]]);
      const seen = z.array(z.string()).parse(JSON.parse(await Bun.file(join(paths.daemon(c.id), "plugins-seen.json")).text()));
      expect(seen).toEqual(["example", "watcher"]);
    } finally { registerBuiltins([]); await saveConfig({ plugins: [] }); }
  });

  test("a listener names a known core event, and no plugin may call itself core", async () => {
    const write = (name: string, on: string): string => {
      const dir = join(home.path(), "checks", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.ts"), `export default { name: "${name}", description: "x", tools: [], prompt: [], skills: [], storage: [], hooks: { beforeTool: [], afterTool: [], beforeRequest: [], onInput: [] }, bundles: [], ui: null, background: null, on: [{ event: "${on}", run: async () => {} }] };\n`);
      return dir;
    };
    const cases: [string, string, boolean][] = [["good", "core/agent.reported", true], ["typo", "core/agent.reportd", false], ["core", "x/y", false], ["peer", "tasks/merged", true]];
    for (const [name, on, loads] of cases) expect([name, (await loadForCheck(write(name, on), name)).ok]).toEqual([name, loads]);
  });
});
