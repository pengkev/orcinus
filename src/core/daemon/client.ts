import { fail, ok, type Result } from "../../config";
import { pidAlive } from "../lock";
import { readConversation } from "../conversations";
import { put, withdraw } from "../inbox";
import { launch, selectedRunner } from "../runner/runtime";
import { newRun, readRun, writeRun } from "../runner/runs";
import type { Delivery, Message } from "../types";
import { daemonPid, markReload, readStatus, reloadSummary, request } from "./channel";
import { reloadHost } from "../host/client";

export const STOP_WAIT_MS = 10_000;

export async function ensureDaemon(conversation: string, model: string | null): Promise<Result<number>> {
  const running = await daemonPid(conversation);
  if (running !== null) return ok(running);
  const meta = await readConversation(conversation);
  if (meta === null) return fail(`no conversation ${conversation}`);
  const record = newRun({ conversation, agent: "orchestrator", role: "orchestrator", bundle: "orchestrator", branch: "", runner: (await selectedRunner(conversation)).name });
  await writeRun(record);
  const launched = await launch(record, meta.directory, model === null ? [] : ["--model", model], "daemon");
  if (!launched.ok) return launched;
  for (let i = 0; i < 50; i++) {
    const pid = await daemonPid(conversation);
    if (pid !== null) return ok(pid);
    const run = await readRun(conversation, "orchestrator");
    if (run !== null && run.pid !== null && !pidAlive(run.pid) && i > 5) break;
    await Bun.sleep(100);
  }
  return fail(`the daemon did not start; see ${record.log}`);
}

export async function say(conversation: string, text: string, images: string[], delivery: Delivery): Promise<Message> {
  return put(conversation, "orchestrator", "user", text, { images, delivery });
}

export async function unsay(conversation: string, id: string): Promise<Message | null> {
  return withdraw(conversation, "orchestrator", id);
}

export async function cancel(conversation: string): Promise<void> { await request(conversation, "cancel"); }
export async function compactNow(conversation: string): Promise<void> { await request(conversation, "compact"); }

export async function stopDaemon(conversation: string): Promise<void> {
  const pid = await daemonPid(conversation);
  if (pid === null) return;
  await request(conversation, "stop");
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return;
    await Bun.sleep(100);
  }
  try { process.kill(pid, "SIGTERM"); } catch {}
}

export async function busy(conversation: string): Promise<boolean> {
  const status = await readStatus(conversation);
  return status !== null && status.state === "turn" && pidAlive(status.pid);
}

export async function reloadDaemon(conversation: string, start: (conversation: string) => Promise<Result<number>>): Promise<Result<string>> {
  const reloaded = await reloadHost(conversation);
  if (!reloaded.ok) return fail(`plugin host: ${reloaded.error}`);
  const summary = reloadSummary(reloaded.data.before, reloaded.data.after);
  await markReload(conversation, reloaded.data.before);
  const pid = await daemonPid(conversation);
  const status = await readStatus(conversation);
  if (pid === null || status === null || status.state === "stopped") {
    const started = await start(conversation);
    if (!started.ok) return fail(`daemon: ${started.error}`);
    return ok(summary);
  }
  await request(conversation, "reload");
  return ok(summary);
}
