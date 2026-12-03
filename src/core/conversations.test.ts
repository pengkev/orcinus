import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account } from "../api/auth/accounts";
import { saveApiKey } from "../api/auth";
import { selectAntigravityProfile } from "../api/auth/antigravity-profiles";
import { defaults, fail, ok, paths, saveConfig } from "../config";
import { tempHome } from "../test/home";
import { ensureBubble, ensureDataDirs, pluginData, writeNode } from "./bubbles";
import { cleanStorage } from "./clean";
import { conversationRemains, createConversation, deleteConversation, listConversations, markDeleting, readConversation, saveConversation } from "./conversations";
import { ensureDaemon, say } from "./daemon/client";
import { runDaemon } from "./daemon/daemon";
import { INPUT_HISTORY_LIMIT, readInputHistory, recordInput, remember } from "./input-history";
import { removeConversation } from "./lifecycle";
import { definePlugin, noHooks, registerBuiltins } from "./plugins";
import { archiveDue, purgeExpired } from "./retention";
import { isRepository, pruneWorktrees } from "./runner/worktree";
import { requestSettings, resolveModel } from "./session";
import { effortChoices, fastChoices, recentModels, selectedAccount, selectSubscription, setEffort, setFast, setModel, useAccount } from "./settings";
import { archiveItems, restoreItems, shelfEntry } from "./shelf";
import { setTrust, trustState } from "./trust";
import type { Role } from "./types";

describe("conversation records", () => {
  test("a chat saved before effort and fast existed still loads, with neither set", async () => {
    const id = "c-0a1b2c3d";
    await mkdir(paths.conversation(id), { recursive: true });
    await Bun.write(paths.meta(id), JSON.stringify({ id, name: "old", directory: "/work/old", bubble: null, model: null, createdAt: "2026-11-22T23:15:58.179Z" }));
    const read = await readConversation(id);
    expect(read).toEqual({ id, name: "old", directory: "/work/old", bubble: null, noBubble: false, model: null, antigravity: null, effort: null, fast: false, createdAt: "2026-11-22T23:15:58.179Z" });
    expect((await listConversations()).map(c => c.id)).toContain(id);
  });
});

describe("a chat's model, effort and fast mode", () => {
  const home = tempHome("settings");

  test("workers use the configured worker model without the chat's effort and fast mode, and an explicit model still wins", async () => {
    const catalog = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      async () => Response.json({ error: "offline" }, { status: 503 }),
      { preconnect: fetch.preconnect },
    ));
    try {
      const accepted = async (): Promise<Response> => Response.json({ data: [] });
      expect(await saveApiKey("anthropic", "work", "sk-ant-test", accepted, null)).toEqual(ok(null));
      expect(await saveApiKey("openrouter", "work", "sk-or-test", accepted, null)).toEqual(ok(null));
      await saveConfig({ account: "work", openrouterAccount: "work", workerModel: " anthropic/claude-sonnet-4.5 " });
      const chat = await createConversation(home.path(), null);
      const effort = await setEffort({ ...chat, model: "claude-opus-5-5" }, "xhigh");
      if (!effort.ok) throw new Error(effort.error);
      const tuned = await setFast(effort.data, true);
      if (!tuned.ok) throw new Error(tuned.error);
      const chosen = await setModel(tuned.data, "claude-opus-5-5");
      if (!chosen.ok) throw new Error(chosen.error);
      const resolved = async (override: string | null, role: Role) => {
        const result = await resolveModel(chat.id, override, role);
        if (!result.ok) throw new Error(result.error);
        return { model: result.data.model, account: result.data.provider.account, settings: result.data.settings };
      };
      expect(await resolved(null, "orchestrator")).toEqual({ model: "claude-opus-5-5", account: "anthropic:work", settings: { effort: "xhigh", fast: true } });
      expect(await resolved(null, "worker")).toEqual({ model: "anthropic/claude-sonnet-4.5", account: "openrouter:work", settings: null });
      expect((await resolved("claude-opus-5-5", "worker")).model).toBe("claude-opus-5-5");
      await saveConfig({ workerModel: "" });
      expect(await resolved(null, "worker")).toEqual({ model: "claude-opus-5-5", account: "anthropic:work", settings: { effort: "xhigh", fast: true } });
    } finally {
      catalog.mockRestore();
      await saveConfig({ account: defaults.account, openrouterAccount: defaults.openrouterAccount, workerModel: defaults.workerModel });
    }
  });

  test("choices mark the chat's current value, default when nothing is saved", () => {
    expect(effortChoices("claude-opus-5-5", null).filter(c => c.current).map(c => c.value)).toEqual(["default"]);
    expect(effortChoices("claude-opus-5-5", "high").filter(c => c.current).map(c => c.value)).toEqual(["high"]);
    expect(fastChoices(true).filter(c => c.current).map(c => c.label)).toEqual(["on"]);
    expect(recentModels(["a", "b", "c", "d", "e", "f", "g", "h"], "h")).toEqual(["a", "b", "c", "d", "e", "f", "h"]);
  });

  test("switching model keeps the effort and fast mode it supports and drops the rest", async () => {
    const chat = await createConversation(home.path(), null);
    const effort = await setEffort({ ...chat, model: "claude-opus-5-5" }, "xhigh");
    if (!effort.ok) throw new Error(effort.error);
    const tuned = await setFast(effort.data, true);
    if (!tuned.ok) throw new Error(tuned.error);
    const kept = await setModel(tuned.data, "claude-fable-5");
    expect(kept.ok && { effort: kept.data.effort, fast: kept.data.fast }).toEqual({ effort: "xhigh", fast: false });
    const moved = await setModel(tuned.data, "claude-sonnet-4-6");
    expect(moved.ok && { effort: moved.data.effort, fast: moved.data.fast }).toEqual({ effort: null, fast: false });
    expect((await readConversation(chat.id))?.model).toBe("claude-sonnet-4-6");
    expect((await setFast({ ...chat, model: "claude-sonnet-4-6" }, true)).ok).toBe(false);
  });

  test("each request sends the chat's effort and fast mode when the model supports them", () => {
    expect(requestSettings("claude-opus-5-5", "high", true)).toEqual({ effort: "high", fast: true });
    expect(requestSettings("claude-opus-5-5", null, false)).toBeNull();
    expect(requestSettings("claude-sonnet-5-5", "high", true)).toEqual({ effort: "high" });
  });
});

describe("input history", () => {
  tempHome("input-history");

  test("remember skips consecutive duplicates and blank input, and keeps only the newest entries", () => {
    expect(remember(["a"], "a")).toEqual(["a"]);
    expect(remember(["a", "b"], "a")).toEqual(["a", "b", "a"]);
    expect(remember(["a"], "  ")).toEqual(["a"]);
    expect(remember(["a", "b", "c"], "d", 3)).toEqual(["b", "c", "d"]);
  });

  test("input history persists per conversation, bounded", async () => {
    expect(await readInputHistory("c-00000001")).toEqual([]);
    await recordInput("c-00000001", "hello");
    await recordInput("c-00000001", "/clear-chat");
    await recordInput("c-00000001", "/clear-chat");
    expect(await readInputHistory("c-00000001")).toEqual(["hello", "/clear-chat"]);
    expect(await readInputHistory("c-00000002")).toEqual([]);
    for (let i = 0; i < INPUT_HISTORY_LIMIT + 5; i++) await recordInput("c-00000003", `m${i}`);
    const kept = await readInputHistory("c-00000003");
    expect(kept.length).toBe(INPUT_HISTORY_LIMIT);
    expect(kept.at(-1)).toBe(`m${INPUT_HISTORY_LIMIT + 4}`);
  });
});

describe("folder trust", () => {
  let home = "";
  const saved = process.env.ORCA_HOME;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "orca-trust-")); process.env.ORCA_HOME = home; });
  afterEach(() => { if (saved === undefined) delete process.env.ORCA_HOME; else process.env.ORCA_HOME = saved; rmSync(home, { recursive: true, force: true }); });

  test("every folder is trusted unless it was untrusted, and trust undoes that", async () => {
    const dir = join(home, "repo");
    expect(await trustState(dir)).toBe("trusted");
    await setTrust(dir, false);
    expect(await trustState(dir)).toBe("untrusted");
    expect(await trustState(join(dir, "sub"))).toBe("untrusted");
    await setTrust(dir, true);
    expect(await trustState(dir)).toBe("trusted");
  });
});

describe("archiving and purging", () => {
  tempHome("retention");
  const DAY = 86_400_000;
  const NOW = Date.parse("2026-11-22T12:00:00Z");
  const purged: string[] = [];
  const items = [
    { id: "old", at: new Date(NOW - 8 * DAY).toISOString() },
    { id: "fresh", at: new Date(NOW - 2 * DAY).toISOString() },
    { id: "kept", at: new Date(NOW - 30 * DAY).toISOString() },
  ];
  const plugin = definePlugin({
    name: "keeper", description: "test", tools: [], prompt: [], skills: [], storage: [], hooks: noHooks(), guard: [], bundles: [], provides: [], uses: [], emits: [], on: [], ui: null, background: null,
    retention: [{ tab: "things", archiveAfterDays: 7, purgeAfterDays: 14, settled: async () => items, locate: async () => null,
      purge: async ids => { purged.push(...ids); } }],
  });

  test("settled items are archived after their days (not ones the user restored); orca clean removes items archived past the purge days, previewing first", async () => {
    registerBuiltins([{ name: "keeper", dir: mkdtempSync(join(tmpdir(), "orca-keeper-")), index: async () => ({ default: plugin }), ui: null, background: null }]);
    await saveConfig({ plugins: ["keeper"] });
    const chat = await createConversation(mkdtempSync(join(tmpdir(), "orca-retention-")), "chat");
    await restoreItems(chat.id, "keeper/things", ["kept"], new Date(NOW - DAY).toISOString());

    expect((await archiveDue(chat.id, NOW, false)).map(c => c.disposition)).toEqual(["would archive: keeper things old, settled over 7 days ago"]);
    expect((await shelfEntry(chat.id, "keeper/things")).archived).toEqual({});
    await archiveDue(chat.id, NOW, true);
    expect(Object.keys((await shelfEntry(chat.id, "keeper/things")).archived)).toEqual(["old"]);
    expect(await archiveDue(chat.id, NOW, true)).toEqual([]);

    expect(await purgeExpired(chat.id, NOW + 13 * DAY, true)).toEqual([]);
    const later = NOW + 15 * DAY;
    expect((await purgeExpired(chat.id, later, false)).map(c => c.disposition)).toEqual(["would remove: archived keeper things old, archived over 14 days ago"]);
    expect(purged).toEqual([]);
    await purgeExpired(chat.id, later, true);
    expect(purged).toEqual(["old"]);
    expect((await shelfEntry(chat.id, "keeper/things")).archived).toEqual({});

    await archiveItems(chat.id, "keeper/things", ["fresh"], new Date(Date.now() - 20 * DAY).toISOString());
    const preview = await cleanStorage(false);
    expect(preview.map(c => c.disposition)).toContain("would remove: archived keeper things fresh, archived over 14 days ago");
    expect(purged).toEqual(["old"]);
    await cleanStorage(true);
    expect(purged).toEqual(["old", "fresh"]);
    await saveConfig({ plugins: [] });
  });
});

describe("orca clean", () => {
  const home = tempHome("clean");

  test("clean removes folders and worktrees deleted conversations left, and empty unattached bubbles; keeps dirty worktrees and bubbles with memory; --preview removes nothing", async () => {
    const kept = await createConversation(home.path(), "keeper");
    const stray = join(paths.conversations, "c-00000001");
    mkdirSync(join(stray, "data"), { recursive: true });
    const repo = join(home.path(), "repo");
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]): void => { Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd }); };
    git(repo, "init", "-q", "-b", "main"); writeFileSync(join(repo, "a"), "a"); git(repo, "add", "a"); git(repo, "commit", "-qm", "a");
    const gone = "c-00000002";
    const cleanTree = join(paths.worktrees(gone), "done"), dirtyTree = join(paths.worktrees(gone), "wip");
    mkdirSync(paths.worktrees(gone), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "done", cleanTree); git(repo, "worktree", "add", "-q", "-b", "wip", dirtyTree);
    writeFileSync(join(dirtyTree, "draft"), "unsaved");
    const memory = await createConversation(home.path(), "memory");
    const full = await ensureBubble(memory.id);
    const emptyChat = await createConversation(home.path(), "empty");
    const empty = await ensureBubble(emptyChat.id);
    expect(full.ok && empty.ok).toBe(true);
    if (!full.ok || !empty.ok) return;
    expect((await writeNode(full.data.id, { node: "decisions/keep", title: "keep", summary: "kept", keywords: [], add: [{ text: "a decision", sources: [] }], retire: [], revision: null }, "test")).ok).toBe(true);
    await deleteConversation(memory.id);
    await deleteConversation(emptyChat.id);

    const preview = await cleanStorage(false);
    const said = preview.map(c => c.disposition).join("\n");
    expect(said).toContain("would remove: conversation \"c-00000001\"");
    expect(said).toContain("would remove: worktree done");
    expect(said).toContain("kept: worktree wip has uncommitted changes");
    expect(said).toContain(`would remove: bubble "${empty.data.name}" is empty`);
    expect(said).not.toContain(`bubble "${full.data.name}"`);
    expect(existsSync(stray) && existsSync(cleanTree)).toBe(true);

    await cleanStorage(true);
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(cleanTree)).toBe(false);
    expect(existsSync(join(dirtyTree, "draft"))).toBe(true);
    expect(existsSync(paths.bubble(full.data.id))).toBe(true);
    expect(existsSync(paths.bubble(empty.data.id))).toBe(false);
    expect(existsSync(paths.meta(kept.id))).toBe(true);
  });
});

describe("removing a conversation", () => {
  const home = tempHome("worktree");

  test("a conversation whose folder is gone is still deleted, and git is never started in a missing folder", async () => {
    const gone = join(home.path(), "deleted-project");
    expect(await isRepository(gone)).toBe(false);
    await pruneWorktrees(gone);
    const conversation = await createConversation(gone, null);
    const removed = await removeConversation(conversation.id, () => {});
    expect(removed).toEqual({ ok: true, data: null });
    expect(await readConversation(conversation.id)).toBeNull();
  });

  test("a chat being deleted leaves the lists, takes no message and gets no daemon; once removed, nothing brings its folder back", async () => {
    const chat = await createConversation(join(home.path(), "doomed-project"), "doomed");
    expect((await pluginData(chat.id, "notes", "conversation")).ok).toBe(true);
    mkdirSync(join(paths.worktrees(chat.id), "branch"), { recursive: true });
    expect(await markDeleting(chat.id)).toEqual(ok(null));

    expect((await listConversations()).map(c => c.id)).not.toContain(chat.id);
    expect(await ensureDaemon(chat.id, null)).toEqual(fail(`conversation ${chat.id} is being deleted`));
    await expect(say(chat.id, "hello", [], "steer")).rejects.toThrow("doomed is being deleted and takes no messages");
    const logged: string[] = [];
    expect(await runDaemon({ conversation: chat.id, run: "run-1", exitWhenIdle: true, model: null, log: text => { logged.push(text); } })).toBe(1);
    expect(logged).toEqual([`conversation ${chat.id} is being deleted\n`]);
    expect([paths.runs(chat.id), paths.inboxes(chat.id), paths.daemon(chat.id)].filter(path => existsSync(path))).toEqual([]);

    expect(await removeConversation(chat.id, () => {})).toEqual(ok(null));
    expect(await conversationRemains(chat.id)).toEqual([]);
    const missing = fail(`no conversation ${chat.id}`);
    expect(await ensureDataDirs(chat.id)).toEqual(missing);
    for (const scope of ["conversation", "bubble", "global"] as const) expect(await pluginData(chat.id, "notes", scope)).toEqual(missing);
    expect(await ensureDaemon(chat.id, null)).toEqual(missing);
    await expect(say(chat.id, "hello", [], "steer")).rejects.toThrow(missing.error);
    expect(await removeConversation(chat.id, () => {})).toEqual(missing);
    expect(existsSync(paths.conversation(chat.id))).toBe(false);
  });

  test("a removal that fails says what is left and how to finish; the chat stays out of the lists, and deleting it again finishes", async () => {
    const chat = await createConversation(join(home.path(), "stuck-project"), "stuck");
    const locked = join(paths.logs(chat.id), "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "agent.log"), "still open");
    mkdirSync(join(paths.worktrees(chat.id), "branch"), { recursive: true });
    chmodSync(locked, 0o500);
    const failed = await removeConversation(chat.id, () => {}).finally(() => { chmodSync(locked, 0o700); });
    expect(failed.ok ? "" : failed.error).toStartWith(`chat folder left; finish with: orca delete --conversation ${chat.id} (`);
    expect(await conversationRemains(chat.id)).toEqual(["chat folder"]);
    expect((await listConversations()).map(c => c.id)).not.toContain(chat.id);
    expect((await ensureDaemon(chat.id, null)).ok).toBe(false);

    expect(await removeConversation(chat.id, () => {})).toEqual(ok(null));
    expect(await conversationRemains(chat.id)).toEqual([]);
  });
});

describe("Google subscription settings", () => {
  const home = tempHome("antigravity-settings");

  test("choosing an API account restores the conversation’s previous API model and settings", async () => {
    const initial = await createConversation(home.path(), "switch back");
    const apiChat = { ...initial, model: "claude-sonnet-5-5", effort: "high", fast: false };
    const subscription = { ...apiChat, antigravity: { profile: "work", model: "sample-low" } };
    await saveConversation(subscription);
    const account: Account = { provider: "anthropic", profile: "claude-work", id: "anthropic:claude-work", ok: true, active: false, source: "Claude subscription" };
    const result = await useAccount(subscription, account);
    expect(result.ok && result.data.conversation).toEqual(apiChat);
    expect(await readConversation(initial.id)).toEqual(apiChat);
    expect(await selectedAccount(apiChat.model)).toEqual({ provider: "anthropic", profile: "claude-work" });
  });

  test("Gemini reconciliation preserves concurrent chat changes and a newer model choice", async () => {
    const bin = mkdtempSync(join(home.path(), "agy-"));
    const started = join(bin, "started");
    const release = join(bin, "release");
    writeFileSync(join(bin, "agy"), `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
if (process.argv[2] !== "models") process.exit(1);
if (!existsSync(${JSON.stringify(started)})) {
  writeFileSync(${JSON.stringify(started)}, "");
  while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
}
console.log("current-model\\tCurrent model");
`, { mode: 0o700 });
    const before = process.env.PATH;
    const chat = { ...await createConversation(home.path(), "before"), antigravity: { profile: "work", model: "retired-model" } };
    await saveConversation(chat);
    try {
      process.env.PATH = bin + ":" + (before ?? "");
      expect(await selectAntigravityProfile("work", false, async () => ok(null), null)).toEqual(ok("work"));
      const pending = selectSubscription(chat, "work", null);
      for (let i = 0; i < 100 && !existsSync(started); i++) await Bun.sleep(10);
      expect(existsSync(started)).toBe(true);
      await saveConversation({ ...chat, name: "renamed" });
      const changed = await setModel(chat, "current-model");
      expect(changed.ok && changed.data.name).toBe("renamed");
      writeFileSync(release, "");
      const result = await pending;
      expect(result.ok ? "unexpected success" : result.error).toContain("Kept the newer selection");
      expect(await readConversation(chat.id)).toEqual({ ...chat, name: "renamed", antigravity: { profile: "work", model: "current-model" } });
    } finally {
      writeFileSync(release, "");
      if (before === undefined) delete process.env.PATH; else process.env.PATH = before;
    }
  });
});
