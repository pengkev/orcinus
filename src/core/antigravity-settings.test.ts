import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Account } from "../api/auth/accounts";
import { selectAntigravityProfile } from "../api/auth/antigravity-profiles";
import { ok } from "../config";
import { tempHome } from "../test/home";
import { createConversation, readConversation, saveConversation } from "./conversations";
import { selectedAccount, selectSubscription, setModel, useAccount } from "./settings";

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
