import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { paths, saveConfig } from "../../config";
import { tempHome } from "../../test/home";
import { COMMANDS } from "../commands";
import { createConversation } from "../conversations";
import { pidAlive } from "../lock";
import { pluginHash } from "../plugins/loader";
import { newRun, readRun, writeRun } from "../runner/runs";
import { openTranscript } from "../transcript";
import { daemonPid, readStatus } from "./channel";
import { ensureDaemon, reloadDaemon, say, stopDaemon } from "./client";

describe("orca reload", () => {
  const home = tempHome("reload");
  const conversations: string[] = [];
  const children: { kill: () => void }[] = [];
  const main = resolve(import.meta.dir, "../../cli/main.ts");
  afterAll(async () => {
    for (const conversation of conversations) await stopDaemon(conversation);
    for (const child of children) child.kill();
    delete process.env.ORCA_SCRIPTED;
    delete process.env.ORCA_SELF;
  });

  const tool = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
  const text = (t: string) => ({ type: "text", text: t, citations: null });
  const scripts = (): string => join(home.path(), "scripts");
  const script = (replies: unknown[]): void => {
    mkdirSync(scripts(), { recursive: true });
    writeFileSync(join(scripts(), "orchestrator.json"), JSON.stringify(replies));
  };
  const beaconFile = (): string => join(home.path(), "beacon.txt");
  const beaconDir = (): string => join(paths.plugins, "beacon");

  async function installBeacon(version: string): Promise<void> {
    mkdirSync(beaconDir(), { recursive: true });
    writeFileSync(join(beaconDir(), "index.ts"), `import { definePlugin, noHooks } from "orca/plugin";
export default definePlugin({ name: "beacon", description: "beacon", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [],
  retention: [], provides: [], uses: [], emits: [], on: [], ui: null, background: "./background.ts" });
`);
    writeFileSync(join(beaconDir(), "background.ts"), `import { defineBackground } from "orca/plugin";
export default defineBackground({ watchers: [{ name: "beat", everyMs: 100, run: async () => { await Bun.write(${JSON.stringify(beaconFile())}, ${JSON.stringify(version)}); } }],
  memory: null, runner: null, stop: null, remove: null });
`);
    await saveConfig({ plugins: ["beacon"], approved: [`beacon@${await pluginHash(beaconDir())}`] });
  }

  const beacon = (): string => { try { return readFileSync(beaconFile(), "utf8"); } catch { return ""; } };
  async function until(check: () => Promise<boolean> | boolean, what: string, tries = 200): Promise<void> {
    for (let i = 0; i < tries; i++) { if (await check()) return; await Bun.sleep(100); }
    throw new Error(`timed out waiting for ${what}`);
  }
  const entries = (conversation: string) => {
    const transcript = openTranscript(paths.transcript(conversation, "orchestrator"));
    transcript.refresh();
    return transcript.all();
  };
  const replies = (conversation: string): string[] => entries(conversation).flatMap(e => e.type === "message" && e.message.role === "assistant" && Array.isArray(e.message.content)
    ? e.message.content.flatMap(b => b.type === "text" ? [b.text] : []) : []);
  const notes = (conversation: string): string[] => entries(conversation).flatMap(e => e.type === "replies" ? e.messages.filter(m => m.from === "orca").map(m => m.text) : []);
  const inbox = (conversation: string): string[] => entries(conversation).flatMap(e => e.type === "message" ? e.inbox.map(m => m.text) : []);
  const toolResults = (conversation: string): string[] => entries(conversation).flatMap(e => e.type === "message" && Array.isArray(e.message.content)
    ? e.message.content.flatMap(b => b.type === "tool_result" ? [typeof b.content === "string" ? b.content : JSON.stringify(b.content)] : []) : []);

  test("an idle daemon reloads at once: the changed plugin is live, a worker keeps running, input sent during the reload is answered", async () => {
    process.env.ORCA_SCRIPTED = scripts();
    process.env.ORCA_SELF = JSON.stringify([process.execPath, main]);
    script([[text("first")], [text("after reload")]]);
    await installBeacon("v1");
    const c = await createConversation(home.path(), "idle");
    conversations.push(c.id);
    await say(c.id, "hello", [], "steer");
    expect((await ensureDaemon(c.id, null)).ok).toBe(true);
    await until(() => replies(c.id).includes("first") && beacon() === "v1", "the first turn and the v1 watcher");
    await until(async () => (await readStatus(c.id))?.state === "idle", "the daemon to be idle");
    const old = await readStatus(c.id);
    const worker = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
    children.push(worker);
    await writeRun({ ...newRun({ conversation: c.id, agent: "worker-keep", role: "worker", bundle: "worker", branch: "keep", runner: "plain" }), state: "running", pid: worker.pid, handle: String(worker.pid) });

    await installBeacon("v2");
    const reloading = reloadDaemon(c.id, id => ensureDaemon(id, null));
    await until(async () => { const now = await readStatus(c.id); return now !== null && (now.state === "stopped" || now.run !== old?.run); }, "the old daemon to stop");
    await say(c.id, "sent during the reload", [], "steer");
    expect(await reloading).toEqual({ ok: true, data: "reloaded: 1 plugin (changed: beacon)" });

    const now = await readStatus(c.id);
    expect(now?.pid).not.toBe(old?.pid);
    expect(now?.plugins.beacon).toBe(await pluginHash(beaconDir()));
    await until(() => beacon() === "v2", "the v2 watcher");
    await until(() => replies(c.id).includes("after reload"), "the reply to the input sent during the reload");
    expect(inbox(c.id)).toEqual(["hello", "sent during the reload"]);
    expect(notes(c.id)).toEqual(["reloaded: 1 plugin (changed: beacon)"]);
    expect(pidAlive(worker.pid)).toBe(true);
    expect((await readRun(c.id, "worker-keep"))?.state).toBe("running");
  }, 60_000);

  test("the orchestrator runs orca reload on its own busy conversation: it hears 'reloading after this turn', finishes the turn, then a fresh daemon takes over", async () => {
    const command = `'${process.execPath}' '${main}' reload`;
    script([[tool("b1", "bash", { command })], [text("reload queued")]]);
    mkdirSync(join(home.path(), "busy"), { recursive: true });
    const c = await createConversation(join(home.path(), "busy"), "busy");
    conversations.push(c.id);
    await say(c.id, "reload your plugins", [], "steer");
    expect((await ensureDaemon(c.id, null)).ok).toBe(true);
    const first = await daemonPid(c.id);
    await until(() => replies(c.id).includes("reload queued"), "the turn to finish");
    expect(toolResults(c.id).join("\n")).toContain("reloading after this turn");
    await until(() => notes(c.id).length > 0, "the fresh daemon");
    expect(notes(c.id)).toEqual(["reloaded: 1 plugin (changed: none)"]);
    await until(async () => { const pid = await daemonPid(c.id); return pid !== null && pid !== first; }, "a new daemon pid");
    expect((await readStatus(c.id))?.state).toBe("idle");
  }, 60_000);

  test("the reload command is in the shared table, so /reload and orca reload run the same code", () => {
    const reload = COMMANDS.find(c => c.name === "reload");
    expect(reload?.scoped).toBe(true);
    expect(reload?.run ?? null).not.toBeNull();
  });
});
