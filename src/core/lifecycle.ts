import { readBubble, renameBubble } from "./bubbles";
import { conversationRemains, deleteConversation, markDeleting, readConversation, saveConversation, type Conversation } from "./conversations";
import { stopDaemon } from "./daemon/client";
import { z } from "zod";
import { rm } from "node:fs/promises";
import { hostCall, stopHost } from "./host/client";
import { socketFile } from "./host/where";
import { stopAgent } from "./runner/runtime";
import { listRuns, live } from "./runner/runs";
import { pruneWorktrees } from "./runner/worktree";
import { errorMessage, fail, ok, type Result } from "../config";

export async function runBackgroundHooks(conversation: string, which: "stop" | "remove", log: (text: string) => void): Promise<void> {
  if (await readConversation(conversation) === null) return;
  const done = await hostCall(conversation, "lifecycle", { which }, z.array(z.string()));
  if (!done.ok) { log(`plugins ${which}: ${done.error}\n`); return; }
  for (const note of done.data) log(`${note}\n`);
}

export const NAME_MAX = 60;

export function nameProblem(name: string): string | null {
  if (name.length === 0) return "a name cannot be empty";
  if (name.length > NAME_MAX) return `a name is at most ${NAME_MAX} characters`;
  return /[\u0000-\u001f\u007f]/.test(name) ? "a name cannot hold control characters" : null;
}

export async function renameConversation(conversation: string, requested: string): Promise<Result<{ conversation: Conversation; bubble: string | null }>> {
  const name = requested.replace(/\s+/g, " ").trim();
  const problem = nameProblem(name);
  if (problem !== null) return fail(problem);
  const meta = await readConversation(conversation);
  if (meta === null) return fail(`no conversation ${conversation}`);
  const renamed = { ...meta, name };
  await saveConversation(renamed);
  const bubble = meta.bubble === null ? null : await readBubble(meta.bubble);
  if (bubble === null || (bubble.name !== meta.name && bubble.name !== meta.id)) return ok({ conversation: renamed, bubble: null });
  const moved = await renameBubble(bubble.id, name);
  return ok({ conversation: renamed, bubble: moved.ok ? moved.data.name : null });
}

async function unfinished(conversation: string, error: string): Promise<Result<null>> {
  const left = await conversationRemains(conversation);
  return fail(left.length === 0 ? error : `${left.join(" and ")} left; finish with: orca delete --conversation ${conversation} (${error})`);
}

export async function removeConversation(conversation: string, log: (text: string) => void): Promise<Result<null>> {
  const meta = await readConversation(conversation);
  if (meta === null && (await conversationRemains(conversation)).length === 0) return fail(`no conversation ${conversation}`);
  const marked = await markDeleting(conversation);
  if (meta !== null && !marked.ok) return fail(`${meta.name} was not deleted: ${marked.error}`);
  try {
    await stopDaemon(conversation);
    for (const run of await listRuns(conversation)) if (live(run)) await stopAgent(conversation, run.agent);
    await runBackgroundHooks(conversation, "remove", log);
    await stopHost(conversation);
    await rm(socketFile(conversation), { force: true });
    const deleted = await deleteConversation(conversation);
    if (!deleted.ok) return await unfinished(conversation, deleted.error);
    if (meta !== null) await pruneWorktrees(meta.directory);
  } catch (error) { return unfinished(conversation, errorMessage(error)); }
  return ok(null);
}
