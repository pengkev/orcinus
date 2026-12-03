import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { main } from "../cli/main";
import { loadConfig, paths, saveConfig, type Result } from "../config";
import { drainEvents } from "../core/events";
import { ensureBubble, readBubble } from "../core/bubbles";
import { COMMANDS, type Run } from "../core/commands";
import { askUser, pendingConfirms } from "../core/confirm";
import { createConversation, markDeleting, readConversation } from "../core/conversations";
import { writeStatus } from "../core/daemon/channel";
import { reloadHost } from "../core/host/client";
import { pending } from "../core/inbox";
import { removeConversation } from "../core/lifecycle";
import { pluginHash } from "../core/plugins/loader";
import { say } from "../core/daemon/client";
import { builtinPlugins, defineBackground, definePlugin, defineUi, noHooks, registerBuiltins, type BuiltinPlugin } from "../core/plugins";
import { openTranscript } from "../core/transcript";
import { setTrust } from "../core/trust";
import { tempHome } from "../test/home";
import { EXAMPLE, runnerPlugin } from "../test/plugins";
import type { NewEntry } from "../core/types";
import { App } from "./app";
import { toolLabel } from "../core/toolview";
import { keyLogRedacted, type Key, type screens, selectionMarks, type Terminal } from "./components";
import { pickHint, pickKey, pickRows, pickStart, type PickState } from "./pick";
import { renderWork } from "./work";

describe("the app", () => {
  const home = tempHome("tui");

  function googleFixture(directory: string) {
    const savedEnv = { PATH: process.env.PATH, SSH_CONNECTION: process.env.SSH_CONNECTION, SSH_TTY: process.env.SSH_TTY };
    const catalog = join(directory, "models");
    const approval = join(directory, "approval");
    writeFileSync(catalog, "test-high\tGemini High");
    writeFileSync(join(directory, "agy"), `#!${process.execPath}
const file = name => Bun.file(import.meta.dir + "/" + name);
if (process.argv[2] === "models") { console.log(await file("models").text()); process.exit(0); }
for await (const line of console) {
  const { id, method } = JSON.parse(line);
  if (method === "authenticate") {
    while (!await file("approval").exists()) await Bun.sleep(10);
  }
  const result = method === "initialize" ? {
    protocolVersion: 1, authMethods: [{ id: "oauth-personal" }], agentCapabilities: { auth: { logout: {} } },
  } : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`, { mode: 0o700 });
    process.env.PATH = directory + ":" + (savedEnv.PATH ?? "");
    delete process.env.SSH_CONNECTION;
    delete process.env.SSH_TTY;
    return { catalog, approval, restore() {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    } };
  }

  function fakeTerminal() {
    const keys: ((key: Key) => void)[] = [];
    const acts: ((action: screens.ScreenAction) => void)[] = [];
    const handed: string[][] = [];
    const state: { screen: screens.Screen | null } = { screen: null };
    const terminal: Terminal = { cols: 100, rows: 30, write() {}, onKey: cb => { keys.push(cb); }, onResize() {}, open() {}, close() {}, eraseOnExit() {},
      show: screen => { state.screen = screen; }, scroll() {}, onAction: cb => { acts.push(cb); }, selection: () => "", signal: () => true, answersStatus: () => false, handOver: async argv => { handed.push(argv); return 0; } };
    const press = async (...list: Key[]): Promise<void> => { for (const key of list) { for (const cb of keys) cb(key); await Bun.sleep(20); } };
    const type = async (text: string): Promise<void> => { await press(...[...text].map(ch => ({ name: "char", text: ch }))); };
    const text = (): string => {
      const s = state.screen;
      if (s === null) return "";
      const plain = (rows: string[]): string => Bun.stripANSI(rows.join("\n"));
      return s.kind === "page" ? plain(s.rows) : plain([...s.items.flatMap(i => i.kind === "fold" ? [i.title, ...i.rows] : i.rows), ...s.tail, ...s.footer]);
    };
    const shows = async (wanted: string, ms = 1000): Promise<string> => {
      for (let waited = 0; waited < ms && !text().includes(wanted); waited += 20) await Bun.sleep(20);
      return text();
    };
    const dismiss = async (): Promise<void> => { if ((await shows("bubble for this chat", 300)).includes("bubble for this chat")) await press({ name: "escape" }); };
    const act = async (action: screens.ScreenAction): Promise<void> => { for (const cb of acts) cb(action); await Bun.sleep(20); };
    const header = (): string => state.screen?.kind === "chat" ? state.screen.header?.account ?? "" : "";
    const command = (line: string) => press({ name: "paste", text: line }, { name: "enter" });
    return { terminal, press, type, text, shows, act, dismiss, header, command, screen: (): screens.Screen | null => state.screen };
  }

  async function app(dir: string) {
    const t = fakeTerminal();
    const started: string[] = [];
    const stopped: string[] = [];
    const exits: number[] = [];
    const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, ensureDaemon: async c => { started.push(c); return { ok: true, data: 0 }; }, clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {},
      stopAgents: async c => { stopped.push(c); return []; }, exit: code => { exits.push(code); } });
    await a.start();
    await t.dismiss();
    return { ...t, app: a, started, stopped, exits };
  }

  const said = (text: string): NewEntry => ({ type: "message", inbox: [], message: { role: "assistant", content: text } });
  const reported = (from: string, text: string): NewEntry => ({ type: "replies", messages: [{ from, text }] });

  function writeHistory(conversation: string, entries: NewEntry[]): void {
    const file = paths.transcript(conversation, "orchestrator");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, entries.map((entry, i) => JSON.stringify({ ...entry, uuid: `e-${i}`, parent: i === 0 ? null : `e-${i - 1}`, ts: new Date(i).toISOString() })).join("\n") + "\n");
  }

  const shownItems = (screen: screens.Screen | null): screens.ScreenItem[] => screen?.kind === "chat" ? screen.items : [];
  const itemLines = (list: screens.ScreenItem[]): string[] => list.map(item => Bun.stripANSI(item.kind === "fold" ? item.title : item.rows.join(" ")).trim());

  describe("tui", () => {
    test("Enter sends input to the orchestrator, shown at once in the chat while nothing runs; Tab queues it for after the work; Esc takes the newest back", async () => {
      await setTrust(home.path(), false);
      const t = await app(home.path());
      await t.type("hello");
      await t.press({ name: "enter" });
      await t.type("later");
      await t.press({ name: "tab" });
      const id = t.app.conversationId();
      const queued = (await pending(id, "orchestrator")).map(i => `${i.message.delivery}:${i.message.text}`);
      expect(queued).toEqual(["steer:hello", "steer:later"]);
      expect(t.started.length).toBeGreaterThan(0);
      await t.app.poll();
      expect(t.text()).not.toContain("queued");
      const screen = t.screen();
      expect(screen?.kind === "chat" ? screen.items.filter(item => item.kind === "user").map(item => item.rows.join(" ")) : []).toEqual(["hello", "later"]);
      await t.press({ name: "escape" });
      expect((await pending(id, "orchestrator")).map(i => i.message.text)).toEqual(["hello"]);
      expect(t.text()).toContain("› later");
      t.app.stop();
    });

    test("when the daemon's plugin set changes (orca reload after a plugin update), the open TUI reloads that plugin's commands and tabs by itself", async () => {
      registerBuiltins([]);
      const dir = join(paths.plugins, "glow");
      const install = async (version: string): Promise<string> => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "index.ts"), `import { definePlugin, noHooks } from "orca/plugin";
export default definePlugin({ name: "glow", description: "glow", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [],
  retention: [], provides: [], uses: [], emits: [], on: [], ui: "./ui.ts", background: null });
`);
        writeFileSync(join(dir, "ui.ts"), `import { defineUi } from "orca/plugin";
export default defineUi({ tabs: [], counts: [], toolLines: {}, folds: {}, commands: [{ name: "glow", description: "glow", run: async (_args, host) => { host.note("glow ${version}"); } }] });
`);
        const hash = await pluginHash(dir);
        await saveConfig({ plugins: ["glow"], approved: [`glow@${hash}`] });
        return hash;
      };
      const folder = mkdtempSync(join(tmpdir(), "orca-tui-reload-"));
      const first = await install("v1");
      const t = await app(folder);
      const id = t.app.conversationId();
      const status = { pid: process.pid, run: "r1", build: "test", antigravity: true, antigravityRevision: 2, state: "idle" as const, since: new Date().toISOString(), turns: 0, error: null, contextTokens: null, phase: null };
      await writeStatus(id, { ...status, plugins: { glow: first } });
      await t.app.poll();
      await t.type("/glow");
      await t.press({ name: "enter" });
      expect(await t.shows("glow v1")).toContain("glow v1");
      const second = await install("v2");
      expect((await reloadHost(id)).ok).toBe(true);
      await writeStatus(id, { ...status, run: "r2", plugins: { glow: second } });
      await t.app.poll();
      expect(await t.shows("plugins reloaded")).toContain("plugins reloaded");
      await t.type("/glow");
      await t.press({ name: "enter" });
      expect(await t.shows("glow v2")).toContain("glow v2");
      t.app.stop();
      await saveConfig({ plugins: [], approved: [] });
    });

    test("a new folder opens without a trust question; a plugin tab, its count and its command work", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-folder-"));
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, ensureDaemon: async () => ({ ok: true, data: 0 }), clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {} });
      await a.start();
      await t.dismiss();
      expect(t.text()).not.toContain("Trust ");
      await t.type("/pin buy milk");
      await t.press({ name: "enter" });
      await a.refresh();
      expect(t.text()).toContain("1 pin");
      await t.press({ name: "a", ctrl: true });
      expect(t.text()).toContain("[Agents]");
      await t.press({ name: "tab" });
      expect(t.text()).toContain("[Pins]");
      expect(t.text()).toContain("buy milk");
      a.stop();
    });

    test("a plugin.json plugin: /<plugin> <command> asks its own dialog, its status count and tab show the result, and its tool line comes from its label template", async () => {
      registerBuiltins([]);
      const dest = join(paths.plugins, "example-host");
      mkdirSync(paths.plugins, { recursive: true });
      cpSync(join(import.meta.dir, "../test/plugins/example-host"), dest, { recursive: true });
      await saveConfig({ plugins: ["example-host"], approved: [`example-host@${await pluginHash(dest)}`] });
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-manifest-")));
      await t.type("/example-host add");
      await t.press({ name: "enter" });
      expect(await t.shows("note")).toContain("note");
      await t.type("buy milk");
      await t.press({ name: "enter" });
      expect(await t.shows("noted n1")).toContain("noted n1");
      await t.app.refresh();
      expect(t.text()).toContain("1 note");
      await t.press({ name: "a", ctrl: true });
      await t.press({ name: "tab" });
      expect(await t.shows("[Notes]")).toContain("buy milk");
      expect(toolLabel("note", { action: "add", text: "buy milk" })).toBe("note(add: buy milk)");
      expect(toolLabel("note", { action: "list" })).toBe("note(list)");
      t.app.stop();
      await saveConfig({ plugins: [], approved: [] });
    });

    test("a plugin tab action shows a block in the chat: it wakes the daemon, which appends it, and the chat draws it boxed", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-block-"));
      const t = fakeTerminal();
      const started: string[] = [];
      const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, ensureDaemon: async c => { started.push(c); return { ok: true, data: 0 }; }, clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {} });
      await a.start();
      await t.dismiss();
      await t.type("/pin buy milk");
      await t.press({ name: "enter" });
      await t.press({ name: "a", ctrl: true });
      await t.press({ name: "tab" });
      expect(await t.shows("buy milk")).toContain("[Pins]");
      const before = started.length;
      await t.press({ name: "char", text: "c" });
      expect(await t.shows("p1 shown in the chat")).toContain("p1 shown in the chat");
      expect(started.length).toBeGreaterThan(before);
      await drainEvents(a.conversationId(), openTranscript(paths.transcript(a.conversationId(), "orchestrator")));
      await t.press({ name: "escape" });
      await a.poll();
      const screen = t.screen();
      const blocks = screen?.kind === "chat" ? screen.items.flatMap(i => i.kind === "block" ? [[i.title, ...i.rows.map(r => Bun.stripANSI(r))]] : []) : [];
      expect(blocks).toEqual([["from plugin example · shown by the user", "◆ p1  buy milk", "by user · 1 pin in this conversation"]]);
      a.stop();
      registerBuiltins([]);
    });

    test("/effort and /fast open v1's menus: the current choice marked and selected, Enter saves it for the chat and the header shows it", async () => {
      await saveConfig({ model: "claude-opus-5-5" });
      const t = await app(home.path());
      await t.type("/effort");
      await t.press({ name: "enter" });
      const menu = await t.shows("effort for claude-opus-5-5");
      expect(menu).toContain("↑↓ enter   esc cancels");
      expect(menu).toMatch(/❯ ● default/);
      await t.press({ name: "down" }, { name: "down" }, { name: "enter" });
      await t.shows("effort for claude-opus-5-5: medium");
      const account = (): string => { const s = t.screen(); return s !== null && s.kind === "chat" ? s.header?.account ?? "" : ""; };
      expect(account()).toContain("claude-opus-5-5 · medium");
      const id = t.app["conversation"].id;
      expect((await readConversation(id))?.effort).toBe("medium");
      await t.type("/effort");
      await t.press({ name: "enter" });
      expect(await t.shows("❯ ● medium")).toContain("❯ ● medium");
      await t.press({ name: "escape" });
      await t.type("/fast");
      await t.press({ name: "enter" });
      expect(await t.shows("❯ ● off")).toContain("fast mode for claude-opus-5-5");
      await t.press({ name: "down" }, { name: "enter" });
      await t.shows("fast for claude-opus-5-5: on");
      expect(account()).toContain("claude-opus-5-5 · medium · fast");
      expect((await readConversation(id))?.fast).toBe(true);
      await t.type("/effort turbo");
      await t.press({ name: "enter" });
      expect(await t.shows("unsupported")).toContain("effort turbo is unsupported for claude-opus-5-5");
      await saveConfig({ model: "claude-sonnet-5-5" });
    });

    test("/login offers the providers and waits for the browser sign-in, Esc cancels it; with no accounts /accounts says so", async () => {
      const t = await app(home.path());
      await t.type("/login");
      await t.press({ name: "enter" });
      const choices = await t.shows("sign in   (/login");
      expect(choices).toMatch(/❯ anthropic/);
      expect(choices).toContain("openai");
      expect(choices).toContain("gemini");
      await t.press({ name: "enter" });
      expect(await t.shows("Account name for anthropic")).toContain("Account name for anthropic");
      await t.press({ name: "paste", text: "work" }, { name: "enter" });
      const waiting = await t.shows("waiting for login");
      expect(waiting).toContain("http://localhost:53692/login/");
      expect(waiting).toContain("esc cancels");
      await t.press({ name: "escape" });
      expect(await t.shows("login cancelled")).not.toContain("waiting for login");
      await t.type("/login unknown");
      await t.press({ name: "enter" });
      expect(await t.shows("/login: usage: login")).toContain("/login: usage: login");
      await t.type("/accounts");
      await t.press({ name: "enter" });
      expect(await t.shows("no accounts")).toContain("/accounts: no accounts; login signs in");
    });

    test("an API key is typed into a hidden field that the screen and the key log never show", async () => {
      const log = join(mkdtempSync(join(home.path(), "keylog-")), "keys.log");
      const before = process.env.ORCA_KEYLOG;
      process.env.ORCA_KEYLOG = log;
      const sent: string[] = [];
      const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
          sent.push(`${request.url} ${request.headers.get("authorization") ?? ""}`);
          return Response.json({}, { status: 401 });
        }, { preconnect: fetch.preconnect },
      ));
      try {
        const t = await app(home.path());
        await t.command("/login openrouter work --key");
        expect(await t.shows("API key for openrouter:work")).toContain("API key for openrouter:work");
        expect(keyLogRedacted()).toBe(true);
        await t.type("sk-or-typed");
        await t.press({ name: "paste", text: "-pasted" });
        const hidden = await t.shows("•".repeat(18));
        expect(hidden).toContain("•".repeat(18));
        expect(hidden).not.toContain("sk-or-typed");
        expect(hidden).not.toContain("pasted");
        await t.press({ name: "enter" });
        expect(await t.shows("rejected")).toContain("/login: OpenRouter rejected this API key; nothing was saved.");
        expect(keyLogRedacted()).toBe(false);
        expect(sent).toEqual(["https://openrouter.ai/api/v1/key Bearer sk-or-typed-pasted"]);
        const logged = readFileSync(log, "utf8");
        expect(logged).toContain("modal=input");
        expect(logged).not.toContain("sk-or");
        expect(logged).not.toContain("pasted");
        t.app.stop();
      } finally {
        mock.mockRestore();
        if (before === undefined) delete process.env.ORCA_KEYLOG; else process.env.ORCA_KEYLOG = before;
      }
    });

    test("logging in to OpenRouter switches the chat to an OpenRouter model and the header to openrouter:<name>", async () => {
      const directory = mkdtempSync(join(home.path(), "openrouter-ui-"));
      const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
          if (request.url === "https://openrouter.ai/api/v1/key") return Response.json({ data: {} });
          if (request.url.startsWith("https://openrouter.ai/api/v1/models")) return Response.json({ data: [
            { id: "acme/fresh:free", supported_parameters: ["tools"] },
            { id: "anthropic/claude-sonnet-4.5", context_length: 200000, supported_parameters: ["tools"] },
          ] });
          return new Response("unexpected", { status: 500 });
        }, { preconnect: fetch.preconnect },
      ));
      try {
        const t = await app(directory);
        expect(t.header()).toContain("anthropic:default · claude-sonnet-5-5");
        await t.command("/login openrouter work --key");
        expect(await t.shows("API key for openrouter:work")).toContain("API key for openrouter:work");
        await t.press({ name: "paste", text: "sk-or-ui" }, { name: "enter" });
        expect((await t.shows("the model changed")).replace(/\s+/g, " ")).toContain("using openrouter:work; the model changed from claude-sonnet-5-5 to anthropic/claude-sonnet-4.5");
        expect(t.header()).toContain("openrouter:work · anthropic/claude-sonnet-4.5");
        t.app.stop();
      } finally {
        mock.mockRestore();
        rmSync(join(paths.runtime, "auth", "api-keys", "openrouter"), { recursive: true, force: true });
        await saveConfig({ openrouterAccount: "" });
      }
    });

    test("Google sign-in updates the header after confirmation and restores the model across restarts", async () => {
      const directory = mkdtempSync(join(home.path(), "google-ui-"));
      const google = googleFixture(directory);
      let t = await app(directory);
      try {
        for (const invalid of ["/login gemini", "/login google work"]) {
          await t.command(invalid);
          expect(await t.shows("/login: usage: login")).toContain("<name>");
        }
        await t.command("/login gemini work");
        expect(await t.shows("Waiting for Google sign-in")).toContain("esc cancels");
        expect(t.header()).not.toContain("gemini:work");
        await t.press({ name: "escape" });
        expect(await t.shows("cancelled")).toContain("cancelled");

        await t.command("/login gemini work");
        writeFileSync(google.approval, "");
        expect(await t.shows("signed in to Google")).toContain("gemini:work");
        expect(t.header()).toContain("gemini:work · Gemini default");
        await t.command("/model");
        expect(await t.shows("Gemini High")).toContain("❯ ● Gemini default");
        await t.press({ name: "down" }, { name: "enter" });
        expect(await t.shows("model test-high")).toContain("model test-high");

        t.app.stop();
        t = await app(directory);
        expect(t.header()).toContain("gemini:work · test-high");
        await t.command("/accounts gemini:work");
        expect(await t.shows("using gemini:work")).toContain("using gemini:work");
        t.terminal.handOver = async (argv, cwd) => {
          expect(argv.slice(1)).toEqual(["--model", "test-high"]);
          expect(realpathSync(cwd)).toBe(realpathSync(directory));
          return 0;
        };
        await t.command("/gemini");
        expect(await t.shows("back from Gemini")).toContain("back from Gemini");
        await t.command("/accounts");
        expect(await t.shows("gemini:work")).toMatch(/❯ ● gemini:work/);
        writeFileSync(google.catalog, "new-model\tNew Model");
        await t.press({ name: "enter" });
        expect(await t.shows("Switched to Gemini default")).toContain("test-high");
        expect(t.header()).toContain("gemini:work · Gemini default");

        await t.command("/logout gemini work");
        expect(await t.shows("signed out")).toContain("gemini:work");
        expect(t.header()).toContain("(signed out)");
      } finally {
        t.app.stop();
        google.restore();
      }
    });

    test("every runnable slash command and its orca CLI command call the same table entry with the same arguments", async () => {
      const t = await app(home.path());
      const id = t.app.conversationId();
      const calls: string[] = [];
      const saved = new Map<string, Run | null>(COMMANDS.map(c => [c.name, c.run]));
      for (const c of COMMANDS) if (c.run !== null) c.run = async (args, ctx) => { calls.push(`${c.name} ${args.join(",")} ${(await ctx.conversation()).ok ? "chat" : "none"}`); return { ok: true, data: `ran ${c.name}` }; };
      const write = process.stdout.write.bind(process.stdout);
      try {
        for (const c of COMMANDS.filter(x => x.run !== null && x.name !== "kill")) {
          process.stdout.write = (): boolean => true;
          const args = c.args.length > 0 ? ["arg"] : [];
          try { expect(await main([c.name, ...args, "--conversation", id])).toBe(0); } finally { process.stdout.write = write; }
          await t.type(["/" + c.name, ...args].join(" "));
          await t.press({ name: "enter" });
          await t.shows(`ran ${c.name}`);
        }
        process.stdout.write = (): boolean => true;
        try { expect(await main(["kill", "--conversation", id])).toBe(0); } finally { process.stdout.write = write; }
        await t.type("/kill");
        await t.press({ name: "enter" });
        await Bun.sleep(100);
      } finally { for (const c of COMMANDS) c.run = saved.get(c.name) ?? null; }
      const runnable = COMMANDS.filter(c => c.run !== null && c.name !== "kill").map(c => `${c.name} ${c.args.length > 0 ? "arg" : ""} chat`);
      expect(calls).toEqual([...runnable.flatMap(call => [call, call]), "kill  chat", "kill  chat"]);
      expect(t.app["quitting"]).toBe(true);
    });

    test("Ctrl+C runs the shared stop and keeps the app; a second Ctrl+C within the window runs kill and quits; after it, the next counts as a first", async () => {
      const t = await app(home.path());
      const calls: string[] = [];
      const saved = new Map<string, Run | null>(COMMANDS.map(c => [c.name, c.run]));
      for (const c of COMMANDS) if (c.name === "stop" || c.name === "kill") c.run = async () => { calls.push(c.name); return { ok: true, data: c.name === "stop" ? "nothing is running" : "stopped" }; };
      try {
        await t.press({ name: "c", ctrl: true });
        expect(await t.shows("Ctrl+C again")).toContain("nothing is running · Ctrl+C");
        expect(t.app["quitting"]).toBe(false);
        t.app["lastCtrlC"] = Number.NEGATIVE_INFINITY;
        await t.press({ name: "c", ctrl: true });
        expect(t.app["quitting"]).toBe(false);
        await t.press({ name: "c", ctrl: true });
        await Bun.sleep(100);
      } finally { for (const c of COMMANDS) c.run = saved.get(c.name) ?? null; }
      expect(calls).toEqual(["stop", "stop", "kill"]);
      expect(t.app["quitting"]).toBe(true);
      expect(t.exits).toEqual([0]);
    });

    test("a command that takes no arguments runs only alone in the composer; with more it keeps the draft and says so, in the TUI and the CLI", async () => {
      const t = await app(home.path());
      const id = t.app.conversationId();
      const calls: string[] = [];
      const saved = new Map<string, Run | null>(COMMANDS.map(c => [c.name, c.run]));
      for (const c of COMMANDS) if (c.run !== null) c.run = async args => { calls.push(`${c.name} ${args.join(",")}`); return { ok: true, data: `ran ${c.name}` }; };
      const cases: { typed: string; ran: string | null }[] = [
        { typed: "/kill sdfsdfsdff", ran: null },
        { typed: "/stop now", ran: null },
        { typed: "/clear-chat please", ran: null },
        { typed: "/close later", ran: null },
        { typed: "/help me", ran: null },
        { typed: "/stop", ran: "stop " },
        { typed: "/rename new name", ran: "rename new,name" },
      ];
      try {
        for (const { typed, ran } of cases) {
          calls.length = 0;
          await t.type(typed);
          await t.press({ name: "enter" });
          await Bun.sleep(50);
          expect(calls).toEqual(ran === null ? [] : [ran]);
          expect(t.app["composer"].text).toBe(ran === null ? typed : "");
          if (ran === null) expect(t.text()).toContain(`${typed.split(" ")[0] ?? ""} takes no arguments`);
          t.app["input"].setValue("");
        }
        expect(t.app["quitting"]).toBe(false);
        const err = process.stderr.write.bind(process.stderr);
        process.stderr.write = (): boolean => true;
        try { expect(await main(["kill", "extra", "--conversation", id])).toBe(2); } finally { process.stderr.write = err; }
        expect(calls).toEqual([]);
      } finally { for (const c of COMMANDS) c.run = saved.get(c.name) ?? null; }
    });

    test("orca clear-chat clears the view of a running TUI; a TUI opened later shows the chat again", async () => {
      const t = await app(home.path());
      const id = t.app.conversationId();
      await t.app["transcript"].append({ type: "message", inbox: [], message: { role: "assistant", content: "before the clear" } });
      t.app["lastSlow"] = Number.NEGATIVE_INFINITY;
      await t.app.poll();
      expect(await t.shows("before the clear")).toContain("before the clear");
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (): boolean => true;
      try { expect(await main(["clear-chat", "--conversation", id])).toBe(0); } finally { process.stdout.write = write; }
      t.app["lastSlow"] = Number.NEGATIVE_INFINITY;
      await t.app.poll();
      await t.app.poll();
      expect(t.text()).not.toContain("before the clear");
      t.app.stop();
      await Bun.sleep(5);
      const later = await app(home.path());
      expect(await later.shows("before the clear")).toContain("before the clear");
      later.app.stop();
    });

    test("a model, effort or fast change made through the CLI shows in a running TUI's header on its next poll", async () => {
      await saveConfig({ model: "claude-opus-5-5" });
      const t = await app(home.path());
      const id = t.app.conversationId();
      const header = (): string => { const s = t.screen(); return s !== null && s.kind === "chat" ? s.header?.account ?? "" : ""; };
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (): boolean => true;
      try {
        expect(await main(["effort", "high", "--conversation", id])).toBe(0);
        expect(await main(["fast", "on", "--conversation", id])).toBe(0);
      } finally { process.stdout.write = write; }
      t.app["lastSlow"] = Number.NEGATIVE_INFINITY;
      await t.app.poll();
      expect(header()).toContain("claude-opus-5-5 · high · fast");
      expect(t.app["conversation"].effort).toBe("high");
      await saveConfig({ model: "claude-sonnet-5-5" });
      t.app.stop();
    });

    test("/mux is a core command: it offers plain and the enabled runner plugins and saves runner", async () => {
      registerBuiltins([runnerPlugin("tmux")]);
      await saveConfig({ plugins: ["tmux"], runner: "plain" });
      const t = await app(home.path());
      await t.type("/mux rex");
      await t.press({ name: "enter" });
      expect(await t.shows("unknown runner rex")).toContain("unknown runner rex; choose plain, tmux");
      await t.type("/mux tmux");
      await t.press({ name: "enter" });
      expect((await loadConfig()).runner).toBe("tmux");
      expect(await t.shows("new agents start in tmux")).toContain("new agents start in tmux");
      await t.type("/mux");
      await t.press({ name: "enter" });
      const menu = await t.shows("runner for new agents");
      expect(menu).toMatch(/❯ ● tmux/);
      expect(menu).toContain("  plain");
      await t.press({ name: "escape" });
      await saveConfig({ plugins: [], runner: "plain" });
      t.app.stop();
    });

    test("a plugin hook's question is shown and answered from the TUI", async () => {
      const t = await app(home.path());
      const id = t.app.conversationId();
      const answer = askUser(id, "worker-x", "deploy to staging?", new AbortController().signal, 5000);
      await Bun.sleep(50);
      await t.app.poll();
      expect(t.text()).toContain("worker-x asks: deploy to staging?");
      await t.press({ name: "char", text: "y" });
      expect(await answer).toBe(true);
      expect(await pendingConfirms(id)).toEqual([]);
      t.app.stop();
    });

    test("Up/Down recall earlier input (messages and commands) only from an empty composer; over typed text they only move the cursor", async () => {
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-history-")));
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      const composer = (): string => t.text().split("\n").filter(line => line.includes("› ")).join("\n");
      await t.type("one");
      await t.press({ name: "enter" });
      await t.type("/nope");
      await t.press({ name: "enter" });
      await t.press({ name: "up" });
      expect(composer()).toContain("› /nope");
      await t.press({ name: "up" });
      expect(composer()).toContain("› one");
      await t.press({ name: "down" });
      expect(composer()).toContain("› /nope");
      await t.press({ name: "down" });
      expect(composer()).not.toContain("/nope");
      expect(composer()).not.toContain("one");
      await t.type("draft");
      await t.press({ name: "up" });
      expect(composer()).toContain("› draft");
      await t.press({ name: "char", text: "!" });
      expect(composer()).toContain("› !draft");
      await t.press({ name: "end" }, { name: "enter", shift: true }, { name: "char", text: "x" }, { name: "up" }, { name: "char", text: "?" });
      expect(composer()).toContain("› !?draft");
      await t.press({ name: "down" }, { name: "down" });
      expect(composer()).not.toContain("/nope");
      t.app.stop();
    });

    test("Shift+Enter (or Alt+Enter) adds a new line in the composer instead of sending", async () => {
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-newline-")));
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      const id = t.app.conversationId();
      await t.type("first");
      await t.press({ name: "enter", shift: true });
      await t.type("second");
      await t.press({ name: "enter", alt: true });
      await t.type("third");
      expect(await pending(id, "orchestrator")).toEqual([]);
      await t.press({ name: "enter" });
      expect((await pending(id, "orchestrator")).map(i => i.message.text)).toEqual(["first\nsecond\nthird"]);
      t.app.stop();
    });

    test("a tab action's pick shows every option on the work page with the selection highlighted; j moves it, Enter sends it, a digit picks at once, Esc cancels", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-pick-")));
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      await t.type("/pin first");
      await t.press({ name: "enter" });
      await t.press({ name: "a", ctrl: true }, { name: "tab" });
      expect(await t.shows("[Pins]")).toContain("first");
      await t.press({ name: "char", text: "b" });
      const shown = await t.shows("who pinned p1?");
      expect(shown).toContain("❯ 1 ● user");
      expect(shown).toContain("  2   agent");
      expect(shown).toContain("1-2 picks   esc cancels");
      const screen = t.screen();
      expect(screen?.kind === "page" ? screen.rows.filter(r => r.includes(selectionMarks().on)).map(r => Bun.stripANSI(r)) : []).toEqual(["❯ 1 ● user"]);
      await t.press({ name: "char", text: "j" });
      expect(await t.shows("❯ 2   agent")).toContain("  1 ● user");
      await t.press({ name: "enter" });
      expect(await t.shows("p1 pinned by agent")).not.toContain("who pinned p1?");
      await t.press({ name: "char", text: "b" });
      expect(await t.shows("❯ 2 ● agent")).toContain("who pinned p1?");
      await t.press({ name: "escape" });
      expect(t.text()).not.toContain("who pinned p1?");
      await t.press({ name: "char", text: "b" });
      await t.shows("who pinned p1?");
      await t.press({ name: "char", text: "1" });
      expect(await t.shows("p1 pinned by user")).toContain("user");
      await saveConfig({ plugins: [] });
      t.app.stop();
    });

    test("a plugin tab archives with a (rows move under a closed Archived heading), Enter opens it, u restores, A archives all after y", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-archive-")));
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      for (const text of ["/pin first", "/pin second"]) { await t.type(text); await t.press({ name: "enter" }); }
      await t.press({ name: "a", ctrl: true }, { name: "tab" });
      expect(await t.shows("[Pins]")).toContain("second");
      await t.press({ name: "char", text: "a" });
      expect(await t.shows("Archived (1)")).toContain("▸ Archived (1)");
      expect(t.text()).toContain("archived first");
      expect(t.text().split("\n").filter(line => line.includes("first") && !line.includes("archived first") && !line.startsWith("──"))).toEqual([]);
      await t.press({ name: "down" }, { name: "enter" });
      expect(await t.shows("▾ Archived (1)")).toContain("▾ Archived (1)");
      await t.press({ name: "down" }, { name: "char", text: "u" });
      expect(await t.shows("restored first")).not.toContain("Archived (");
      await t.press({ name: "char", text: "A" });
      expect(t.text()).toContain("archive all 2 on this tab?");
      await t.press({ name: "char", text: "y" });
      expect(await t.shows("Archived (2)")).toContain("▾ Archived (2)");
      await saveConfig({ plugins: [] });
      t.app.stop();
    });

    test("a finished selection is copied to the clipboard and a clicked link opens in the browser; only web and mail links open", async () => {
      const copied: string[] = [], opened: string[] = [];
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: mkdtempSync(join(tmpdir(), "orca-tui-copy-")), now: () => 0, ensureDaemon: async () => ({ ok: true, data: 0 }),
        clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async text => { copied.push(text); return { ok: true, data: null }; },
        pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async url => { opened.push(url); return { ok: true, data: null }; }, open: async () => {}, stopAgents: async () => [], exit: () => {} });
      await a.start();
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      await t.act({ kind: "copy", text: "hello there" });
      expect(copied).toEqual(["hello there"]);
      expect(await t.shows("copied 11 characters")).toContain("copied 11 characters");
      await t.act({ kind: "link", url: "https://github.com/wabarurse/orca/pull/1" });
      expect(opened).toEqual(["https://github.com/wabarurse/orca/pull/1"]);
      await t.act({ kind: "link", url: "file:///etc/passwd" });
      expect(opened.length).toBe(1);
      expect(await t.shows("not opened")).toContain("not opened: file:///etc/passwd");
      a.stop();
    });

    test("a new chat offers New bubble (created at once, named after the folder, shown in the top bar), this folder's bubbles, and No bubble (which memory cannot undo)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-newbubble-"));
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, ensureDaemon: async () => ({ ok: true, data: 0 }), clipboard: async () => ({ ok: false, error: "clipboard is empty." }),
        copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {} });
      await a.start();
      expect(await t.shows("bubble for this chat")).toContain("No bubble (no shared memory)");
      await t.press({ name: "enter" });
      expect(t.text()).toContain(`name the new bubble: ${basename(dir)}`);
      await t.press({ name: "enter" });
      await Bun.sleep(50);
      const first = await readConversation(a.conversationId());
      const made = first === null || first.bubble === null ? null : await readBubble(first.bubble);
      expect(made?.name).toBe(basename(dir));
      expect(made?.directory).toBe(dir);
      await a.refresh();
      const header = (): string => { const screen = t.screen(); return screen?.kind === "chat" && screen.header !== null ? screen.header.bubble ?? "" : ""; };
      expect(header()).toBe(`bubble ${basename(dir)}`);

      await t.press({ name: "n", ctrl: true });
      expect(await t.shows("bubble for the new chat")).toContain(basename(dir));
      await t.press({ name: "down" }, { name: "down" }, { name: "enter" });
      await Bun.sleep(50);
      const none = await readConversation(a.conversationId());
      expect(none?.noBubble).toBe(true);
      expect(none?.bubble).toBeNull();
      await a.refresh();
      expect(header()).toBe("no bubble");
      const ensured = await ensureBubble(a.conversationId());
      expect(ensured.ok ? "" : ensured.error).toContain("this chat has no bubble");
      a.stop();
    });

    test("each open chat keeps its own draft: switching tabs saves the one and restores the other, a new tab starts empty", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-drafts-"));
      await createConversation(dir, null);
      await createConversation(dir, null);
      const t = await app(dir);
      const composer = (): string => { const screen = t.screen(); return screen?.kind === "chat" ? Bun.stripANSI(screen.footer.join("\n")) : ""; };
      await t.type("first draft");
      await t.press({ name: "left" }, { name: "l", ctrl: true });
      expect(composer()).not.toContain("first draft");
      await t.type("second");
      await t.press({ name: "h", ctrl: true });
      expect(composer()).toContain("› first draft");
      await t.type("!");
      expect(composer()).toContain("› first draf!t");
      await t.press({ name: "l", ctrl: true });
      expect(composer()).toContain("› second");
      t.app.stop();
    });

    test("the footer counts plugins at its right; Ctrl+P lists them with their pages, Enter opens one, t turns it off for the bubble", async () => {
      registerBuiltins([EXAMPLE]);
      await saveConfig({ plugins: ["example"] });
      const t = await app(mkdtempSync(join(tmpdir(), "orca-tui-plugins-")));
      await Bun.sleep(50);
      await t.press({ name: "escape" });
      await t.app.refresh();
      const screen = t.screen();
      const footer = screen?.kind === "chat" ? Bun.stripANSI(screen.footer.join("\n")) : "";
      expect(footer).toMatch(/0 agents.* 1 plugin · Ctrl\+P │/);
      await t.press({ name: "p", ctrl: true });
      expect(await t.shows("[Plugins]")).toContain("example");
      expect(t.text()).toMatch(/example\s+on\s+Pins/);
      await t.press({ name: "enter" });
      expect(await t.shows("[Pins]")).toContain("[Pins]");
      await t.press({ name: "escape" }, { name: "p", ctrl: true });
      await t.press({ name: "char", text: "t" });
      expect(await t.shows("example off for this bubble")).toMatch(/example\s+off/);
      await t.press({ name: "escape" });
      const after = t.screen();
      expect(after?.kind === "chat" ? Bun.stripANSI(after.footer.join("\n")) : "").toContain("0 plugins · Ctrl+P");
      await saveConfig({ plugins: [] });
      t.app.stop();
    });

    function removalPlugin(name: string, remove: () => Promise<void>): BuiltinPlugin {
      return { name, dir: join(import.meta.dir, name), ui: null,
        index: async () => ({ default: definePlugin({ name, description: name, tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), bundles: [], guard: [], retention: [],
          provides: [], uses: [], emits: [], on: [], ui: null, background: "./background.ts" }) }),
        background: async () => ({ default: defineBackground({ watchers: [], memory: null, runner: null, stop: null, remove }) }) };
    }

    async function until(check: () => boolean | Promise<boolean>): Promise<boolean> {
      for (let waited = 0; waited < 5000 && !await check(); waited += 20) await Bun.sleep(20);
      return check();
    }

    async function selectInBubbles(t: Awaited<ReturnType<typeof app>>, chat: { id: string }): Promise<void> {
      const row = (): number => t.app["page"]?.rows.findIndex(shown => shown.id === `conversation:${chat.id}`) ?? -1;
      await t.press({ name: "b", ctrl: true });
      expect(await until(() => t.text().includes("[Bubbles]") && row() !== -1)).toBe(true);
      await t.press(...Array.from({ length: row() }, (): Key => ({ name: "char", text: "j" })));
      expect(await until(() => t.text().includes(`id ${chat.id}`))).toBe(true);
    }

    async function deleteFromBubbles(t: Awaited<ReturnType<typeof app>>, chat: { id: string; name: string }): Promise<void> {
      await selectInBubbles(t, chat);
      await t.press({ name: "char", text: "d" });
      expect(await t.shows(`delete chat ${chat.name}?`, 5000)).toContain(`delete chat ${chat.name}?`);
      await t.press({ name: "char", text: "y" });
    }

    test("d on the open chat closes its tab and row at once and says deleting; keys keep working during a slow cleanup, the chat is never restarted, and deleted is shown with the plugins' notes when it ends", async () => {
      const cleanup = Promise.withResolvers<null>();
      const builtins = builtinPlugins();
      registerBuiltins([removalPlugin("closer", async () => { await cleanup.promise; throw new Error("its window stayed open"); })]);
      await saveConfig({ plugins: ["closer"] });
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-delete-"));
      const kept = await createConversation(dir, "kept");
      await Bun.sleep(5);
      const doomed = await createConversation(dir, "doomed");
      const t = await app(dir);
      try {
        expect(t.app.conversationId()).toBe(doomed.id);
        const startsOf = (id: string): number => t.started.filter(c => c === id).length;
        expect(await until(() => startsOf(doomed.id) === 1)).toBe(true);

        await deleteFromBubbles(t, doomed);
        expect(await t.shows("deleting doomed…", 5000)).toContain("deleting doomed…");
        expect(t.text()).toMatch(/─ kept/);
        expect(t.text()).not.toMatch(/─ doomed/);
        expect(await until(() => t.app.conversationId() === kept.id)).toBe(true);
        expect(existsSync(paths.meta(doomed.id))).toBe(true);

        await t.app.refresh();
        expect(t.text()).toContain("deleting doomed…");
        await t.press({ name: "escape" });
        const screen = t.screen();
        expect(screen?.kind === "chat" ? screen.header?.tabs.map(tab => tab.label) : []).toEqual(["kept"]);
        await t.type("still here");
        await t.press({ name: "enter" });
        expect(await until(async () => (await pending(kept.id, "orchestrator")).some(i => i.message.text === "still here"))).toBe(true);
        await t.app.refresh();
        expect(startsOf(doomed.id)).toBe(1);
        expect(existsSync(paths.meta(doomed.id))).toBe(true);

        cleanup.resolve(null);
        expect(await t.shows("deleted doomed", 5000)).toContain("deleted doomed (closer remove: its window stayed open)");
        expect(existsSync(paths.conversation(doomed.id))).toBe(false);
        t.app["switchTo"](doomed, "close");
        await t.press({ name: "l", ctrl: true }, { name: "h", ctrl: true });
        await t.app.refresh();
        expect(t.app.conversationId()).toBe(kept.id);
        expect(existsSync(paths.conversation(doomed.id))).toBe(false);
        expect(startsOf(doomed.id)).toBe(1);
      } finally {
        cleanup.resolve(null);
        await saveConfig({ plugins: [] });
        registerBuiltins(builtins);
        t.app.stop();
      }
    }, 30_000);

    test("a chat that another process is deleting is not opened from its stale Bubbles row or its tab and its daemon is not started; once it is gone, a late switch does not bring its folder back", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-elsewhere-"));
      const leaving = await createConversation(dir, "leaving");
      await Bun.sleep(5);
      const kept = await createConversation(dir, "kept");
      const t = await app(dir);
      expect(t.app.conversationId()).toBe(kept.id);
      await selectInBubbles(t, leaving);
      expect(await markDeleting(leaving.id)).toEqual({ ok: true, data: null });

      await t.press({ name: "enter" });
      expect(await t.shows("leaving is being deleted", 5000)).toContain("leaving is being deleted");
      await t.press({ name: "escape" }, { name: "l", ctrl: true });
      await t.app.refresh();
      expect(t.app.conversationId()).toBe(kept.id);
      expect(t.started).not.toContain(leaving.id);

      expect(await removeConversation(leaving.id, () => {})).toEqual({ ok: true, data: null });
      t.app["switchTo"](leaving, "close");
      await t.press({ name: "l", ctrl: true });
      await t.app.refresh();
      expect(t.app.conversationId()).toBe(kept.id);
      expect(t.started).not.toContain(leaving.id);
      expect(existsSync(paths.conversation(leaving.id))).toBe(false);
      t.app.stop();
    }, 30_000);

    test("a delete that cannot finish says what is left and how to finish it; the chat stays off the list instead of coming back half deleted", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-stuck-"));
      const stuck = await createConversation(dir, "stuck");
      await Bun.sleep(5);
      const kept = await createConversation(dir, "kept");
      const locked = join(paths.logs(stuck.id), "locked");
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, "agent.log"), "still open");
      chmodSync(locked, 0o500);
      const t = await app(dir);
      expect(t.app.conversationId()).toBe(kept.id);

      let said = "";
      try {
        await deleteFromBubbles(t, stuck);
        said = await t.shows("delete stuck failed", 10_000);
      } finally { chmodSync(locked, 0o700); }
      expect(said).toContain(`delete stuck failed: chat folder left; finish with: orca delete --conversation ${stuck.id}`);
      expect(t.text()).toMatch(/─ kept/);
      expect(t.text()).not.toMatch(/─ stuck/);
      expect(t.app.conversationId()).toBe(kept.id);
      expect(t.started).not.toContain(stuck.id);

      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (): boolean => true;
      try { expect(await main(["delete", "--conversation", stuck.id])).toBe(0); } finally { process.stdout.write = write; }
      expect(existsSync(paths.conversation(stuck.id))).toBe(false);
      t.app.stop();
    }, 30_000);

    test("a long chat opens showing only its last messages; scrolling up loads the earlier ones in chunks under the same keys, and all of them and their folds stay reachable", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-long-"));
      const chat = await createConversation(dir, null);
      writeHistory(chat.id, Array.from({ length: 200 }, (_, i) => i === 3 ? reported("worker-a", "early report") : said(`message ${i}`)));
      const t = await app(dir);
      const items = (): screens.ScreenItem[] => shownItems(t.screen());
      const tail = items();
      expect(itemLines(tail).slice(0, 2)).toEqual(["↑ 140 earlier items · scroll up to load them", "message 140"]);
      expect(itemLines(tail).at(-1)).toBe("message 199");
      expect(tail.length).toBe(61);

      await t.act({ kind: "earlier", all: false });
      expect(itemLines(items()).slice(0, 2)).toEqual(["↑ 80 earlier items · scroll up to load them", "message 80"]);
      expect(items().slice(-60).map((item, i) => item === tail[i + 1])).toEqual(tail.slice(1).map(() => true));

      await t.act({ kind: "earlier", all: true });
      expect(itemLines(items()).slice(0, 4)).toEqual(["message 0", "message 1", "message 2", "✉ from agent worker-a"]);
      expect(items().map(item => item.key)).toEqual(Array.from({ length: 200 }, (_, i) => `p-${i}`));
      await t.act({ kind: "toggle", key: "p-3" });
      const report = items()[3];
      expect(report?.kind === "fold" ? [report.open, report.rows.map(row => Bun.stripANSI(row).trim())] : null).toEqual([true, ["early report"]]);
      await t.act({ kind: "earlier", all: false });
      expect(items().length).toBe(200);
      t.app.stop();
    });

    test("what is rendered is kept: a new entry, a fold toggle and switching away and back re-render only what changed; a new width re-renders it all", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-kept-"));
      const [one, two] = [await createConversation(dir, null), await createConversation(dir, null)];
      writeHistory(one.id, [reported("worker-a", "a report"), ...Array.from({ length: 20 }, (_, i) => said(`one ${i}`))]);
      writeHistory(two.id, [said("two 0")]);
      const t = await app(dir);
      if (t.app.conversationId() !== one.id) await t.press({ name: "l", ctrl: true });
      await t.app.refresh();
      const items = (): screens.ScreenItem[] => shownItems(t.screen());
      const same = (now: screens.ScreenItem[], before: screens.ScreenItem[]): boolean[] => before.map((item, i) => now[i] === item);
      const transcript = t.app["transcript"];
      const first = items();
      expect(itemLines(first).at(-1)).toBe("one 19");

      await transcript.append(said("one more"));
      await t.app.poll();
      const grown = items();
      expect(itemLines(grown).at(-1)).toBe("one more");
      expect(grown.length).toBe(first.length + 1);
      expect(same(grown, first)).toEqual(first.map(() => true));

      await t.act({ kind: "toggle", key: "p-0" });
      const opened = items();
      expect(opened[0]?.kind === "fold" ? opened[0].open : null).toBe(true);
      expect(same(opened, grown)).toEqual(grown.map((_, i) => i > 0));

      await t.press({ name: "l", ctrl: true });
      expect(t.app.conversationId()).toBe(two.id);
      expect(itemLines(items())).toEqual(["two 0"]);
      await t.press({ name: "h", ctrl: true });
      await t.app.refresh();
      expect(t.app.conversationId()).toBe(one.id);
      expect(t.app["transcript"]).toBe(transcript);
      expect(same(items(), opened)).toEqual(opened.map(() => true));

      t.terminal.cols = 60;
      await t.app.poll();
      expect(itemLines(items())).toEqual(itemLines(opened));
      expect(same(items(), opened)).toEqual(opened.map(() => false));
      t.app.stop();
    });

    test("a chat is painted before its daemon has started; a failed start still flashes, but not for a chat the user has already left", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-paint-"));
      const [one, two] = [await createConversation(dir, null), await createConversation(dir, null)];
      writeHistory(one.id, [said(`${one.id} says hi`)]);
      writeHistory(two.id, [said(`${two.id} says hi`)]);
      const starts = new Map<string, PromiseWithResolvers<Result<number>>[]>();
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }),
        pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {},
        ensureDaemon: conversation => {
          const start = Promise.withResolvers<Result<number>>();
          starts.set(conversation, [...(starts.get(conversation) ?? []), start]);
          return start.promise;
        } });
      const asked = async (conversation: string, times: number): Promise<number> => {
        for (let waited = 0; waited < 2000 && (starts.get(conversation)?.length ?? 0) < times; waited += 10) await Bun.sleep(10);
        return starts.get(conversation)?.length ?? 0;
      };
      await a.start();
      const first = a.conversationId(), second = first === one.id ? two.id : one.id;
      const tabs = (): string[] => { const screen = t.screen(); return screen?.kind === "chat" && screen.header !== null ? screen.header.tabs.filter(tab => tab.active).map(tab => tab.label) : []; };
      expect(await asked(first, 1)).toBe(1);
      expect(itemLines(shownItems(t.screen()))).toEqual([`${first} says hi`]);
      expect(tabs()).toEqual([first]);

      await t.press({ name: "l", ctrl: true });
      expect(itemLines(shownItems(t.screen()))).toEqual([`${second} says hi`]);
      expect(tabs()).toEqual([second]);
      expect(await asked(second, 1)).toBe(1);
      await t.type("draft");
      expect(t.text()).toContain("› draft");

      await t.press({ name: "h", ctrl: true });
      expect(await asked(first, 2)).toBe(2);
      for (const start of starts.get(second) ?? []) start.resolve({ ok: false, error: "the second is broken" });
      await Bun.sleep(40);
      expect(t.text()).not.toContain("the second is broken");
      expect(itemLines(shownItems(t.screen()))).toEqual([`${first} says hi`]);
      for (const start of starts.get(first) ?? []) start.resolve({ ok: false, error: "the first is broken" });
      expect(await t.shows("daemon: the first is broken")).toContain("daemon: the first is broken");
      a.stop();
    });

    test("a message waiting for a daemon whose start is slow asks for that start once, not again every slow poll; after the start fails the next slow poll asks again", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-wake-"));
      const c = await createConversation(dir, null);
      const starts: PromiseWithResolvers<Result<number>>[] = [];
      const clock = { now: 0 };
      const asked = { next: Promise.withResolvers<null>() };
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: dir, now: () => clock.now, clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }),
        pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {},
        ensureDaemon: () => {
          const start = Promise.withResolvers<Result<number>>();
          starts.push(start);
          asked.next.resolve(null);
          return start.promise;
        } });
      const slowPolls = async (periods: number): Promise<void> => {
        for (let period = 0; period < periods; period++) {
          clock.now += 2001;
          asked.next = Promise.withResolvers<null>();
          await Promise.race([a.poll(), asked.next.promise]);
        }
      };
      await a.start();
      await asked.next.promise;
      starts[0]?.resolve({ ok: true, data: 0 });
      const called = async (times: number): Promise<void> => { while (starts.length < times) await Bun.sleep(5); };
      await say(c.id, "anyone there", [], "steer");
      await slowPolls(4);
      await called(2);
      expect(starts.length - 1).toBe(1);
      starts[1]?.resolve({ ok: false, error: "the runner is broken" });
      await slowPolls(3);
      await called(3);
      expect(starts.length - 1).toBe(2);
      expect(t.text()).not.toContain("the runner is broken");
      for (const start of starts) start.resolve({ ok: true, data: 0 });
      a.stop();
    });

    test("a poll that is still running is not overlapped by the next one, which runs once it ends", async () => {
      const before = builtinPlugins();
      const gates: PromiseWithResolvers<null>[] = [];
      const counting = { running: 0, most: 0, held: true };
      const release = (): void => { counting.held = false; for (const gate of gates) gate.resolve(null); };
      registerBuiltins([{ ...EXAMPLE, ui: async () => ({ default: defineUi({ tabs: [], commands: [], toolLines: {}, folds: {}, counts: [{ id: "slow", label: n => `${n} slow`,
        count: async () => {
          if (!counting.held) return 0;
          const gate = Promise.withResolvers<null>();
          counting.running++;
          counting.most = Math.max(counting.most, counting.running);
          gates.push(gate);
          await gate.promise;
          counting.running--;
          return 0;
        } }] }) }) }]);
      await saveConfig({ plugins: ["example"] });
      const clock = { now: 0 };
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: mkdtempSync(join(tmpdir(), "orca-tui-overlap-")), now: () => clock.now, ensureDaemon: async () => ({ ok: true, data: 0 }),
        clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }),
        openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {} });
      const counted = async (calls: number, ms: number): Promise<number> => {
        for (let waited = 0; waited < ms && gates.length < calls; waited += 10) await Bun.sleep(10);
        return gates.length;
      };
      try {
        const starting = a.start();
        expect(await counted(1, 5000)).toBe(1);
        clock.now += 2001;
        const next = a.poll();
        const overlapping = await counted(2, 500);
        gates[0]?.resolve(null);
        const afterwards = await counted(2, 5000);
        release();
        await next;
        await starting;
        expect({ overlapping, afterwards, most: counting.most }).toEqual({ overlapping: 1, afterwards: 2, most: 1 });
      } finally {
        release();
        a.stop();
        registerBuiltins(before);
        await saveConfig({ plugins: [] });
      }
    });

    test("a plugin count that does not come back holds neither the start nor the next poll and is not asked again meanwhile; the footer shows it once it answers", async () => {
      const before = builtinPlugins();
      const gate = Promise.withResolvers<null>();
      const asked = { times: 0 };
      registerBuiltins([{ ...EXAMPLE, ui: async () => ({ default: defineUi({ tabs: [], commands: [], toolLines: {}, folds: {}, counts: [{ id: "slow", label: n => `${n} slow`,
        count: async () => { asked.times++; await gate.promise; return 2; } }] }) }) }]);
      await saveConfig({ plugins: ["example"] });
      const clock = { now: 0 };
      const t = fakeTerminal();
      const a = new App({ terminal: t.terminal, directory: mkdtempSync(join(tmpdir(), "orca-tui-silent-")), now: () => clock.now, ensureDaemon: async () => ({ ok: true, data: 0 }),
        clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }),
        openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {} });
      const within = (work: Promise<void>, ms: number): Promise<string> => Promise.race([work.then(() => "done"), Bun.sleep(ms).then(() => "held")]);
      try {
        expect(await within(a.start(), 8000)).toBe("done");
        await t.dismiss();
        for (let waited = 0; waited < 5000 && asked.times === 0; waited += 10) await Bun.sleep(10);
        clock.now += 2001;
        expect(await within(a.poll(), 4000)).toBe("done");
        clock.now += 2001;
        expect(await within(a.poll(), 4000)).toBe("done");
        expect(asked.times).toBe(1);
        expect(t.text()).not.toContain("2 slow");
        gate.resolve(null);
        expect(await t.shows("2 slow", 8000)).toContain("2 slow");
      } finally {
        gate.resolve(null);
        a.stop();
        registerBuiltins(before);
        await saveConfig({ plugins: [] });
      }
    });

    test("plugin pages and commands load after the paint: keys work meanwhile, a command waits for its plugin, and what loaded for a chat the user left is dropped", async () => {
      const before = builtinPlugins();
      const gates: PromiseWithResolvers<void>[] = [];
      const loadUi = EXAMPLE.ui;
      registerBuiltins([{ ...EXAMPLE, ui: async () => {
        const gate = Promise.withResolvers<void>();
        gates.push(gate);
        await gate.promise;
        if (loadUi === null) throw new Error("the example plugin has a ui");
        return loadUi();
      } }]);
      await saveConfig({ plugins: ["example"] });
      const dir = mkdtempSync(join(tmpdir(), "orca-tui-plugged-"));
      const [one, two] = [await createConversation(dir, null), await createConversation(dir, null)];
      writeHistory(one.id, [said(`${one.id} says hi`)]);
      writeHistory(two.id, [said(`${two.id} says hi`)]);
      const t = fakeTerminal();
      const started: string[] = [];
      const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, ensureDaemon: async conversation => { started.push(conversation); return { ok: true, data: 0 }; },
        clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }),
        openUrl: async () => ({ ok: true, data: null }), open: async () => {}, stopAgents: async () => [], exit: () => {} });
      const loading = async (count: number): Promise<number> => {
        for (let waited = 0; waited < 2000 && gates.length < count; waited += 10) await Bun.sleep(10);
        return gates.length;
      };
      const footer = (): string => { const screen = t.screen(); return screen?.kind === "chat" ? Bun.stripANSI(screen.footer.join("\n")) : ""; };
      const bound = (): string[] => a["uis"].map(ui => ui.ctx.conversation);
      try {
        const starting = a.start();
        expect(await loading(1)).toBe(1);
        const first = a.conversationId(), second = first === one.id ? two.id : one.id;
        expect(itemLines(shownItems(t.screen()))).toEqual([`${first} says hi`]);
        expect(footer()).toContain(" plugins · Ctrl+P");
        expect(footer()).not.toContain("0 plugins");
        gates[0]?.resolve();
        await starting;
        expect(footer()).toContain("1 plugin · Ctrl+P");
        expect(bound()).toEqual([first]);
        expect(started).toEqual([first]);

        await t.press({ name: "l", ctrl: true });
        expect(await loading(2)).toBe(2);
        expect(itemLines(shownItems(t.screen()))).toEqual([`${second} says hi`]);
        expect(bound()).toEqual([]);
        const waiting = t.command("/pin buy milk");
        await Bun.sleep(40);
        expect(t.text()).not.toContain("unknown command");
        expect(t.text()).not.toContain("pinned");
        await t.press({ name: "h", ctrl: true });
        await a.refresh();
        expect(gates.length).toBe(2);
        expect(bound()).toEqual([first]);
        gates[1]?.resolve();
        await waiting;
        expect(await t.shows("was not run: the chat changed")).not.toContain("unknown command");
        await Bun.sleep(40);
        expect(bound()).toEqual([first]);
        expect(started.toSorted()).toEqual([first, first, second].toSorted());

        await t.press({ name: "l", ctrl: true });
        await a.refresh();
        expect(gates.length).toBe(2);
        await t.command("/pin buy milk");
        expect(await t.shows("pinned")).not.toContain("unknown command");
        expect(bound()).toEqual([second]);
        await a.refresh();
        expect(await t.shows("1 pin")).toContain("1 pin");
      } finally {
        for (const gate of gates) gate.resolve();
        a.stop();
        await saveConfig({ plugins: [] });
        registerBuiltins(before);
      }
    });
  });
});

describe("the picker", () => {
  const plain = (rows: string[]): string[] => rows.map(r => Bun.stripANSI(r));
  const char = (text: string) => ({ name: "char", text });
  const moved = (state: PickState, ...keys: { name: string; text?: string }[]): PickState => keys.reduce((s, key) => {
    const step = pickKey(s, key);
    return step.kind === "move" ? step.state : s;
  }, state);

  describe("pick", () => {
    test("every option is drawn; the highlighted one carries ❯ and the selection colour, the current one ●, digits number them", () => {
      const state = pickStart("which db?", ["postgres", "sqlite", "Other…", "skip"], { current: 1, digits: true });
      expect(state.index).toBe(1);
      const rows = pickRows(state, 60, 10);
      expect(plain(rows)).toEqual(["  1   postgres", "❯ 2 ● sqlite", "  3   Other…", "  4   skip"]);
      const on = selectionMarks().on;
      expect(rows[1]).toContain(on);
      expect(rows.filter(r => r.includes(on)).length).toBe(1);
      expect(pickHint(state)).toBe("which db?   ↑↓ enter · 1-4 picks   esc cancels");
    });

    test("without options it starts on the first, with no ● and no digits; an out-of-range current is ignored", () => {
      expect(plain(pickRows(pickStart("t", ["a", "b"], undefined), 40, 10))).toEqual(["❯ a", "  b"]);
      expect(pickStart("t", ["a", "b"], { current: 5 }).current).toBeNull();
    });

    test("j/k and arrows move within bounds; Enter sends the highlighted index, Esc null, a digit picks at once only when allowed", () => {
      const start = pickStart("t", ["a", "b", "c"], { current: 0, digits: true });
      expect(moved(start, char("j"), { name: "down" }, char("j")).index).toBe(2);
      expect(moved(start, char("j"), char("k"), { name: "up" }).index).toBe(0);
      expect(pickKey(moved(start, char("j")), { name: "enter" })).toEqual({ kind: "done", index: 1 });
      expect(pickKey(start, { name: "escape" })).toEqual({ kind: "done", index: null });
      expect(pickKey(start, char("3"))).toEqual({ kind: "done", index: 2 });
      expect(pickKey(start, char("4"))).toEqual({ kind: "ignored" });
      expect(pickKey({ ...start, digits: false }, char("2"))).toEqual({ kind: "ignored" });
    });

    test("a long list scrolls to keep the highlighted row and says where it is", () => {
      const state = moved(pickStart("t", Array.from({ length: 12 }, (_, i) => `o${i}`), undefined), ...Array.from({ length: 9 }, () => char("j")));
      const rows = plain(pickRows(state, 40, 5));
      expect(rows).toEqual(["  o6", "  o7", "  o8", "❯ o9", "10 of 12"]);
    });

    test("the work page shows the picker in its detail pane in place of the details", () => {
      const pick = pickStart("answer q-1: which db?", ["postgres", "sqlite"], { current: 1, digits: true });
      const rows = plain(renderWork({ tabs: [{ id: "questions", title: "Questions", count: 1 }], active: 0, rows: [{ id: "q-1", name: "which db?", status: "open", info: "", tone: "normal" }],
        index: 0, pick, details: [{ title: "Question", lines: ["hidden while picking"] }], detailTop: 0, status: pickHint(pick), error: null }, 70, 16));
      const at = rows.findIndex(r => r === "answer q-1: which db?");
      expect(at).toBeGreaterThan(0);
      expect(rows.slice(at + 1, at + 3)).toEqual(["  1   postgres", "❯ 2 ● sqlite"]);
      expect(rows.join("\n")).not.toContain("hidden while picking");
      expect(rows.at(-1)).toBe("answer q-1: which db?   ↑↓ enter · 1-2 picks   esc cancels");
    });

    test("a long title wraps over up to three rows above the options, which stay visible", () => {
      const pick = pickStart(`${"word ".repeat(40)}end?`, ["yes", "no"], undefined);
      const rows = plain(renderWork({ tabs: [], active: 0, rows: [], index: 0, pick, details: [], detailTop: 0, status: "", error: null }, 40, 16));
      const at = rows.findIndex(r => r.startsWith("❯ yes"));
      expect(rows.slice(at - 3, at).every(r => r.startsWith("word"))).toBe(true);
      expect(rows[at + 1]).toBe("  no");
    });
  });
});
