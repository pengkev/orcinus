import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { paths, saveConfig, loadConfig } from "../../config";
import { main } from "../../cli/main";
import { fakeProvider } from "../../test/fake-provider";
import { tempHome } from "../../test/home";
import { createConversation } from "../conversations";
import { drainEvents } from "../events";
import { afterTool, beforeTool } from "../loop/hooks";
import { assemble, type Assembled } from "../plugins/assemble";
import { pluginHash, registerBuiltins } from "../plugins/loader";
import { noLinks } from "../plugins/testing";
import type { ToolContext } from "../tools/registry";
import { openTranscript } from "../transcript";
import { renderParts } from "../blocks";
import { ensureHost, hostPid, reloadHost, stopHost } from "./client";
import { hostRegistry, memoryText, runPluginCommand, statusCounts, tabAction, tabRows } from "./remote";
import { definePlugin, defineUi, noHooks } from "../plugins/types";
import { StoredViewRecord, type UiAsk } from "./protocol";
import { socketFile, viewsFile } from "./where";
import { removeConversation } from "../lifecycle";
import { pidAlive } from "../lock";

const FIXTURES = resolve(import.meta.dir, "../../test/plugins");
const MAIN = resolve(import.meta.dir, "../../cli/main.ts");

async function install(fixture: string, name: string): Promise<void> {
  const dest = join(paths.plugins, name);
  mkdirSync(paths.plugins, { recursive: true });
  cpSync(join(FIXTURES, fixture), dest, { recursive: true });
  const config = await loadConfig();
  await saveConfig({ plugins: [...new Set([...config.plugins, name])], approved: [...config.approved.filter(pin => !pin.startsWith(`${name}@`)), `${name}@${await pluginHash(dest)}`] });
}

const settled = <T>(result: { ok: true; data: T } | { ok: false; error: string }): T => { if (!result.ok) throw new Error(result.error); return result.data; };

function context(conversation: string, agent: string, role: "orchestrator" | "worker", cwd: string, branch: string | null = null): ToolContext {
  return { conversation, agent, role, branch, cwd, data: paths.data(conversation), trusted: false, pluginSkills: [], guard: [], callId: crypto.randomUUID(), signal: new AbortController().signal,
    model: "fake-model", provider: fakeProvider([]), settings: null, links: noLinks,
    runtime: { spawn: async () => { throw new Error("no spawn"); }, agents: async () => [], stop: async () => "", show: async () => "", confirm: async () => false } };
}

const shaped = async (conversation: string, agent: string, bundle: string, cwd: string, branch: string | null = null): Promise<Assembled> =>
  settled(await assemble({ conversation, agent, bundle, branch, cwd, directory: cwd, trusted: false }));

const run = async (shape: Assembled, name: string, input: Record<string, unknown>, ctx: ToolContext): Promise<string> => {
  const tool = shape.tools.find(t => t.spec.name === name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  const content = await tool.run(input, ctx);
  return typeof content === "string" ? content : JSON.stringify(content);
};

const beat = (conversation: string): string => { try { return readFileSync(join(paths.data(conversation), "example-host", "beat"), "utf8"); } catch { return ""; } };

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) { if (await check()) return; await Bun.sleep(50); }
  throw new Error(`timed out waiting for ${what}`);
}

describe("the plugin host", () => {
  const home = tempHome("host");
  const started: string[] = [];
  afterAll(async () => {
    for (const conversation of started) await stopHost(conversation);
    delete process.env.ORCA_HOST;
    delete process.env.ORCA_SELF;
  });

  test("a plugin.json plugin: its manifest shapes the agent, its tool, hook, event box, tab, status, command, memory and timer all run in the host, and stopping the host disposes them", async () => {
    registerBuiltins([]);
    await install("example-host", "example-host");
    const c = await createConversation(home.path(), "manifest");
    started.push(c.id);
    const registry = settled(await hostRegistry(c.id));
    const plugin = registry.plugins.find(p => p.name === "example-host");
    expect([plugin?.shape, plugin?.active, plugin?.problems]).toEqual(["manifest", true, []]);
    const orchestrator = await shaped(c.id, "orchestrator", "orchestrator", home.path());
    expect(orchestrator.system).toContain("[example-host] Keep decisions the user will want to find again with the note tool.");
    expect(orchestrator.skills).toEqual([join(paths.plugins, "example-host", "skills/notes")]);
    const note = orchestrator.tools.find(t => t.spec.name === "note");
    expect([note?.parallel({ action: "list" }), note?.parallel({ action: "add" })]).toEqual([true, false]);

    const ctx = context(c.id, "orchestrator", "orchestrator", home.path());
    expect(await run(orchestrator, "note", { action: "add", text: "ship on friday" }, ctx)).toBe("noted n1");
    expect(await run(orchestrator, "note", { action: "add", text: 7 }, context(c.id, "orchestrator", "orchestrator", home.path()))).toStartWith("refused: text");
    const views = readFileSync(viewsFile(c.id), "utf8").trim().split("\n").map(line => StoredViewRecord.parse(JSON.parse(line)));
    expect(views.filter(v => v.id === ctx.callId).at(-1)).toEqual({ id: ctx.callId, agent: "orchestrator", tool: "note", label: "note(add: ship on friday)", whole: true, summary: "noted n1", failed: false, fold: ["ship on friday"] });
    expect(await beforeTool(orchestrator.hooks, "note", { action: "add", text: "x".repeat(300) }, async () => false)).toEqual({ action: "block", reason: "blocked by plugin example-host: a note is at most 200 characters" });
    expect(await beforeTool(orchestrator.hooks, "bash", { command: "ls" }, async () => false)).toEqual({ action: "run", input: { command: "ls" } });

    const chat = openTranscript(paths.transcript(c.id, "orchestrator"));
    expect(await drainEvents(c.id, chat)).toEqual([]);
    const box = chat.all().flatMap(e => e.type === "block" ? [e] : [])[0];
    expect([box?.plugin, box?.kind, box?.title, box?.model]).toEqual(["example-host", "example-host/noted", "noted by orchestrator", "orchestrator noted n1: ship on friday"]);
    if (box === undefined) throw new Error("no box");
    expect(renderParts(box, 40).lines.map(line => line.map(s => s.text).join(""))).toEqual(["◆ n1  ship on friday", "notes  1"]);

    expect(await tabRows(c.id, "example-host", "notes")).toMatchObject([{ id: "n1", name: "ship on friday", status: "orchestrator" }]);
    expect(await statusCounts(c.id)).toEqual([{ plugin: "example-host", id: "notes", n: 1, text: "1 note" }]);
    expect(await memoryText(c.id, "example-host")).toBe("- n1: ship on friday");
    const asked: UiAsk[] = [];
    const frontend = async (ask: UiAsk): Promise<unknown> => { asked.push(ask); return ask.kind === "confirm" ? true : ask.kind === "input" ? "from the prompt" : null; };
    expect((await runPluginCommand(c.id, "example-host", "drop", "n1", frontend)).ok).toBe(true);
    expect((await runPluginCommand(c.id, "example-host", "add", "", frontend)).ok).toBe(true);
    expect(asked).toEqual([{ kind: "confirm", question: "drop note n1?" }, { kind: "note", text: "dropped n1" }, { kind: "input", prompt: "note", initial: "" }, { kind: "note", text: "noted n1" }]);

    await until(() => beat(c.id).length > 0, "the timer");
    await stopHost(c.id);
    const last = beat(c.id);
    await Bun.sleep(500);
    expect(beat(c.id)).toBe(last);
  });

  test("an old-shape ui.ts with multi-letter action keys, a long tab id and a pick dialog serves its tab, action and count through the host", async () => {
    const shelf = definePlugin({ name: "shelf", description: "shelf", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), guard: [], bundles: [], retention: [], provides: [], uses: [], emits: [], on: [], ui: "./ui.ts", background: null });
    const ui = defineUi({
      tabs: [{ id: "Shelf Items", title: "Shelf", chord: "s", rows: async () => [{ id: "a", name: "apple", status: "fresh", info: "", tone: "good" }], details: async row => [{ title: row.name, lines: ["on the shelf"] }],
        actions: [{ key: "enter", label: "pick", run: async (row, host) => { const picked = await host.pick(`where does ${row?.id ?? "?"} go?`, ["left", "right"], { current: null, digits: true }); host.note(`picked ${String(picked)}`); } }] }],
      counts: [{ id: "shelf", count: async () => 3, label: n => `${String(n)} on the shelf` }], commands: [], toolLines: {}, folds: {},
    });
    registerBuiltins([{ name: "shelf", dir: "/x/shelf", index: async () => ({ default: shelf }), ui: async () => ({ default: ui }), background: null }]);
    await saveConfig({ plugins: ["shelf"] });
    const c = await createConversation(home.path(), "shelf");
    started.push(c.id);
    const registry = settled(await hostRegistry(c.id));
    expect(registry.plugins.filter(p => p.name === "shelf").map(p => [p.name, p.manifest.contributes.tabs.map(t => t.actions.map(a => a.key))])).toEqual([["shelf", [["enter"]]]]);
    expect(await tabRows(c.id, "shelf", "Shelf Items")).toEqual([{ id: "a", name: "apple", status: "fresh", info: "", tone: "good" }]);
    const asked: UiAsk[] = [];
    await tabAction(c.id, "shelf", "Shelf Items", "enter", { id: "a", name: "apple", status: "fresh", info: "", tone: "good" }, async ask => { asked.push(ask); return ask.kind === "pick" ? 1 : null; });
    expect(asked).toEqual([{ kind: "pick", title: "where does a go?", options: ["left", "right"], opts: { current: null, digits: true } }, { kind: "note", text: "picked 1" }]);
    expect(await statusCounts(c.id)).toEqual([{ plugin: "shelf", id: "shelf", n: 3, text: "3 on the shelf" }]);
    registerBuiltins([]);
  });

  test("activation is lazy: a ported plugin is not activated until its tool is called, and a hook filter keeps other tools away from it", async () => {
    registerBuiltins([]);
    await saveConfig({ plugins: [] });
    await install("ported/tasks", "tasks");
    const c = await createConversation(home.path(), "lazy");
    started.push(c.id);
    const before = settled(await hostRegistry(c.id)).plugins.find(p => p.name === "tasks");
    expect(before?.active).toBe(false);
    const orchestrator = await shaped(c.id, "orchestrator", "orchestrator", home.path());
    expect(orchestrator.hooks.afterTool.map(h => h.ctx.plugin)).toEqual(["tasks"]);
    expect(await afterTool(orchestrator.hooks, "bash", { command: "ls" }, { ok: true, content: "x" })).toEqual({ ok: true, content: "x" });
    expect(settled(await hostRegistry(c.id)).plugins.find(p => p.name === "tasks")?.active).toBe(false);
    expect(await run(orchestrator, "task", { action: "create", name: "login fix", branch: "fix-login" }, context(c.id, "orchestrator", "orchestrator", home.path()))).toBe("created #1 login fix [queued] branch fix-login");
    expect(settled(await hostRegistry(c.id)).plugins.find(p => p.name === "tasks")?.active).toBe(true);
  });

  test("across processes: a real orca host runs the ported tasks and coding-rules and the old-shape example; coding-rules blocks a write until both skills load, orca tasks close works from the CLI, reload starts a fresh host, and a host that cannot start blocks tool.before hooks", async () => {
    registerBuiltins([]);
    await saveConfig({ plugins: [] });
    process.env.ORCA_HOST = "process";
    process.env.ORCA_SELF = JSON.stringify([process.execPath, MAIN]);
    await install("ported/tasks", "tasks");
    await install("ported/coding-rules", "coding-rules");
    await install("example", "example");
    const work = join(home.path(), "work");
    mkdirSync(work, { recursive: true });
    const c = await createConversation(work, "cross");
    started.push(c.id);

    const worker = await shaped(c.id, "worker-fix", "worker", work, "fix-login");
    const pid = await hostPid(c.id);
    expect(pid).not.toBeNull();
    expect(pid).not.toBe(process.pid);
    expect(worker.system).toContain("[coding-rules] Before writing or editing any code");
    expect(["task", "pin"].filter(name => worker.tools.some(t => t.spec.name === name))).toEqual(["task", "pin"]);
    const write = { path: join(work, "a.ts"), content: "export {};\n" };
    const blocked = await beforeTool(worker.hooks, "write", write, async () => false);
    expect(blocked.action === "block" ? blocked.reason : "").toContain("blocked by plugin coding-rules: load the testing-rules skill");
    for (const name of ["testing-rules", "typescript-rules"]) await afterTool(worker.hooks, "skill", { name }, { ok: true, content: "rules" });
    expect(await beforeTool(worker.hooks, "write", write, async () => false)).toEqual({ action: "run", input: write });
    expect(await beforeTool(worker.hooks, "write", { path: join(work, "notes.md") }, async () => false)).toEqual({ action: "run", input: { path: join(work, "notes.md") } });

    const orchestrator = await shaped(c.id, "orchestrator", "orchestrator", work);
    expect(await run(orchestrator, "task", { action: "create", name: "login fix", branch: "fix-login" }, context(c.id, "orchestrator", "orchestrator", work))).toBe("created #1 login fix [queued] branch fix-login");
    expect(await run(worker, "task", { action: "update", status: "working" }, context(c.id, "worker-fix", "worker", work, "fix-login"))).toStartWith("updated #1 login fix [working]");
    expect(await run(worker, "pin", { action: "add", text: "old-shape plugins keep working" }, context(c.id, "worker-fix", "worker", work, "fix-login"))).toBe("pinned p1");
    expect(await main(["tasks", "close", "1", "--conversation", c.id, "--yes"])).toBe(0);
    expect(await run(orchestrator, "task", { action: "list" }, context(c.id, "orchestrator", "orchestrator", work))).toBe("#1 login fix [closed] branch fix-login");
    expect((await statusCounts(c.id)).map(s => [s.plugin, s.text])).toEqual([["example", "1 pin"], ["tasks", null]]);

    const reloaded = settled(await reloadHost(c.id));
    expect(reloaded.before).toEqual(reloaded.after);
    const next = await hostPid(c.id);
    expect(next).not.toBe(pid);
    expect(await run(orchestrator, "task", { action: "list" }, context(c.id, "orchestrator", "orchestrator", work))).toBe("#1 login fix [closed] branch fix-login");

    const doomed = await createConversation(work, "doomed");
    expect(settled(await hostRegistry(doomed.id)).plugins.length).toBeGreaterThan(0);
    const doomedHost = await hostPid(doomed.id);
    expect(doomedHost).not.toBeNull();
    expect(existsSync(socketFile(doomed.id))).toBe(true);
    expect((await removeConversation(doomed.id, () => undefined)).ok).toBe(true);
    expect(await hostPid(doomed.id)).toBeNull();
    expect(existsSync(socketFile(doomed.id))).toBe(false);
    expect(doomedHost === null ? false : pidAlive(doomedHost)).toBe(false);

    const raced = await createConversation(work, "raced");
    const sockets = await Promise.all(Array.from({ length: 6 }, () => ensureHost(raced.id)));
    expect(new Set(sockets.map(r => settled(r))).size).toBe(1);
    const hostLog = readFileSync(join(paths.logs(raced.id), "host.log"), "utf8").split("\n");
    expect([hostLog.filter(line => line.startsWith("plugin host ")).length, hostLog.filter(line => line.includes("another plugin host")).length]).toEqual([1, 0]);
    await stopHost(raced.id);

    await stopHost(c.id);
    process.env.ORCA_SELF = JSON.stringify(["false"]);
    const down = await beforeTool(worker.hooks, "write", write, async () => false);
    expect(down.action === "block" ? down.reason : "").toContain("plugin host unavailable");
    const passed = await afterTool(worker.hooks, "skill", { name: "testing-rules" }, { ok: true, content: "rules" });
    expect(passed.ok).toBe(true);
    expect(String(passed.content)).toContain("(plugin coding-rules did not see this result: plugin host unavailable");
    await expect(run(worker, "task", { action: "list" }, context(c.id, "worker-fix", "worker", work, "fix-login"))).rejects.toThrow("plugin host unavailable");
  }, 60_000);
});
