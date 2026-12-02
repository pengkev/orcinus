import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { readAntigravityProfiles } from "../api/auth/antigravity-profiles";
import { main } from "../cli/main";
import { loadConfig, saveConfig } from "../config";
import { ensureBubble, readBubble } from "../core/bubbles";
import { COMMANDS, type Run } from "../core/commands";
import { askUser, pendingConfirms } from "../core/confirm";
import { createConversation, readConversation } from "../core/conversations";
import { pending } from "../core/inbox";
import { registerBuiltins } from "../core/plugins";
import { setTrust } from "../core/trust";
import { tempHome } from "../test/home";
import { EXAMPLE, runnerPlugin } from "../test/plugins";
import { App } from "./app";
import { type Key, type screens, selectionMarks, type Terminal } from "./components";
import { pickHint, pickKey, pickRows, pickStart, type PickState } from "./pick";
import { renderWork } from "./work";

describe("the app", () => {
  const home = tempHome("tui");

  function geminiFixture(bin: string) {
    const binary = join(bin, "agy");
    const mode = join(bin, "callback");
    const calls = join(bin, "calls");
    const catalog = join(bin, "models");
    const before = { connection: process.env.SSH_CONNECTION, tty: process.env.SSH_TTY };
    delete process.env.SSH_CONNECTION;
    delete process.env.SSH_TTY;
    writeFileSync(calls, "");
    writeFileSync(mode, "accept");
    writeFileSync(catalog, "test-low\tTest Model (Low)\ntest-high\tTest Model (High)");
    writeFileSync(binary, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const [action, flag] = process.argv.slice(2);
if (action === "models") { console.log(readFileSync(${JSON.stringify(catalog)}, "utf8")); process.exit(0); }
if (action !== "acp" || flag === "--login") process.exit(0);
for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") reply({protocolVersion: 1, agentCapabilities: { auth: { logout: {} } }, authMethods: [{ id: "oauth-personal", name: "Google" }]});
  else if (method === "logout" && Object.keys(params).length === 0) {
    appendFileSync(${JSON.stringify(calls)}, "logout\\n");
    reply({});
  }
  else if (method === "authenticate" && params.methodId === "oauth-personal") {
    appendFileSync(${JSON.stringify(calls)}, "auth\\n");
    while (readFileSync(${JSON.stringify(mode)}, "utf8") === "wait") await Bun.sleep(10);
    if (readFileSync(${JSON.stringify(mode)}, "utf8") === "deny")
      console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "synthetic denial" } }));
    else reply({});
  } else process.exit(1);
}`, { mode: 0o700 });
    const count = async (method = "auth") => (await Bun.file(calls).text()).split("\n").filter(call => call === method).length;
    return { binary, catalog, count, hold: () => writeFileSync(mode, "wait"), deny: () => writeFileSync(mode, "deny"), release: () => writeFileSync(mode, "accept"),
      async waitFor(counted: number) {
        for (let i = 0; i < 100 && await count() < counted; i++) await Bun.sleep(20);
        expect(await count()).toBe(counted);
      },
      restore() {
        writeFileSync(mode, "accept");
        if (before.connection === undefined) delete process.env.SSH_CONNECTION; else process.env.SSH_CONNECTION = before.connection;
        if (before.tty === undefined) delete process.env.SSH_TTY; else process.env.SSH_TTY = before.tty;
      },
    };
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
    return { terminal, press, type, text, shows, act, dismiss, header, screen: (): screens.Screen | null => state.screen };
  }

  async function app(dir: string) {
    const t = fakeTerminal();
    const started: string[] = [];
    const stopped: string[] = [];
    const exits: number[] = [];
    const openedUrls: string[] = [];
    const a = new App({ terminal: t.terminal, directory: dir, now: () => 0, ensureDaemon: async c => { started.push(c); return { ok: true, data: 0 }; }, clipboard: async () => ({ ok: false, error: "clipboard is empty." }), copy: async () => ({ ok: true, data: null }), pasteText: async () => ({ ok: false, error: "clipboard is empty." }), openUrl: async url => { openedUrls.push(url); return { ok: true, data: null }; }, open: async () => {},
      stopAgents: async c => { stopped.push(c); return []; }, exit: code => { exits.push(code); } });
    await a.start();
    await t.dismiss();
    return { ...t, app: a, started, stopped, exits, openedUrls };
  }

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
      expect(choices).toContain("gemini");
      await t.press({ name: "enter" });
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

    test("Gemini login updates the header, and the model picker saves a model from the signed-in account", async () => {
      const bin = mkdtempSync(join(home.path(), "gemini-bin-"));
      const project = mkdtempSync(join(home.path(), "gemini-project-"));
      const google = geminiFixture(bin);
      const t = await app(project);
      const command = (text: string) => t.press({ name: "paste", text }, { name: "enter" });
      const id = t.app.conversationId();
      const originalConfig = await loadConfig();
      const previousPath = process.env.PATH;
      const runs: { argv: string[]; cwd: string }[] = [];
      let reopened: App | null = null;
      t.terminal.handOver = async (argv, cwd) => {
        runs.push({ argv: [basename(argv[0] ?? ""), ...argv.slice(1)], cwd });
        return await Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
      };
      try {
        process.env.PATH = bin + ":" + (previousPath ?? "");
        google.hold();
        await command("/login gemini work");
        await google.waitFor(1);
        expect((await readConversation(id))?.antigravity).toBeNull();
        expect(t.header()).not.toContain("gemini:work");
        google.release();
        expect(await t.shows("signed in to Gemini")).toContain("signed in to Gemini");
        expect(t.openedUrls).toEqual([]);
        expect(await readAntigravityProfiles()).toEqual({ profiles: ["work"], selected: "work" });
        expect(t.header()).toContain("gemini:work · Antigravity default");
        await command("/model");
        const menu = await t.shows("Test Model (High)");
        expect(menu).toContain("❯ ● Antigravity default");
        expect(menu).toContain("Test Model (Low)");
        await t.press({ name: "down" }, { name: "down" }, { name: "enter" });
        expect(await t.shows("model test-high from the next request")).toContain("model test-high from the next request");
        expect(t.header()).toContain("gemini:work · test-high");
        expect((await readConversation(id))?.antigravity).toEqual({ profile: "work", model: "test-high" });
        process.env.SSH_CONNECTION = "fixture";
        await command("/login gemini");
        expect(await t.shows("signed in to Gemini")).toContain("signed in to Gemini");
        expect(t.header()).toContain("gemini:work · test-high");
        await command("/antigravity");
        expect(await t.shows("back from Gemini")).toContain("back from Gemini");
        expect(runs.map(run => run.argv)).toEqual([["agy", "acp", "--login"], ["agy", "--model", "test-high"]]);
        expect(realpathSync(runs[1]?.cwd ?? "")).toBe(realpathSync(project));
        await command("/antigravity --unexpected");
        expect(await t.shows("takes no arguments")).toContain("/antigravity takes no arguments");
        expect(runs.length).toBe(2);
        t.app.stop();

        const again = await app(project);
        reopened = again.app;
        expect(reopened.conversationId()).toBe(id);
        expect(again.header()).toContain("gemini:work · test-high");
        const retry = (text: string) => again.press({ name: "paste", text }, { name: "enter" });
        await retry("/model");
        expect(await again.shows("❯ ● Test Model (High)")).toContain("❯ ● Test Model (High)");
        await again.press({ name: "escape" });
        await retry("/model nonexistent");
        expect(await again.shows("unknown model")).toContain("unknown model for gemini:work");
        writeFileSync(google.binary, "#!/bin/sh\nexit 1\n");
        await retry("/model test-low");
        expect(await again.shows("could not list models")).toContain("could not list models");
        expect(again.header()).toContain("gemini:work · test-high");
        expect((await readConversation(id))?.antigravity).toEqual({ profile: "work", model: "test-high" });
        await retry("/accounts gemini:work");
        expect(await again.shows("Could not verify test-high")).toContain("Could not verify test-high");
        expect(again.header()).toContain("gemini:work · test-high");
        await retry("/model default");
        expect(await again.shows("model default from the next request")).toContain("model default from the next request");
        expect(again.header()).toContain("gemini:work · Antigravity default");
        expect(await loadConfig()).toEqual(originalConfig);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        t.app.stop();
        reopened?.stop();
        google.restore();
      }
    });

    test("Gemini sign-in replaces a model missing from the signed-in catalog with the provider default and preserves the chat", async () => {
      const bin = mkdtempSync(join(home.path(), "gemini-bin-"));
      const google = geminiFixture(bin);
      const project = mkdtempSync(join(home.path(), "gemini-project-"));
      const t = await app(project);
      const command = (text: string) => t.press({ name: "paste", text }, { name: "enter" });
      const previousPath = process.env.PATH;
      try {
        process.env.PATH = bin + ":" + (previousPath ?? "");
        await command("/login gemini work");
        expect(await t.shows("signed in to Gemini")).toContain("signed in to Gemini");
        await command("/model test-high");
        expect(await t.shows("model test-high from the next request")).toContain("model test-high from the next request");
        const previous = await readConversation(t.app.conversationId());
        if (previous === null) throw new Error("missing test chat");
        writeFileSync(google.catalog, "new-model\tNew model");
        await command("/login gemini work");
        expect(await t.shows("Switched to Antigravity default")).toContain("Switched to Antigravity default");
        expect(t.header()).toContain("gemini:work · Antigravity default");
        expect(await readConversation(t.app.conversationId())).toEqual({ ...previous, antigravity: { profile: "work", model: null } });
      } finally {
        if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
        t.app.stop();
        google.restore();
      }
    });

    test("Gemini choices persist across restarts and switch after Google confirms sign-in", async () => {
      const previousHome = process.env.ORCA_HOME;
      const previousPath = process.env.PATH;
      const directory = mkdtempSync(join(home.path(), "gemini-accounts-"));
      const bin = mkdtempSync(join(directory, "bin-"));
      const google = geminiFixture(bin);
      process.env.ORCA_HOME = mkdtempSync(join(directory, "home-"));
      process.env.PATH = bin + ":" + (previousPath ?? "");
      let open: App | null = null;
      try {
        await saveConfig({ openaiAccount: "codex-work" });
        const config = await loadConfig();
        const first = await app(directory);
        open = first.app;
        const id = open.conversationId();
        await first.press({ name: "paste", text: "/login gemini" }, { name: "enter" });
        expect(await first.shows("signed in to Gemini")).toContain("signed in to Gemini");
        expect(await readAntigravityProfiles()).toEqual({ profiles: ["default"], selected: "default" });
        await first.press({ name: "paste", text: "/login gemini work" }, { name: "enter" });
        expect(await first.shows("saved gemini:work")).toContain("saved gemini:work");
        open.stop();

        const sibling = await app(mkdtempSync(join(directory, "other-chat-")));
        open = sibling.app;
        const siblingId = open.conversationId();
        expect(sibling.header()).not.toContain("gemini:");
        const handovers: string[][] = [];
        sibling.terminal.handOver = async argv => { handovers.push(argv); return 1; };
        await sibling.press({ name: "paste", text: "/accounts gemini:work" }, { name: "enter" });
        expect(await sibling.shows("using gemini:work")).toContain("using gemini:work");
        expect(sibling.header()).toContain("gemini:work · Antigravity default");
        expect(handovers).toEqual([]);
        open.stop();

        const reopened = await app(directory);
        open = reopened.app;
        const command = (text: string) => reopened.press({ name: "paste", text }, { name: "enter" });
        expect(await google.count()).toBe(2);
        await command("/accounts");
        const choices = await reopened.shows("signed in to Antigravity");
        expect(choices).toMatch(/❯ ● gemini:work[^\n]*signed in to Antigravity/);
        expect(choices).toContain("gemini:default");
        await reopened.press({ name: "escape" });

        google.hold();
        await command("/accounts");
        expect(await reopened.shows("gemini:default")).toContain("gemini:default");
        await reopened.press({ name: "up" }, { name: "enter" });
        await google.waitFor(3);
        const logouts = await google.count("logout");
        await command("/logout gemini work");
        expect(await google.count("logout")).toBe(logouts);
        await command("/clear-chat");
        await reopened.press({ name: "escape" });
        expect(await reopened.shows("cancelled")).toContain("cancelled");
        expect(await readAntigravityProfiles()).toEqual({ profiles: ["default", "work"], selected: null });
        expect((await readConversation(id))?.antigravity?.profile).toBe("work");
        google.deny();
        await command("/accounts gemini:default");
        expect(await reopened.shows("could not confirm Google sign-in")).toContain("could not confirm Google sign-in");
        expect((await readAntigravityProfiles()).selected).toBeNull();
        expect((await readConversation(id))?.antigravity?.profile).toBe("work");
        google.release();

        await command("/accounts gemini:default");
        expect(await reopened.shows("using gemini:default")).toContain("using gemini:default");
        expect(reopened.text()).not.toContain("y yes");
        expect((await readAntigravityProfiles()).selected).toBe("default");
        await command("/accounts gemini:default");
        expect(await google.count()).toBe(5);
        expect(reopened.app.conversationId()).toBe(id);
        expect(reopened.header()).toContain("gemini:default");
        expect((await readConversation(id))?.antigravity?.profile).toBe("default");
        expect((await readConversation(siblingId))?.antigravity?.profile).toBe("work");

        const beforeLogout = await google.count("logout");
        await command("/logout gemini work");
        expect(await reopened.shows("removed saved gemini:work")).toContain("removed saved gemini:work");
        expect(await google.count("logout")).toBe(beforeLogout);
        expect(await readAntigravityProfiles()).toEqual({ profiles: ["default"], selected: "default" });
        await command("/logout gemini");
        expect(await reopened.shows("signed out of gemini:default")).toContain("signed out of gemini:default");
        expect(await google.count("logout")).toBe(beforeLogout + 1);
        expect(await readAntigravityProfiles()).toEqual({ profiles: [], selected: null });
        expect((await readConversation(id))?.antigravity?.profile).toBe("default");
        expect(reopened.header()).toContain("(signed out)");
        expect(await loadConfig()).toEqual(config);
      } finally {
        open?.stop();
        if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
        if (previousHome === undefined) delete process.env.ORCA_HOME; else process.env.ORCA_HOME = previousHome;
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
