import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAntigravityProfiles, selectAntigravityProfile } from "../api/auth/antigravity-profiles";
import { fail, loadConfig, ok, paths } from "../config";
import { ensureBubble } from "../core/bubbles";
import { ensureBuiltinSkills } from "../core/builtin-skills";
import { command, COMMANDS, commandUsage, type CommandContext } from "../core/commands";
import { createConversation, markDeleting, readConversation } from "../core/conversations";
import { pending } from "../core/inbox";
import { withInstallation } from "../core/install/installation";
import { availablePlugins, loadForCheck, registerBuiltins } from "../core/plugins";
import { tempHome } from "../test/home";
import { EXAMPLE } from "../test/plugins";
import type { ProviderName } from "../api/auth";
import { defaultModel, modelChoices } from "../core/settings";
import { cliContext, runCommand } from "./commands";
import { agentGuide, USAGE } from "./guide";
import { main } from "./main";
import { MCP_USAGE } from "./mcp";
import { PLUGIN_USAGE, runPlugin } from "./plugin";
import { pull } from "./scripts/pull";
import { pluginTemplate } from "./template";

describe("orca skill and help", () => {
  async function run(argv: string[]): Promise<{ code: number; text: string }> {
    const chunks: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array): boolean => { chunks.push(String(chunk)); return true; };
    try { return { code: await main(argv), text: chunks.join("") }; } finally { process.stdout.write = write; }
  }

  test("orca skill prints every usage line of orca help, plugin help and the mcp usage", async () => {
    const guide = await run(["skill"]);
    const help = await run(["help"]);
    expect(guide.code).toBe(0);
    expect(guide.text).toBe(await agentGuide(process.env.ORCA_CONVERSATION ?? null));
    const lines = [...help.text.split("\n"), ...PLUGIN_USAGE.split("\n"), ...MCP_USAGE.split("\n")].map(l => l.trim()).filter(l => l.length > 0 && l !== "usage:");
    expect(lines.length).toBeGreaterThan(20);
    for (const line of lines) expect(guide.text).toContain(line);
    expect(USAGE).toContain("orca skill");
    expect(guide.text).toContain("orca plugin update <name>");
    expect(guide.text).toContain("after orca plugin update (or enable/disable), or when the user asks to refresh or reload plugins,\n  run orca reload. It is allowed on your own conversation");
    expect(guide.text).toContain("(orca reload is the exception above: use it, not daemon stop, to load plugins)");
  });

  test("ensureBuiltinSkills installs the thin orca skill that runs orca skill", async () => {
    const dirs = await ensureBuiltinSkills();
    const dir = dirs.find(d => d.endsWith(join("skills", "orca")));
    expect(dir).toBeDefined();
    const text = await Bun.file(join(dir ?? "", "SKILL.md")).text();
    expect(text).toStartWith("---\nname: orca\n");
    expect(text).toContain("Run `orca skill`");
    expect(text).toContain("orca help");
    expect(dirs.some(d => d.endsWith(join("skills", "orca-plugin")))).toBe(true);
  });

  test("the guide and help list every command of the shared table: runnable ones as CLI commands, the rest as TUI-only", async () => {
    const conversation = await createConversation(process.cwd(), null);
    const guide = await agentGuide(conversation.id);
    for (const c of COMMANDS) {
      if (c.run === null) expect(guide).toContain(`  /${c.name}: ${c.description}`);
      else { expect(USAGE).toContain(commandUsage(c)); expect(guide).toContain(commandUsage(c)); }
    }
    for (const name of ["model", "effort", "fast", "mux", "compact", "accounts", "stop", "rename", "trust", "login", "kill", "clear-chat"]) expect(COMMANDS.find(c => c.name === name)?.run ?? null).not.toBeNull();
    for (const name of ["close", "close-tab", "quit", "help", "plugins"]) expect(COMMANDS.some(c => c.name === name && c.run === null)).toBe(true);
    expect(await agentGuide(null)).toContain("inside a conversation");
  });

  test("the TUI handles exactly the TUI-only commands itself and sends the rest to the table", async () => {
    const source = await Bun.file(join(import.meta.dir, "../tui/app.ts")).text();
    const body = source.slice(source.indexOf("private async command(text: string)"), source.indexOf("const own = this.uis"));
    const handled = new Set([...body.matchAll(/name === "([a-z-]+)"/g)].map(m => m[1]));
    expect([...handled].sort()).toEqual([...COMMANDS.filter(c => c.run === null).map(c => c.name), "kill"].sort());
    expect(source).toContain('coreCommand("kill")');
    expect(body).toContain("coreCommand(name)");
  });
});

describe("orca plugin", () => {
  const RESTART = "New agents load this now; run orca reload [--conversation id] (or /reload) to load it into a running chat: its plugin code, watchers and tabs.\n";
  const home = tempHome("plugin-cli");
  async function cli(...args: string[]) {
    let output = "";
    const code = await runPlugin(
      args,
      (s) => {
        output += s;
      },
      async () => {
        throw new Error("unexpected read from stdin");
      },
      false,
    );
    return { code, output };
  }
  async function makePlugin(name: string) {
    const dir = join(paths.plugins, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "index.ts"), pluginTemplate(name)["index.ts"] ?? "");
    return dir;
  }
  test("plugin check passes a ui.ts written before blocks existed, typed as PluginUi through defineUi", async () => {
    const dir = join(home.path(), "drafts", "older-ui");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "index.ts"), (pluginTemplate("older-ui")["index.ts"] ?? "").replace("ui: null", "ui: \"./ui.ts\""));
    await writeFile(join(dir, "ui.ts"), `import { defineUi, type PluginUi } from "orca2/plugin";\nconst ui: PluginUi = defineUi({ tabs: [], counts: [], commands: [], toolLines: {}, folds: {} });\nexport default ui;\n`);
    const { code, output } = await cli("check", dir);
    expect(output).toContain("ok   types");
    expect(output).toContain("older-ui: all checks passed");
    expect(code).toBe(0);
  }, 60_000);

  test("event contracts are types for every sender and receiver: plugin check passes a correct receiver and fails an unknown event or a wrong payload", async () => {
    registerBuiltins([EXAMPLE]);
    try {
      const write = async (name: string, on: string, emit: string): Promise<string> => {
        const dir = join(home.path(), "drafts", name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "events.ts"), `import { defineEvent, defineEvents, span, z } from "orca/plugin";\nexport default defineEvents(defineEvent("${name}/counted", "a count: { n }", z.object({ n: z.number() }), { title: () => null, model: p => \`count \${p.n}\`, render: p => [[span(String(p.n))]] }));\n`);
        await writeFile(join(dir, "index.ts"), `import { on, type Plugin } from "orca/plugin";\nimport events from "./events";\nconst plugin: Plugin = { name: "${name}", description: "d", tools: [], prompt: [], skills: [], storage: [], hooks: { beforeTool: [], afterTool: [], beforeRequest: [], onInput: [] }, guard: [], retention: [], provides: [], uses: [], bundles: [], ui: null, background: null,\n  emits: events,\n  on: [on(${on}, async (pin, ctx) => { await ctx.links.emit(${emit}); })] };\nexport default plugin;\n`);
        return dir;
      };
      const good = await cli("check", await write("counter", `"example/pinned"`, `"counter/counted", { n: pin.total + pin.text.length }`));
      expect(good.output).toContain("ok   types");
      expect(good.code).toBe(0);
      const cases: [string, string, string, string][] = [
        ["misnamed", `"example/pined"`, `"misnamed/counted", { n: 1 }`, "\"example/pined\""],
        ["misread", `"example/pinned"`, `"misread/counted", { n: pin.missing }`, "Property 'missing' does not exist"],
        ["missent", `"example/pinned"`, `"missent/counted", { n: pin.text }`, "Type 'string' is not assignable to type 'number'"],
        ["unsent", `"example/pinned"`, `"unsent/nothing", { n: 1 }`, "\"unsent/nothing\""],
      ];
      for (const [name, on, emit, error] of cases) {
        const bad = await cli("check", await write(name, on, emit));
        expect([name, bad.code, bad.output.includes("FAIL types"), bad.output.includes(error)]).toEqual([name, 1, true, true]);
      }
    } finally { registerBuiltins([]); }
  }, 120_000);

  test("an agent approves the exact local version and changes only its conversation's bubble", async () => {
    registerBuiltins([]);
    const a = await createConversation(home.path(), "a"),
      b = await createConversation(home.path(), "b");
    const ba = await ensureBubble(a.id),
      bb = await ensureBubble(b.id);
    if (!ba.ok || !bb.ok) throw new Error("fixture bubbles");
    const before = process.env.ORCA_CONVERSATION;
    process.env.ORCA_CONVERSATION = b.id;
    try {
      const dir = await makePlugin("probe");
      expect((await cli("enable", "probe")).code).toBe(3);
      expect((await cli("enable", "probe", "--yes", "--from", dir)).code).toBe(0);
      expect((await cli("show", "probe")).output).toContain("probe");
      expect((await cli("list", "--json")).output).toContain('"enabled":true');
      expect((await cli("list", "--bubble", ba.data.id, "--json")).output).toContain('"enabled":false');
      expect((await loadConfig()).plugins).not.toContain("probe");
      expect((await cli("config", "probe", "--set", "timeout", "4", "--global")).output).toBe('{"timeout":4}\n');
      expect((await cli("config", "probe", "--set", "timeout", "6")).output).toBe('{"timeout":6}\n');
      expect((await cli("config", "probe", "--unset", "timeout")).output).toBe('{"timeout":4}\n');
      expect((await cli("disable", "probe")).code).toBe(0);
      expect((await cli("inherit", "probe")).code).toBe(0);
      expect((await cli("list", "--json")).output).toContain('"override":null');
      expect((await cli("enable", "../bad", "--yes")).code).toBe(2);
    } finally {
      if (before === undefined) delete process.env.ORCA_CONVERSATION;
      else process.env.ORCA_CONVERSATION = before;
    }
  });
  test("built-in mirror is reported once and a trusted repository collision still surfaces", async () => {
    await makePlugin("mirror");
    const fixture = await loadForCheck(join(paths.plugins, "mirror"), "mirror");
    if (!fixture.ok) throw new Error(fixture.error);
    registerBuiltins([
      {
        name: "mirror",
        dir: "builtins/mirror",
        index: async () => ({ default: fixture.data.plugin }),
        ui: null,
        background: null,
      },
    ]);
    try {
      const repo = join(home.path(), "repo");
      const other = join(repo, ".orca", "plugins", "mirror");
      await mkdir(other, { recursive: true });
      await writeFile(join(other, "index.ts"), "throw Error('shadow plugin should not execute')");
      const result = await availablePlugins(repo, true);
      expect(result.plugins.get("mirror")?.source).toBe("builtin");
      expect(result.problems.map((p) => p.dir)).toEqual([other]);
    } finally {
      registerBuiltins([]);
    }
  });

  test("enable groups new approvals and prints one confirmation for the requested plugins", async () => {
    const a = "brief-one", b = "brief-two", c = "brief-three";
    for (const name of [a, b, c]) await makePlugin(name);
    expect((await cli("enable", a, "--global", "--yes")).code).toBe(0);

    const prompts: string[] = [];
    let output = "";
    const args = ["enable", a, b, c, b, "--global"];
    const run = (allow: boolean) => runPlugin(args, line => { output += line; }, async question => {
      prompts.push(question);
      return allow;
    }, true);

    expect(await run(false)).toBe(1);
    expect((await loadConfig()).plugins).not.toContain(b);
    expect(output).toBe("Cancelled.\n");
    output = "";
    expect(await run(true)).toBe(0);
    const question = "Allow brief-two and brief-three to run with your permissions?";
    expect(prompts).toEqual([question, question]);
    expect(output).toBe("Enabled brief-one, brief-two, and brief-three globally.\n" + RESTART);
    const alreadyApproved = await cli(...args);
    expect(alreadyApproved).toEqual({ code: 0, output });
  });

  test("a batch validates its names and selected versions before changing enablement", async () => {
    const name = "brief-changed";
    const dir = await makePlugin(name);
    expect((await cli("enable", name, "missing-plugin", "--global", "--yes")).code).toBe(1);
    expect((await cli("enable", name, "brief-two", "--from", dir, "--yes")).code).toBe(2);
    expect(await runPlugin(["enable", name, "--global"], () => {}, async () => {
      await writeFile(join(dir, "note.txt"), "changed while waiting for approval");
      return true;
    }, true)).toBe(1);
    const config = await loadConfig();
    expect(config.plugins).not.toContain(name);
    expect(config.approved.some(pin => pin.startsWith(name+"@"))).toBe(false);
  });

  test("update re-approves a changed plugin and leaves every scope's on/off alone", async () => {
    registerBuiltins([]);
    const name = "brief-update";
    const dir = await makePlugin(name);
    expect((await cli("enable", name, "--global", "--yes")).code).toBe(0);
    const conversation = await createConversation(home.path(), "upd");
    const bubble = await ensureBubble(conversation.id);
    if (!bubble.ok) throw new Error(bubble.error);
    expect((await cli("disable", name, "--bubble", bubble.data.id)).code).toBe(0);
    const before = await loadConfig();
    expect((await cli("update", name)).output).toBe(`${name} is up to date\n`);
    await writeFile(join(dir, "note.txt"), "edited in place");
    expect((await availablePlugins(null, false)).problems.find(p => p.name === name)?.problem).toBe(`not approved (changed): run orca plugin update ${name}`);
    expect(await cli("update", name)).toEqual({ code: 3, output: `Approval needed for ${name}. Use --yes to approve.\n` });
    expect((await cli("update", name, "--yes")).output).toBe(`Updated ${name}.\n${RESTART}`);
    const after = await loadConfig();
    expect(after.plugins).toEqual(before.plugins);
    expect(after.approved.filter(pin => pin.startsWith(name + "@"))).toHaveLength(1);
    expect(after.approved).not.toEqual(before.approved);
    expect((await availablePlugins(null, false)).plugins.has(name)).toBe(true);
    const listed = (await cli("list", "--bubble", bubble.data.id, "--json")).output;
    expect(listed).toContain(`"name":"${name}","enabled":false,"override":"off"`);
    expect((await cli("list", "--global", "--json")).output).toContain(`"name":"${name}","enabled":true,"override":null`);
    expect((await cli("update", name, "--yes")).output).toBe(`${name} is up to date\n`);
  });

  test("update --from copies the folder and refuses new, built-in and misused names", async () => {
    registerBuiltins([]);
    const name = "brief-copied";
    await makePlugin(name);
    expect((await cli("enable", name, "--global", "--yes")).code).toBe(0);
    const work = join(home.path(), "work", name);
    await mkdir(work, { recursive: true });
    await writeFile(join(work, "index.ts"), pluginTemplate(name)["index.ts"] ?? "");
    await writeFile(join(work, "extra.txt"), "new file");
    expect((await cli("update", name, "--from", work, "--yes")).output).toBe(`Updated ${name}.\n${RESTART}`);
    expect(await Bun.file(join(paths.plugins, name, "extra.txt")).text()).toBe("new file");
    expect((await cli("update", name, "--from", work, "--yes")).output).toBe(`${name} is up to date\n`);
    expect((await loadConfig()).plugins).toContain(name);

    const fresh = await cli("update", "brief-never", "--yes");
    expect(fresh.code).toBe(1);
    expect(fresh.output).toContain("orca plugin enable brief-never");
    const fixture = await loadForCheck(join(paths.plugins, name), name);
    if (!fixture.ok) throw new Error(fixture.error);
    registerBuiltins([{ name: "core-one", dir: "builtins/core-one", index: async () => ({ default: fixture.data.plugin }), ui: null, background: null }]);
    try {
      expect(await cli("update", "core-one")).toEqual({ code: 1, output: "core-one is supplied by Orca and updates with orca\n" });
    } finally { registerBuiltins([]); }
    expect((await cli("update", name, "brief-two", "--from", work)).code).toBe(2);
    expect((await cli("update", name, "--global")).code).toBe(2);
    expect((await cli("update", name, "--bubble")).code).toBe(2);
  });

  test("a never-approved plugin still points to enable", async () => {
    registerBuiltins([]);
    await makePlugin("brief-unseen");
    expect((await availablePlugins(null, false)).problems.find(p => p.name === "brief-unseen")?.problem).toBe("not approved (new): run orca plugin enable brief-unseen");
  });
});

describe("orca pull", () => {
  const sink = (): { write: (text: string) => void; isTTY: boolean; text: () => string } => {
    let all = "";
    return { write: text => { all += text; }, isTTY: false, text: () => all };
  };

  test("orca pull prints one line: moved, already up to date, or failed with the old binary kept; a successful pull starts the reload", async () => {
    const reloads: string[] = [];
    const reload = (binary: string): { ok: true; data: string } => { reloads.push(binary); return ok("log"); };
    const moved = sink(), err = sink();
    expect(await pull(moved, err, false, async () => ok({ binary: "/b/orca", from: "a".repeat(40), to: "b".repeat(40) }), reload)).toBe(0);
    expect(moved.text()).toBe(`✓ orca aaaaaaa → bbbbbbb\n`);
    const same = sink();
    expect(await pull(same, err, false, async () => ok({ binary: "/b/orca", from: "c".repeat(40), to: "c".repeat(40) }), reload)).toBe(0);
    expect(same.text()).toBe(`✓ orca ccccccc is already up to date\n`);
    expect(reloads).toEqual(["/b/orca", "/b/orca"]);
    const failed = sink(), failedErr = sink();
    expect(await pull(failed, failedErr, false, async () => fail("harness checkout has dirty or untracked files"), reload)).toBe(1);
    expect(failedErr.text()).toContain("✗ orca pull failed: harness checkout has dirty or untracked files");
    expect(failedErr.text()).toContain("the installed orca was not replaced");
    expect(reloads.length).toBe(2);
  });
});

describe("install:local", () => {
  const binary = (dir: string, text: string): string => { const file = join(dir, `src-${crypto.randomUUID()}`); writeFileSync(file, text); chmodSync(file, 0o755); return file; };

  test("install:local puts orca in ~/.local/bin with a receipt, replaces its own binary, and refuses one it did not install", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "orca-install-")));
    const first = await withInstallation(home, false, installation => installation.replace(binary(home, "one")));
    expect(first).toEqual({ ok: true, data: join(home, ".local", "bin", "orca") });
    expect(readFileSync(join(home, ".local", "bin", "orca"), "utf8")).toBe("one");
    const second = await withInstallation(home, true, installation => installation.replace(binary(home, "two")));
    expect(second.ok).toBe(true);
    expect(readFileSync(join(home, ".local", "bin", "orca"), "utf8")).toBe("two");
    writeFileSync(join(home, ".local", "bin", "orca"), "#!/bin/sh\nexec bun main.ts\n");
    const refused = await withInstallation(home, false, installation => installation.replace(binary(home, "three")));
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.error).toContain("refusing to overwrite unrelated or modified executable");
    const fresh = mkdtempSync(join(tmpdir(), "orca-install-"));
    mkdirSync(join(fresh, ".local", "bin"), { recursive: true });
    writeFileSync(join(fresh, ".local", "bin", "orca"), "#!/bin/sh\n");
    const launcher = await withInstallation(fresh, false, installation => installation.replace(binary(fresh, "x")));
    expect(launcher.ok ? "" : launcher.error).toContain("launcher script you wrote yourself");
  });
});

describe("orca delete", () => {
  const home = tempHome("cli-delete");

  async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [], err: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout), stderr = process.stderr.write.bind(process.stderr);
    process.stdout.write = (chunk: string | Uint8Array): boolean => { out.push(String(chunk)); return true; };
    process.stderr.write = (chunk: string | Uint8Array): boolean => { err.push(String(chunk)); return true; };
    try { return { code: await main(argv), out: out.join(""), err: err.join("") }; } finally { process.stdout.write = stdout; process.stderr.write = stderr; }
  }

  test("orca delete removes a chat with its folder and worktrees; a chat whose delete was interrupted is not listed, refuses orca msg, and orca delete finishes it", async () => {
    const whole = await createConversation(join(home.path(), "whole"), "whole");
    const interrupted = await createConversation(join(home.path(), "interrupted"), "interrupted");
    for (const chat of [whole, interrupted]) mkdirSync(join(paths.worktrees(chat.id), "branch"), { recursive: true });
    expect(await run(["delete", "--conversation", whole.id])).toEqual({ code: 0, out: `deleted ${whole.id}\n`, err: "" });
    expect([paths.conversation(whole.id), paths.worktrees(whole.id)].filter(path => existsSync(path))).toEqual([]);

    expect(await markDeleting(interrupted.id)).toEqual(ok(null));
    expect((await run(["list"])).out).not.toContain(interrupted.id);
    expect(await run(["msg", "are you there", "--conversation", interrupted.id])).toEqual({ code: 1, out: "", err: "orca: interrupted is being deleted and takes no messages\n" });
    expect(await pending(interrupted.id, "orchestrator")).toEqual([]);
    expect(await run(["delete", "--conversation", interrupted.id])).toEqual({ code: 0, out: `deleted ${interrupted.id}\n`, err: "" });
    expect([paths.conversation(interrupted.id), paths.worktrees(interrupted.id)].filter(path => existsSync(path))).toEqual([]);
    expect(await run(["delete", "--conversation", interrupted.id])).toEqual({ code: 1, out: "", err: `orca: no conversation ${interrupted.id}\n` });
  });
});

describe("orca logout gemini", () => {
  const home = tempHome("cli-gemini");

  test("CLI logout is limited to the requested Gemini subscription alias", async () => {
    const logout = command("logout");
    if (logout === null) throw new Error("missing logout command");
    const chat = await createConversation(home.path(), "logout");
    const config = await loadConfig();
    await selectAntigravityProfile("work", false, async () => ok(null), null);
    await selectAntigravityProfile("personal", false, async () => ok(null), null);
    const messages: string[] = [];
    const write = (s: string) => { messages.push(s); };
    for (const provider of ["anthropic", "openai", "google"]) {
      expect(await runCommand(logout, [provider, "work", "--conversation", chat.id], write, write)).toBe(1);
      expect(messages.at(-1)).toContain("usage: /logout gemini");
    }
    expect((await readAntigravityProfiles()).profiles).toEqual(["personal", "work"]);
    expect(await runCommand(logout, ["gemini", "work", "--conversation", chat.id], write, write)).toBe(0);
    expect(messages.at(-1)).toContain("removed saved gemini:work");
    expect(await readAntigravityProfiles()).toEqual({ profiles: ["personal"], selected: "personal" });
    expect(await loadConfig()).toEqual(config);
    expect(await readConversation(chat.id)).toEqual(chat);
  });
});

describe("API-key accounts", () => {
  const home = tempHome("cli-api-keys");

  test.each([
    ["openrouter", ["acme/new:free", "acme/new:batch", "anthropic/claude-sonnet-4.5:free", "openai/gpt-5", "anthropic/claude-sonnet-4.5"], "anthropic/claude-sonnet-4.5"],
    ["openrouter", ["acme/new:free", "openai/gpt-5:batch", "openai/gpt-5"], "openai/gpt-5"],
    ["openrouter", ["acme/new:free", "acme/other"], "acme/other"],
    ["openrouter", ["acme/new:free"], "acme/new:free"],
    ["openai", ["o3-deep-research", "gpt-5-pro", "gpt-5.1-preview", "gpt-5", "gpt-4.1"], "gpt-5"],
    ["openai", ["gpt-5-pro"], "gpt-5-pro"],
    ["anthropic", ["claude-new", "claude-old"], "claude-new"],
    ["openai", [], undefined],
  ] satisfies [ProviderName, string[], string | undefined][])("a %s key account starts on a sensible model from %p", (name, offered, expected) => {
    expect(defaultModel(name, offered)).toBe(expected);
  });

  test("login openrouter --key checks and saves the key, selects it for the chat, /model lists OpenRouter models, effort is refused and logout removes it", async () => {
    const run = (name: string) => {
      const found = command(name)?.run ?? null;
      if (found === null) throw new Error(`missing ${name} command`);
      return found;
    };
    const chat = await createConversation(home.path(), "keys");
    const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
        if (request.url === "https://openrouter.ai/api/v1/key") return request.headers.get("authorization") === "Bearer sk-or-good" ? Response.json({ data: {} }) : Response.json({}, { status: 401 });
        if (request.url.startsWith("https://openrouter.ai/api/v1/models")) return Response.json({ data: [
          { id: "acme/fresh:free", supported_parameters: ["tools"] },
          { id: "acme/coder", context_length: 100000, supported_parameters: ["tools"] },
          { id: "acme/chat-only", supported_parameters: ["temperature"] },
        ] });
        return new Response("unexpected", { status: 500 });
      }, { preconnect: fetch.preconnect },
    ));
    try {
      const written: string[] = [];
      const ctx = (key: string): CommandContext => ({ ...cliContext(chat.id, home.path(), text => { written.push(text); }), secret: async () => ok(key) });
      expect(await run("login")(["openrouter", "work", "--key"], ctx("sk-or-bad"))).toEqual(fail("OpenRouter rejected this API key; nothing was saved."));
      expect(existsSync(join(paths.runtime, "auth", "api-keys", "openrouter", "work.json"))).toBe(false);
      const saved = await run("login")(["openrouter", "work", "--key"], ctx("sk-or-good"));
      expect(saved).toEqual(ok("signed in to openrouter:work; using openrouter:work; the model changed from claude-sonnet-5-5 to acme/coder (model picks another)"));
      expect(written.join("")).not.toContain("sk-or-good");
      expect((await readConversation(chat.id))?.model).toBe("acme/coder");
      expect((await loadConfig()).openrouterAccount).toBe("work");
      expect((await loadConfig()).account).toBe("");
      expect(await modelChoices("acme/coder")).toEqual(ok([
        { value: "acme/fresh:free", label: "acme/fresh:free", detail: "openrouter", current: false },
        { value: "acme/coder", label: "acme/coder", detail: "openrouter", current: true },
      ]));
      expect(await run("accounts")(["openrouter:work"], ctx(""))).toEqual(ok("using openrouter:work from the next request"));
      expect(await run("model")(["acme/retired"], ctx(""))).toEqual(ok("model acme/retired from the next request"));
      expect(await run("accounts")(["openrouter:work"], ctx(""))).toEqual(ok("using openrouter:work from the next request; acme/retired is not in this key's model list, pick one with /model"));
      expect(await run("model")(["acme/coder"], ctx(""))).toEqual(ok("model acme/coder from the next request"));
      expect(await run("effort")(["high"], ctx(""))).toEqual(fail("OpenRouter accounts do not support reasoning effort. Use /model to choose a model."));
      expect(await run("fast")(["on"], ctx(""))).toEqual(fail("OpenRouter accounts do not support fast mode. Use /model to choose a model."));
    } finally { mock.mockRestore(); }
    const messages: string[] = [];
    const write = (s: string) => { messages.push(s); };
    const logout = command("logout");
    if (logout === null) throw new Error("missing logout command");
    expect(await runCommand(logout, ["openrouter", "work", "--conversation", chat.id], write, write)).toBe(0);
    expect(messages.at(-1)).toBe("removed API-key account openrouter:work\n");
    expect(await runCommand(logout, ["openrouter", "work", "--conversation", chat.id], write, write)).toBe(1);
    expect(messages.at(-1)).toContain("no API-key account openrouter:work");
  });
});
