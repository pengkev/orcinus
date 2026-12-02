import { expect, test } from "bun:test";
import { loadConfig, ok } from "../config";
import { readAntigravityProfiles, selectAntigravityProfile } from "../api/auth/antigravity-profiles";
import { command } from "../core/commands";
import { createConversation, readConversation } from "../core/conversations";
import { tempHome } from "../test/home";
import { runCommand } from "./commands";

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
