import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fail, loadConfig, paths, saveConfig } from "../../config";
import { fakeProvider } from "../../test/fake-provider";
import { tempHome } from "../../test/home";
import { createConversation } from "../conversations";
import { pidAlive } from "../lock";
import { beforeTool } from "../loop/hooks";
import { assemble, type Assembled } from "../plugins/assemble";
import { pluginHash, registerBuiltins } from "../plugins/loader";
import { noLinks } from "../plugins/testing";
import type { ToolContext } from "../tools/registry";
import { ensureHost, HOST_LIMITS, hostPid, outdated, reloadHost, stopHost } from "./client";

const FRAGILE = resolve(import.meta.dir, "../../test/plugins/fragile");
const MAIN = resolve(import.meta.dir, "../../cli/main.ts");

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) { if (await check()) return; await Bun.sleep(50); }
  throw new Error(`timed out waiting for ${what}`);
}

describe("the plugin host survives its plugins and its callers", () => {
  const limits = { ...HOST_LIMITS };
  const started: string[] = [];
  afterEach(() => {
    Object.assign(HOST_LIMITS, limits);
    delete process.env.FRAGILE_LOAD_MS;
  });
  afterAll(async () => {
    for (const conversation of started) await stopHost(conversation);
    delete process.env.ORCA_HOST;
    delete process.env.ORCA_SELF;
  });
  const home = tempHome("host-survives");

  async function chat(name: string): Promise<{ id: string; pid: number; worker: Assembled; ctx: (signal: AbortSignal | null) => ToolContext }> {
    registerBuiltins([]);
    process.env.ORCA_HOST = "process";
    process.env.ORCA_SELF = JSON.stringify([process.execPath, MAIN]);
    const dest = join(paths.plugins, "fragile");
    if (!existsSync(dest)) {
      mkdirSync(paths.plugins, { recursive: true });
      cpSync(FRAGILE, dest, { recursive: true });
      const config = await loadConfig();
      await saveConfig({ plugins: [...config.plugins, "fragile"], approved: [...config.approved, `fragile@${await pluginHash(dest)}`] });
    }
    const c = await createConversation(home.path(), name);
    started.push(c.id);
    const worker = await assemble({ conversation: c.id, agent: "worker-a", bundle: "worker", branch: null, cwd: home.path(), directory: home.path(), trusted: false });
    if (!worker.ok) throw new Error(worker.error);
    const pid = await hostPid(c.id);
    if (pid === null) throw new Error("no plugin host was started");
    const ctx = (signal: AbortSignal | null): ToolContext => ({ conversation: c.id, agent: "worker-a", role: "worker", branch: null, cwd: home.path(), data: paths.data(c.id), trusted: false, pluginSkills: [], guard: [],
      callId: crypto.randomUUID(), signal: signal ?? new AbortController().signal, model: "fake-model", provider: fakeProvider([]), settings: null, links: noLinks,
      runtime: { spawn: async () => { throw new Error("no spawn"); }, agents: async () => [], stop: async () => "", show: async () => "", confirm: async () => false } });
    return { id: c.id, pid, worker: worker.data, ctx };
  }

  const fragile = async (c: Awaited<ReturnType<typeof chat>>, action: string, signal: AbortSignal | null = null): Promise<string> => {
    const tool = c.worker.tools.find(t => t.spec.name === "fragile");
    if (tool === undefined) throw new Error("the fragile tool is not offered");
    return String(await tool.run({ action }, c.ctx(signal)));
  };

  test("a plugin that leaves a rejection and a throw behind does not take the host down: its call answers, the same host serves the next one and host.log names both", async () => {
    const c = await chat("stray");
    expect(await fragile(c, "stray")).toBe("strayed");
    await Bun.sleep(200);
    expect(await fragile(c, "ok")).toBe("ok");
    expect(await hostPid(c.id)).toBe(c.pid);
    const log = readFileSync(join(paths.logs(c.id), "host.log"), "utf8");
    expect([log.includes("a plugin left a rejection unhandled; the host keeps serving: Error: fragile left this rejection behind"),
      log.includes("a plugin threw outside a handler; the host keeps serving: Error: fragile threw this outside a handler")]).toEqual([true, true]);
  }, 30_000);

  test("a hook that never answers blocks the call at its deadline and a cancelled tool call is released, while the host keeps serving", async () => {
    const c = await chat("silent");
    HOST_LIMITS.quickMs = 400;
    expect(await beforeTool(c.worker.hooks, "fragile", { check: "never" }, async () => false))
      .toEqual({ action: "block", reason: "plugin fragile: plugin host did not answer hook within 0.4 s; the call is blocked until the plugin host answers" });
    Object.assign(HOST_LIMITS, limits, { cancelMs: 200 });
    const cancelling = new AbortController();
    const waiting = fragile(c, "wait", cancelling.signal);
    setTimeout(() => { cancelling.abort(new Error("cancelled by user")); }, 100);
    await expect(waiting).rejects.toThrow("tool was cancelled; the plugin host did not confirm it within 0.2 s");
    expect(await fragile(c, "ok")).toBe("ok");
    expect(await hostPid(c.id)).toBe(c.pid);
  }, 30_000);

  test("a host that stops answering is stopped and replaced: the stuck call fails saying so and the next call is served by a new host", async () => {
    const c = await chat("spin");
    Object.assign(HOST_LIMITS, { pulseMs: 100, misses: 3 });
    await expect(fragile(c, "spin")).rejects.toThrow("plugin host did not answer for 0.3 s; it was stopped, retry");
    Object.assign(HOST_LIMITS, limits);
    await until(() => !pidAlive(c.pid), "the stuck host to be gone");
    expect(await fragile(c, "ok")).toBe("ok");
    expect(await hostPid(c.id)).not.toBe(c.pid);
  }, 30_000);

  test("a tool.before hook in flight while orca reload restarts the host is asked again on the new host instead of blocking the call", async () => {
    const c = await chat("reload");
    const deciding = beforeTool(c.worker.hooks, "fragile", { check: "slow" }, async () => false);
    await Bun.sleep(100);
    expect((await reloadHost(c.id)).ok).toBe(true);
    expect(await deciding).toEqual({ action: "run", input: { check: "slow" } });
    expect(await hostPid(c.id)).not.toBe(c.pid);
  }, 30_000);

  test("a host that never serves is stopped at the start bound, the failure is remembered instead of starting again at once, and a later start works", async () => {
    const c = await chat("stuck");
    await stopHost(c.id);
    process.env.FRAGILE_LOAD_MS = "60000";
    HOST_LIMITS.startMs = 4000;
    const starting = ensureHost(c.id);
    await until(async () => await hostPid(c.id) !== null, "the loading host to hold the lock");
    const stuck = await hostPid(c.id);
    const failed = await starting;
    expect(failed).toEqual(fail(`plugin host unavailable: it did not serve within 4 s and was stopped; see ${join(paths.logs(c.id), "host.log")}`));
    await until(() => stuck !== null && !pidAlive(stuck), "the host that never served to be gone");
    delete process.env.FRAGILE_LOAD_MS;
    expect(await ensureHost(c.id)).toEqual(failed);
    HOST_LIMITS.retryMs = 0;
    expect((await ensureHost(c.id)).ok).toBe(true);
    expect(await fragile(c, "ok")).toBe("ok");
  }, 60_000);

  test("no host is started and no folder is created for a chat that does not exist", async () => {
    process.env.ORCA_HOST = "process";
    process.env.ORCA_SELF = JSON.stringify([process.execPath, MAIN]);
    expect(await ensureHost("c-0000gone")).toEqual(fail("plugin host unavailable: no conversation c-0000gone"));
    expect(existsSync(paths.conversation("c-0000gone"))).toBe(false);
  });

  test("a host from another build is replaced only by a client that started after it, so an older window or worker never stops the host others use", () => {
    const cases: { host: { build: string; started: number }; client: { build: string; started: number }; replaced: boolean }[] = [
      { host: { build: "b1", started: 100 }, client: { build: "b1", started: 900 }, replaced: false },
      { host: { build: "b1", started: 100 }, client: { build: "b2", started: 900 }, replaced: true },
      { host: { build: "b2", started: 900 }, client: { build: "b1", started: 100 }, replaced: false },
      { host: { build: "b0", started: 0 }, client: { build: "b2", started: 900 }, replaced: true },
    ];
    expect(cases.map(c => outdated(c.host, c.client))).toEqual(cases.map(c => c.replaced));
  });
});
