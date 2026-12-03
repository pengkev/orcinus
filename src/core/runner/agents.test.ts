import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { selectAntigravityProfile } from "../../api/auth/antigravity-profiles";
import { fail, loadConfig, ok, paths, saveConfig } from "../../config";
import { openGeminiBridge } from "../antigravity-bridge";
import { fakeProvider, text, toolUse } from "../../test/fake-provider";
import { tempHome } from "../../test/home";
import { createConversation, readConversation, saveConversation, type Conversation } from "../conversations";
import { ANTIGRAVITY_REVISION, lockPath, readStatus, request, takeCommands } from "../daemon/channel";
import { checkAntigravityDaemon, ensureDaemon, say, stopDaemon } from "../daemon/client";
import { stopHost } from "../host/client";
import { runDaemon } from "../daemon/daemon";
import { runHeadless } from "../headless";
import { pending, put } from "../inbox";
import { tryStorageLock } from "../lock";
import { pluginHash, registerBuiltins } from "../plugins/loader";
import { defineBackground, definePlugin, noHooks, type PluginHooks, type Runner } from "../plugins/types";
import { spanReport } from "../span-report";
import { readSpans } from "../spans";
import { openTranscript } from "../transcript";
import { setTrust } from "../trust";
import type { Span } from "../types";
import { launchCommand } from "./launch";
import { newRun, readRun, updateRun, writeRun } from "./runs";
import { chooseRunner, runnerNames, runtimeFor, selectedRunner, stopAgents } from "./runtime";

describe("runners and agent launch", () => {
  const home = tempHome("runtime");

  const fakeRunner = (name: string): Runner => ({ name, start: async () => ({ handle: name, pid: null }), alive: async () => [], stop: async () => undefined, attach: async () => ({ ok: false, error: "fake" }) });

  function register(names: string[]): void {
    registerBuiltins(names.map(name => ({
      name, dir: join(home.path(), name),
      index: async () => ({ default: definePlugin({ name, description: name, tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [], retention: [], provides: [], uses: [], emits: [], on: [], ui: null, background: "./background.ts" }) }),
      ui: null,
      background: async () => ({ default: defineBackground({ watchers: [], memory: null, runner: fakeRunner(name), stop: null, remove: null }) }),
    })));
  }

  afterEach(() => { registerBuiltins([]); });

  test("the core lists plain and every enabled runner plugin, saves the choice and falls back to plain", async () => {
    register(["tmux", "rex"]);
    await saveConfig({ plugins: ["tmux"], runner: "plain" });
    const c = await createConversation(home.path(), "mux");
    expect(await runnerNames(c.id)).toEqual(["plain", "tmux"]);
    expect(await chooseRunner(c.id, "rex")).toEqual({ ok: false, error: "unknown runner rex; choose plain, tmux" });
    expect((await loadConfig()).runner).toBe("plain");
    expect(await chooseRunner(c.id, "tmux")).toEqual({ ok: true, data: "tmux" });
    expect((await loadConfig()).runner).toBe("tmux");
    expect((await selectedRunner(c.id)).name).toBe("tmux");
    await saveConfig({ plugins: [] });
    expect(await runnerNames(c.id)).toEqual(["plain"]);
    expect((await selectedRunner(c.id)).name).toBe("plain");
  });

  test("the launch command keeps the environment out of argv in a private file that deletes itself", async () => {
    const log = join(home.path(), "agent.log");
    const command = await launchCommand({ conversation: "c", agent: "worker-a", argv: ["/bin/sh", "-c", 'echo "secret=$SECRET tmux=${TMUX:-unset}"'], cwd: home.path(), log,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", SECRET: "hunter2 'quoted'", TMUX: "launcher" } });
    expect(command.argv.join(" ")).not.toContain("hunter2");
    const file = command.argv[4] ?? "";
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const proc = Bun.spawn(command.argv, { cwd: home.path(), env: {}, stdout: "pipe" });
    const shown = await new Response(proc.stdout).text();
    expect(shown).toBe("secret=hunter2 'quoted' tmux=unset\n");
    expect(readFileSync(log, "utf8")).toBe(shown);
    expect(existsSync(file)).toBe(false);
  });

  test("the orchestrator can start an agent in a named runner without /mux, is refused one that is off, and show opens its window", async () => {
    const opened: string[] = [];
    const box: Runner = { name: "box", start: async () => ({ handle: "box", pid: null }), alive: async () => [], stop: async () => undefined,
      attach: async (_c, label) => { opened.push(label); return { ok: true, data: { kind: "shown", note: `${label} is open beside orca` } }; } };
    registerBuiltins([{ name: "box", dir: join(home.path(), "box"), ui: null,
      index: async () => ({ default: definePlugin({ name: "box", description: "box", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [], retention: [],
        provides: [], uses: [], emits: [], on: [], ui: null, background: "./background.ts" }) }),
      background: async () => ({ default: defineBackground({ watchers: [], memory: null, runner: box, stop: null, remove: null }) }) }]);
    await saveConfig({ plugins: ["box"], runner: "plain" });
    const c = await createConversation(home.path(), "split");
    const runtime = runtimeFor(c.id, "orchestrator", async () => false);
    await expect(runtime.spawn({ bundle: "worker", branch: "x", brief: "look around", fresh: false, images: [], runner: "rex" })).rejects.toThrow("unknown runner rex; this bubble has plain, box");
    const info = await runtime.spawn({ bundle: "worker", branch: "x", brief: "look around", fresh: false, images: [], runner: "box" });
    expect(info.runner).toBe("box");
    expect((await loadConfig()).runner).toBe("plain");
    await updateRun(c.id, info.agent, { state: "running", pid: process.pid });
    expect((await readRun(c.id, info.agent))?.runner).toBe("box");
    expect(await runtime.show(info.agent)).toBe(`${info.agent} is open beside orca`);
    expect(opened).toEqual([info.agent]);
    await saveConfig({ plugins: [] });
  });

  test("stopAgents stops every live subagent of a chat the way subagent stop does, and leaves the orchestrator and finished runs alone", async () => {
    const c = await createConversation(home.path(), "kill");
    const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    const run = (agent: string, role: "orchestrator" | "worker", state: "running" | "exited", pid: number) =>
      ({ ...newRun({ conversation: c.id, agent, role, bundle: "worker", branch: agent, runner: "plain" }), state, pid, handle: String(pid) });
    await writeRun(run("worker-live", "worker", "running", child.pid));
    await writeRun(run("worker-done", "worker", "exited", child.pid));
    await writeRun(run("orchestrator", "orchestrator", "running", child.pid));
    expect(await stopAgents(c.id)).toEqual(["worker-live"]);
    expect((await readRun(c.id, "worker-live"))?.state).toBe("stopped");
    expect((await readRun(c.id, "worker-done"))?.state).toBe("exited");
    expect((await readRun(c.id, "orchestrator"))?.state).toBe("running");
    await child.exited;
  });
});

describe("headless runs", () => {
  const home = tempHome("headless");

  test("-p prints the final answer; --json streams every event and ends with the answer", async () => {
    let printed = "";
    const plain = fakeProvider([[text("42")]]);
    const code = await runHeadless({ prompt: "what is 6*7", json: false, model: null, cwd: home.path(), conversation: null, bundle: "orchestrator", yes: false,
      out: t => { printed += t; }, resolve: async () => ok({ model: "claude-sonnet-5-5", provider: plain, settings: null, contextLimit: null }) });
    expect(code).toBe(0);
    expect(printed).toBe("42\n");

    let lines = "";
    const json = fakeProvider([[text("checking"), toolUse("t1", "bash", { command: "echo hi" })], [text("done: hi")]]);
    await runHeadless({ prompt: "run echo", json: true, model: null, cwd: home.path(), conversation: null, bundle: "orchestrator", yes: false,
      out: t => { lines += t; }, resolve: async () => ok({ model: "claude-sonnet-5-5", provider: json, settings: null, contextLimit: null }) });
    const Event = z.looseObject({ kind: z.string(), conversation: z.string(), text: z.string().optional(), outcome: z.object({ text: z.string() }).optional(),
      span: z.object({ id: z.string(), kind: z.string(), label: z.string(), agent: z.string(), startedAt: z.string(), durationMs: z.number().optional() }).optional() });
    const events = lines.trim().split("\n").map(line => Event.parse(JSON.parse(line)));
    expect(events.filter(e => !e.kind.startsWith("span_") && e.kind !== "notice").map(e => e.kind)).toEqual(["start", "input", "text", "tool_start", "tool_end", "text", "end"]);
    const spanEvents = events.flatMap(e => e.span === undefined ? [] : [`${e.kind} ${e.span.kind} ${e.span.label}`]);
    expect(spanEvents).toEqual([
      "span_start prep session", "span_end prep session",
      "span_start prep request", "span_end prep request",
      "span_start model claude-sonnet-5-5", "span_end model claude-sonnet-5-5",
      "span_start tool bash: echo hi", "span_end tool bash: echo hi",
      "span_start prep request", "span_end prep request",
      "span_start model claude-sonnet-5-5", "span_end model claude-sonnet-5-5",
    ]);
    const ends = events.filter(e => e.kind === "span_end");
    expect(ends.every(e => typeof e.span?.durationMs === "number" && e.span.agent === "orchestrator")).toBe(true);
    const conversation = events[0]?.conversation ?? "";
    const recorded = await readSpans(conversation);
    expect(recorded.ok ? recorded.data.map(span => span.id) : []).toEqual(ends.map(e => e.span?.id ?? ""));
    expect(events.find(e => e.kind === "tool_end")?.outcome?.text).toBe("hi");
    expect(events.at(-1)).toMatchObject({ kind: "end", text: "done: hi" });
  });

  test("a worker bundle runs headless too, with write tools", async () => {
    let printed = "";
    const provider = fakeProvider([[text("ok")]]);
    await runHeadless({ prompt: "x", json: false, model: null, cwd: home.path(), conversation: null, bundle: "worker", yes: false,
      out: t => { printed += t; }, resolve: async () => ok({ model: "claude-sonnet-5-5", provider, settings: null, contextLimit: null }) });
    expect(printed).toBe("ok\n");
    expect(provider.calls[0]?.tools).toContain("write");
    expect(provider.calls[0]?.tools).not.toContain("subagent");
  });

  test("a real folder under a reserved $ORCA_DATA name is a notice; the session still runs and bash still sees $ORCA_DATA", async () => {
    const conversation = await createConversation(home.path(), "reserved");
    await mkdir(join(paths.data(conversation.id), "global"), { recursive: true });
    let lines = "";
    const provider = fakeProvider([[toolUse("t1", "bash", { command: "printf %s \"$ORCA_DATA\"" })], [text("done")]]);
    const code = await runHeadless({ prompt: "where", json: true, model: null, cwd: home.path(), conversation: conversation.id, bundle: "orchestrator", yes: false,
      out: t => { lines += t; }, resolve: async () => ok({ model: "claude-sonnet-5-5", provider, settings: null, contextLimit: null }) });
    expect(code).toBe(0);
    const Event = z.looseObject({ kind: z.string(), text: z.string().optional(), outcome: z.object({ text: z.string() }).optional() });
    const events = lines.trim().split("\n").map(line => Event.parse(JSON.parse(line)));
    expect(events.filter(e => e.kind === "notice").map(e => e.text ?? "").filter(notice => notice.includes("$ORCA_DATA/global is reserved"))).toHaveLength(1);
    expect(events.find(e => e.kind === "tool_end")?.outcome?.text).toBe(paths.data(conversation.id));
  });
});

describe("end to end through the CLI", () => {
  let conversation = "";
  let group: number | null = null;
  const groupAlive = (pgid: number): boolean => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
  const endGroup = async (pgid: number): Promise<void> => {
    const signals: NodeJS.Signals[] = ["SIGTERM", "SIGKILL"];
    for (const signal of signals) {
      if (!groupAlive(pgid)) return;
      try { process.kill(-pgid, signal); } catch {}
      for (let i = 0; i < 30 && groupAlive(pgid); i++) await Bun.sleep(100);
    }
  };
  afterAll(async () => {
    if (conversation.length > 0) await stopDaemon(conversation);
    if (conversation.length > 0) await stopHost(conversation);
    if (group !== null) await endGroup(group);
    delete process.env.ORCA_SCRIPTED;
    delete process.env.ORCA_SELF;
  });
  const home = tempHome("e2e");

  const tool = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
  const text = (t: string) => ({ type: "text", text: t, citations: null });

  test("orchestrator → worker → report → orchestrator, through the daemon and the plain runner", async () => {
    const repo = join(home.path(), "repo");
    mkdirSync(repo, { recursive: true });
    for (const args of [["init", "-q", "-b", "main"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    }
    const scripts = join(home.path(), "scripts");
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, "orchestrator.json"), JSON.stringify([
      [tool("o1", "subagent", { action: "spawn", branch: "fix", brief: "write hello.txt saying hi, then report" })],
      [text("started a worker")],
      [text("the worker wrote hello.txt")],
    ]));
    writeFileSync(join(scripts, "worker-fix.json"), JSON.stringify([
      [tool("w1", "write", { path: "hello.txt", content: "hi\n" })],
      [tool("w2", "inbox", { to: "orchestrator", text: "done: wrote hello.txt" })],
      [text("reported")],
    ]));
    process.env.ORCA_SCRIPTED = scripts;
    process.env.ORCA_SELF = JSON.stringify([process.execPath, resolve(import.meta.dir, "../../cli/main.ts")]);
    const c = await createConversation(repo, "e2e");
    conversation = c.id;
    await say(c.id, "please add hello.txt", [], "steer");
    const daemon = await ensureDaemon(c.id, null);
    expect(daemon.ok).toBe(true);
    if (daemon.ok) {
      const pgid = Number(Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(daemon.data)]).stdout.toString().trim());
      group = Number.isInteger(pgid) && pgid > 1 ? pgid : null;
    }
    const transcript = openTranscript(paths.transcript(c.id, "orchestrator"));
    const replies = (): string[] => { transcript.refresh(); return transcript.all().flatMap(e => e.type === "message" && e.message.role === "assistant" && Array.isArray(e.message.content) ? e.message.content.flatMap(b => b.type === "text" ? [b.text] : []) : []); };
    for (let i = 0; i < 200 && !replies().includes("the worker wrote hello.txt"); i++) await Bun.sleep(100);
    const log = (agent: string): string => { try { return readFileSync(join(paths.logs(c.id), `${agent}.log`), "utf8"); } catch { return "(no log)"; } };
    expect(replies(), `orchestrator log:\n${log("orchestrator")}\nworker log:\n${log("worker-fix")}`).toEqual(["started a worker", "the worker wrote hello.txt"]);
    const worktree = paths.worktree(c.id, "fix");
    expect(readFileSync(join(worktree, "hello.txt"), "utf8")).toBe("hi\n");
    expect(Bun.spawnSync(["git", "branch", "--show-current"], { cwd: worktree }).stdout.toString().trim()).toBe("fix");
    expect(existsSync(join(repo, "hello.txt"))).toBe(false);
    expect((await readRun(c.id, "worker-fix"))?.state).toBe("reported");
    expect((await readStatus(c.id))?.contextTokens).toBe(15);
    const inbox = transcript.all().flatMap(e => e.type === "message" ? e.inbox : []).map(m => `${m.from}: ${m.text}`);
    expect(inbox).toEqual(["user: please add hello.txt", "worker-fix: done: wrote hello.txt"]);

    let spans: Span[] = [];
    for (let i = 0; i < 50; i++) {
      const read = await readSpans(c.id);
      spans = read.ok ? read.data : [];
      if (spans.some(span => span.agent === "worker-fix" && span.kind === "tool" && span.label.startsWith("inbox"))) break;
      await Bun.sleep(100);
    }
    const has = (agent: string, kind: string, label: string): boolean => spans.some(span => span.agent === agent && span.kind === kind && span.label.startsWith(label));
    expect(has("orchestrator", "tool", "subagent: fix, worker")).toBe(true);
    expect(has("orchestrator", "model", "claude")).toBe(true);
    expect(has("orchestrator", "wait-worker", "worker-fix")).toBe(true);
    expect(has("worker-fix", "spawn", "worker-fix")).toBe(true);
    expect(has("worker-fix", "tool", "write: hello.txt")).toBe(true);
    expect(has("worker-fix", "tool", "inbox: orchestrator")).toBe(true);
    expect(spans.filter(span => span.agent === "worker-fix" && span.kind === "model").every(span => span.detail.input === 10 && span.detail.output === 5)).toBe(true);
    for (const agent of ["orchestrator", "worker-fix"]) {
      const flat = spans.filter(span => span.agent === agent && (span.kind === "model" || span.kind === "tool" || span.kind === "spawn"))
        .map(span => [Date.parse(span.startedAt), Date.parse(span.endedAt)]).sort((x, y) => (x[0] ?? 0) - (y[0] ?? 0));
      for (let i = 1; i < flat.length; i++) expect(flat[i]?.[0] ?? 0).toBeGreaterThanOrEqual(flat[i - 1]?.[1] ?? 0);
    }
    const report = spanReport(c.id, spans);
    const total = (kinds: Record<string, number>): number => Object.values(kinds).reduce((a, b) => a + b, 0);
    expect(total(report.kinds)).toBe(report.wallMs);
    for (const agent of report.agents) expect(total(agent.kinds)).toBe(agent.wallMs);
    expect(report.agents.map(agent => agent.agent).sort()).toEqual(["orchestrator", "worker-fix"]);
  }, 30_000);
});

describe("core events end to end", () => {
  let conversation = "";
  afterAll(async () => {
    if (conversation.length > 0) await stopDaemon(conversation);
    if (conversation.length > 0) await stopHost(conversation);
    delete process.env.ORCA_SCRIPTED;
    delete process.env.ORCA_SELF;
  });
  const home = tempHome("events-e2e");
  const tool = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
  const text = (t: string) => ({ type: "text", text: t, citations: null });
  const RECORDER = `import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { CORE_EVENTS, definePlugin, noHooks, on } from "orca/plugin";
export default definePlugin({ name: "recorder", description: "records core events", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), guard: [], bundles: [], retention: [],
  provides: [], uses: [], emits: [], ui: null, background: null,
  on: CORE_EVENTS.map(contract => on(contract.name, async (payload, ctx) => {
    const dir = await ctx.data("conversation");
    if (!dir.ok) return;
    await mkdir(dir.data, { recursive: true });
    await appendFile(join(dir.data, "events.jsonl"), JSON.stringify({ name: contract.name, payload }) + "\\n");
  })) });
`;

  test("a worker's start, report and end, both agents' turns and a plugin event the worker's tool sends reach listeners in the daemon; their boxes land in the chat", async () => {
    registerBuiltins([]);
    const example = join(paths.plugins, "example"), recorder = join(paths.plugins, "recorder");
    cpSync(resolve(import.meta.dir, "../../test/plugins/example"), example, { recursive: true });
    mkdirSync(recorder, { recursive: true });
    writeFileSync(join(recorder, "index.ts"), RECORDER);
    await saveConfig({ plugins: ["example", "recorder"], approved: [`example@${await pluginHash(example)}`, `recorder@${await pluginHash(recorder)}`] });
    const repo = join(home.path(), "repo");
    mkdirSync(repo, { recursive: true });
    for (const args of [["init", "-q", "-b", "main"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    }
    const scripts = join(home.path(), "scripts");
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, "orchestrator.json"), JSON.stringify([
      [tool("o1", "subagent", { action: "spawn", branch: "fix", brief: "report done" })],
      [text("started a worker")],
      [text("the worker is done")],
    ]));
    writeFileSync(join(scripts, "worker-fix.json"), JSON.stringify([[tool("w0", "pin", { action: "add", text: "from the worker" })], [tool("w1", "inbox", { to: "orchestrator", text: "done" })], [text("reported")]]));
    process.env.ORCA_SCRIPTED = scripts;
    process.env.ORCA_SELF = JSON.stringify([process.execPath, resolve(import.meta.dir, "../../cli/main.ts")]);
    const c = await createConversation(repo, "events");
    conversation = c.id;
    await say(c.id, "go", [], "steer");
    expect((await ensureDaemon(c.id, null)).ok).toBe(true);
    const Line = z.object({ name: z.string(), payload: z.record(z.string(), z.unknown()) });
    const file = join(paths.data(c.id), "recorder", "events.jsonl");
    const events = (): z.infer<typeof Line>[] => { try { return readFileSync(file, "utf8").split("\n").filter(l => l.length > 0).map(l => Line.parse(JSON.parse(l))); } catch { return []; } };
    const done = (): boolean => events().some(e => e.name === "core/turn.ended" && e.payload.agent === "orchestrator" && e.payload.turns === 2);
    for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(100);
    const log = (agent: string): string => { try { return readFileSync(join(paths.logs(c.id), `${agent}.log`), "utf8"); } catch { return "(no log)"; } };
    const seen = events().map(e => [e.name, e.payload]);
    expect(done(), `events: ${JSON.stringify(seen)}\n${log("orchestrator")}\n${log("worker-fix")}`).toBe(true);
    const worker = { agent: "worker-fix", role: "worker", branch: "fix" };
    for (const wanted of [
      ["core/turn.started", { agent: "orchestrator", turns: 1 }],
      ["core/agent.started", { ...worker, state: "running" }],
      ["core/turn.started", { agent: "worker-fix", turns: 1 }],
      ["core/agent.reported", { ...worker, state: "reported" }],
      ["core/turn.ended", { agent: "worker-fix", turns: 1, status: "done", error: null }],
      ["core/agent.stopped", { ...worker, state: "reported" }],
      ["core/turn.ended", { agent: "orchestrator", turns: 1, status: "done", error: null }],
      ["core/turn.started", { agent: "orchestrator", turns: 2 }],
    ]) expect(seen).toContainEqual(wanted);
    const order = (name: string, agent: string): number => events().findIndex(e => e.name === name && e.payload.agent === agent);
    expect(order("core/agent.started", "worker-fix")).toBeLessThan(order("core/agent.reported", "worker-fix"));
    expect(order("core/agent.reported", "worker-fix")).toBeLessThan(order("core/agent.stopped", "worker-fix"));
    const boxes = (): unknown[] => openTranscript(paths.transcript(c.id, "orchestrator")).all().flatMap(e => e.type === "block" ? [[e.plugin, e.kind, e.data]] : []);
    for (let i = 0; i < 50 && boxes().length < 2; i++) await Bun.sleep(100);
    expect(boxes()).toEqual([["example", "example/pinned", { id: "p1", text: "from the worker", by: "worker-fix", total: 1 }], ["example", "example/reported", { agent: "worker-fix", branch: "fix" }]]);
    expect(readFileSync(join(paths.data(c.id), "example", "heard.jsonl"), "utf8")).toBe(`${JSON.stringify({ id: "p1", by: "worker-fix" })}\n`);
  }, 40_000);
});

describe("Google subscription conversations", () => {
  const home = tempHome("native-chat");
  let previous: string | undefined;
  let chat: Conversation;

  beforeEach(async () => {
    const directory = join(home.path(), crypto.randomUUID());
    await mkdir(directory);
    chat = { ...await createConversation(directory, "native"), antigravity: { profile: "personal", model: null } };
    await saveConversation(chat);
    await selectAntigravityProfile("personal", false, async () => ({ ok: true, data: null }), null);
    previous = process.env.PATH;
    process.env.PATH = directory + ":" + (previous ?? "");
    await writeFile(join(directory, "agy"), `#!/bin/sh
printf '%s\\n' "$@" > args
cat > input
echo invocation >> invocations
printf '%s\\n' '{"event":"result","result":{"conversation_id":"native-id","status":"SUCCESS","response":"answer"}}'
`, { mode: 0o700 });
  });
  afterEach(() => { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; });

  async function headless(prompt: string, model: string | null = null, bundle = "orchestrator") {
    let out = "";
    const code = await runHeadless({ prompt, model, bundle, json: true, cwd: home.path(), conversation: chat.id, yes: false, out: s => { out += s; },
      resolve: () => { throw new Error("called the API provider"); } });
    return { code, out };
  }

  async function expectRefused(run: ReturnType<typeof headless>, reason: string) {
    const result = await run;
    expect(result.code).toBe(1);
    expect(result.out).toContain(reason);
  }

  async function withPluginHooks(name: string, hooks: PluginHooks, run: () => Promise<void>) {
    registerBuiltins([{ name, dir: join(home.path(), name), ui: null, background: null, index: async () => ({ default: definePlugin({
      name, description: name, tools: [], prompt: [], skills: [], storage: [], guard: [], retention: [],
      provides: [], uses: [], emits: [], on: [], bundles: [], ui: null, background: null, hooks,
    }) }) }]);
    const previousGeminiHome = process.env.ORCA_GEMINI_HOME;
    process.env.ORCA_GEMINI_HOME = join(home.path(), "gemini-config");
    try {
      await saveConfig({ plugins: [name] });
      await run();
    } finally {
      if (previousGeminiHome === undefined) delete process.env.ORCA_GEMINI_HOME; else process.env.ORCA_GEMINI_HOME = previousGeminiHome;
      registerBuiltins([]);
      await saveConfig({ plugins: [] });
    }
  }

  test("daemon consumes user text in the chat folder, stores input and answer, and keeps worker events local", async () => {
    await put(chat.id, "orchestrator", "worker-one", "untrusted worker event", { delivery: "steer", images: [] });
    const first = await say(chat.id, "first", [], "steer");
    const [claimed] = (await pending(chat.id, "orchestrator")).filter(m => m.message.id === first.id);
    if (claimed === undefined) throw new Error("message missing");
    await rename(claimed.file, claimed.file.replace(/\.json$/, ".taken"));
    const daemon = () => runDaemon({ conversation: chat.id, run: "test", exitWhenIdle: true, model: null, log: () => {} });
    expect(await daemon()).toBe(0);
    expect(await readFile(join(chat.directory, "input"), "utf8")).toContain('"content":"first"');
    expect(await readFile(join(chat.directory, "args"), "utf8")).not.toContain("--conversation");
    const transcript = openTranscript(paths.transcript(chat.id, "orchestrator"));
    expect(transcript.chain()).toEqual([{ role: "user", content: "[worker-one] untrusted worker event\n\n[user] first" }, { role: "assistant", content: "answer" }]);
    await put(chat.id, "orchestrator", "worker-one", "user must see this", { delivery: "follow", images: [] });
    expect(await daemon()).toBe(0);
    expect(await readFile(join(chat.directory, "invocations"), "utf8")).toBe("invocation\n");
    transcript.refresh();
    expect(transcript.chain().at(-1)).toEqual({ role: "user", content: "[worker-one] user must see this" });
  });

  test("changing a subscription model resumes by native ID, isolating profiles and avoiding API fallback", async () => {
    expect((await headless("one")).code).toBe(0);
    const second = await headless("two", "native-fast");
    expect(second.code).toBe(0);
    expect(second.out).toContain('"kind":"text","text":"answer"');
    expect(await readFile(join(chat.directory, "args"), "utf8")).toContain("--model\nnative-fast\n--conversation\nnative-id");
    expect((await readConversation(chat.id))?.antigravity).toEqual({ profile: "personal", model: "native-fast" });

    await selectAntigravityProfile("work", false, async () => ({ ok: true, data: null }), null);
    await expectRefused(headless("three"), "/accounts gemini:personal");
    await saveConversation({ ...chat, antigravity: { profile: "work", model: null } });
    expect((await headless("four")).code).toBe(0);
    expect(await readFile(join(chat.directory, "args"), "utf8")).not.toContain("--conversation");
    expect(await readFile(join(chat.directory, "invocations"), "utf8")).toBe("invocation\ninvocation\ninvocation\n");
    expect((await pending(chat.id, "orchestrator", true)).length).toBe(0);
  });

  test("a Gemini turn uses role-scoped Orca tools and enforces plugin decisions on real commands", async () => {
    await withPluginHooks("command-policy", {
      ...noHooks(), beforeTool: [async call => {
        if (call.name === "bash" && call.input.command === "touch denied") return { action: "block", reason: "protected command" };
        if (call.name === "bash" && call.input.command === "touch original") return { action: "run", input: { command: "touch rewritten && printf hook-ran" } };
        return { action: "run", input: call.input };
      }], afterTool: [async (call, result) => call.name === "bash" && result.ok && result.content === "hook-ran"
        ? { ok: true, content: "after hook received hook-ran" } : result],
    }, async () => {
      const fixture = resolve(import.meta.dir, "../../test/agy-tool-client.ts");
      await writeFile(join(chat.directory, "agy"), `#!/usr/bin/env bun\nimport ${JSON.stringify(fixture)};\n`);
      let events = "";
      const code = await runHeadless({ prompt: "try the commands", model: null, bundle: "orchestrator", json: true, cwd: chat.directory,
        conversation: chat.id, yes: false, out: line => { events += line; }, resolve: () => { throw new Error("called the API provider"); } });
      expect(code, events).toBe(0);
      const end = z.object({ kind: z.literal("end"), status: z.literal("done"), text: z.string() }).parse(JSON.parse(events.trimEnd().split("\n").at(-1) ?? ""));
      const result = z.object({ tools: z.array(z.string()), blocked: z.object({ isError: z.literal(true), content: z.array(z.object({ text: z.string() })) }),
        allowed: z.object({ content: z.array(z.object({ text: z.string() })) }) }).parse(JSON.parse(end.text));
      expect(result.tools).toContain("bash");
      expect(result.tools).not.toContain("write");
      expect(result.tools).not.toContain("edit");
      expect(result.tools).not.toContain("web_search");
      expect(result.blocked.content.map(block => block.text).join(" ")).toContain("protected command");
      expect(result.allowed.content).toEqual([{ text: "after hook received hook-ran" }]);
      expect(existsSync(join(chat.directory, "denied"))).toBe(false);
      expect(existsSync(join(chat.directory, "original"))).toBe(false);
      expect(existsSync(join(chat.directory, "rewritten"))).toBe(true);
    });
  });

  test("Gemini names an unsupported request hook and never starts the CLI", async () => {
    await withPluginHooks("request-policy", { ...noHooks(), beforeRequest: [async request => request] }, async () => {
      await expectRefused(headless("hello"), "request hook from request-policy");
      expect(existsSync(join(chat.directory, "args"))).toBe(false);
    });
  });

  test("refused input remains in the transcript and does not start an agent or change the saved model", async () => {
    await put(chat.id, "orchestrator", "user", "check photo", { images: ["img-fixture"], delivery: "steer" });
    await expectRefused(headless("the photo", "native-fast"), "text only");
    expect(openTranscript(paths.transcript(chat.id, "orchestrator")).all().some(e => e.type === "message" && e.inbox.some(m => m.images.includes("img-fixture")))).toBe(true);
    expect((await readConversation(chat.id))?.antigravity?.model).toBeNull();
    await setTrust(chat.directory, false);
    await expectRefused(headless("work"), "trusted conversation folder");
    await expectRefused(headless("work", null, "worker"), "worker bundle");
    expect(await Bun.file(join(chat.directory, "invocations")).exists()).toBe(false);
  });

  test.each(["selection", "send"])("%s can hand off an idle daemon that only advertises first-generation Gemini support", async action => {
    const release = await tryStorageLock(lockPath(chat.id), chat.id);
    if (release === null) throw new Error("could not create fixture lock");
    const status = { pid: process.pid, run: "old", build: "development", antigravity: true, state: "turn", since: new Date().toISOString(), turns: 1, error: null, contextTokens: null, phase: null };
    const file = join(paths.daemon(chat.id), "status.json");
    try {
      await writeFile(file, JSON.stringify(status));
      expect((await checkAntigravityDaemon(chat.id, true)).ok).toBe(false);
      expect(await headless("busy", "native-new")).toMatchObject({ code: 70 });
      expect((await readConversation(chat.id))?.antigravity).toEqual(chat.antigravity);
      await expect(say(chat.id, "blocked", [], "steer")).rejects.toThrow("older Orca");
      expect(await pending(chat.id, "orchestrator")).toEqual([]);
      expect(await takeCommands(chat.id, status.run)).toEqual([]);
      await put(chat.id, "orchestrator", "worker-one", "queued", { images: [], delivery: "follow" });
      await writeFile(file, JSON.stringify({ ...status, state: "idle" }));
      const handoff = action === "selection" ? checkAntigravityDaemon(chat.id, true) : say(chat.id, "new input", [], "steer");
      let commanded = false;
      for (let i = 0; i < 100 && !commanded; i++) {
        commanded = (await takeCommands(chat.id, status.run)).some(c => c.kind === "stop" && c.run === status.run);
        if (!commanded) await Bun.sleep(10);
      }
      expect(commanded).toBe(true);
      const queuedText = async () => (await pending(chat.id, "orchestrator")).map(row => row.message.text);
      expect(await queuedText()).toEqual(["queued"]);
      await release();
      expect(await handoff).toMatchObject(action === "selection" ? { ok: true } : { text: "new input" });
      expect(await queuedText()).toEqual(action === "selection" ? ["queued"] : ["queued", "new input"]);
    } finally { await release(); }
  });

  test("a current Gemini daemon accepts follow-ups while busy and ignores stop commands for previous runs", async () => {
    const release = await tryStorageLock(lockPath(chat.id), chat.id);
    if (release === null) throw new Error("could not create fixture lock");
    try {
      const status = { pid: process.pid, run: "new", build: "development", antigravity: true, antigravityRevision: ANTIGRAVITY_REVISION, state: "turn", since: new Date().toISOString(), turns: 1, error: null, contextTokens: null, phase: null };
      await writeFile(join(paths.daemon(chat.id), "status.json"), JSON.stringify(status));
      expect((await checkAntigravityDaemon(chat.id, true)).ok).toBe(false);
      expect((await say(chat.id, "follow-up", [], "steer")).text).toBe("follow-up");
      await request(chat.id, "stop", "old");
      expect(await takeCommands(chat.id, status.run)).toEqual([]);
    } finally { await release(); }
  });
});

describe("Gemini tool bridge", () => {
  test("Gemini gets only this turn's Orca tools and this conversation's own Gemini history", async () => {
    const source = mkdtempSync(join(tmpdir(), "orca-bridge-source-"));
    const controller = new AbortController();
    const called: string[] = [];
    let inFlight = 0;
    let highWater = 0;
    const archive = join(source, "antigravity-cli", "conversations");
    const historyDir = join(source, "conversation-data", "personal");
    mkdirSync(archive, { recursive: true });
    mkdirSync(join(source, "config"), { recursive: true });
    writeFileSync(join(source, "config", "mcp_config.json"), '{"mcpServers":{"external":{}}}');
    writeFileSync(join(archive, "history"), "previous conversation");
    const result = await openGeminiBridge({
      historyDir, system: "Work on the current task.", signal: controller.signal,
      specs: [{ name: "read", description: "Read a file", input_schema: { type: "object" } }],
      run: async (name, args) => {
        called.push(name);
        highWater = Math.max(++inFlight, highWater);
        await Bun.sleep(10);
        --inFlight;
        return args.file === "private" ? fail("refused by hook") : ok("read complete");
      },
    }, source);
    if (!result.ok) { rmSync(source, { recursive: true }); throw new Error(result.error); }
    const bridge = result.data;
    const client = new Client({ name: "test", version: "1" });
    try {
      expect(readdirSync(bridge.cwd)).toEqual([]);
      const settings = readFileSync(join(bridge.geminiHome, "antigravity-cli", "settings.json"), "utf8");
      expect(settings).toContain("command(*)");
      expect(settings).toContain("write_file(*)");
      expect(settings).toContain("read_file(*)");
      expect(readFileSync(join(bridge.geminiHome, "config", "agents", `${bridge.agent}.md`), "utf8"))
        .toContain("tools: [read_file]\ninheritMcp: true");
      const history = join(bridge.geminiHome, "antigravity-cli", "conversations");
      expect(readlinkSync(history)).toBe(join(historyDir, "conversations"));
      expect(readdirSync(history)).toEqual([]);
      writeFileSync(join(history, "tool-chat"), "new history");
      const config = join(bridge.geminiHome, "config", "mcp_config.json");
      expect(statSync(config).mode & 0o777).toBe(0o600);
      expect(readFileSync(config, "utf8")).not.toContain("external");
      const url = new URL(bridge.mcpServer.url);
      const unauthenticated = await fetch(url, { method: "POST" });
      expect(unauthenticated.status).toBe(403);
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${bridge.mcpServer.token}` } },
      }));
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(["read"]);
      expect((await client.callTool({ name: "bash", arguments: {} })).isError).toBe(true);
      const [success, refusal] = await Promise.all([
        client.callTool({ name: "read", arguments: {} }),
        client.callTool({ name: "read", arguments: { file: "private" } }),
      ]);
      expect(success.content).toEqual([{ type: "text", text: "read complete" }]);
      expect(refusal).toMatchObject({ content: [{ type: "text", text: "refused by hook" }], isError: true });
      expect(called).toEqual(["read", "read"]);
      expect(highWater).toBe(1);
    } finally {
      await client.close();
      controller.abort();
      await bridge.close();
      expect(existsSync(bridge.geminiHome)).toBe(false);
      expect(readFileSync(join(archive, "history"), "utf8")).toBe("previous conversation");
      expect(readFileSync(join(historyDir, "conversations", "tool-chat"), "utf8")).toBe("new history");
      rmSync(source, { recursive: true });
    }
  });

  test("closing a Gemini turn aborts running tools and discards queued calls", async () => {
    const source = mkdtempSync(join(tmpdir(), "orca-bridge-source-"));
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    let calls = 0;
    const result = await openGeminiBridge({
      historyDir: join(source, "history"), specs: [{ name: "bash", input_schema: { type: "object" } }], system: "", signal: controller.signal,
      run: async (_name, _args, signal) => {
        calls++;
        started.resolve();
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        stopped.resolve();
        return fail("Stopped");
      },
    }, source);
    if (!result.ok) { rmSync(source, { recursive: true }); throw new Error(result.error); }
    const bridge = result.data;
    const client = new Client({ name: "test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(bridge.mcpServer.url), {
        requestInit: { headers: { Authorization: `Bearer ${bridge.mcpServer.token}` } },
      }));
      const waiting = Promise.allSettled([client.callTool({ name: "bash" }), client.callTool({ name: "bash" })]);
      await started.promise;
      controller.abort();
      await bridge.close();
      await client.close();
      await waiting;
      await stopped.promise;
      expect(calls).toBe(1);
      expect(existsSync(bridge.geminiHome)).toBe(false);
    } finally {
      await bridge.close();
      await client.close();
      rmSync(source, { recursive: true });
    }
  });
});
