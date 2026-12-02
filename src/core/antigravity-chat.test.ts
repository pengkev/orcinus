import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { selectAntigravityProfile } from "../api/auth/antigravity-profiles";
import { paths } from "../config";
import { tempHome } from "../test/home";
import { createConversation, readConversation, saveConversation, type Conversation } from "./conversations";
import { checkAntigravityDaemon, say } from "./daemon/client";
import { ANTIGRAVITY_REVISION, lockPath, request, takeCommands } from "./daemon/channel";
import { runDaemon } from "./daemon/daemon";
import { runHeadless } from "./headless";
import { pending, put } from "./inbox";
import { tryStorageLock } from "./lock";
import { openTranscript } from "./transcript";
import { setTrust } from "./trust";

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
