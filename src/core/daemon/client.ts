import { fail, ok, type Result } from "../../config";
import { pidAlive } from "../lock";
import { deleting, readConversation } from "../conversations";
import { put, withdraw } from "../inbox";
import { launch, selectedRunner } from "../runner/runtime";
import { newRun, readRun, writeRun } from "../runner/runs";
import type { Delivery, Message } from "../types";
import { ANTIGRAVITY_REVISION, claimStart, daemonPid, readStatus, reloadSummary, request, startInFlight } from "./channel";

export const STOP_WAIT_MS = 10_000;
export const RELOAD_WAIT_MS = 20_000;
export const DAEMON_START_MS = 120_000;
const DAEMON_BOOT_MS = 5000;

export async function checkAntigravityDaemon(conversation: string, selecting: boolean): Promise<Result<null>> {
  let retiring: string | null = null;
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline) {
    const running = await daemonPid(conversation);
    if (running === null) return ok(null);
    const status = await readStatus(conversation);
    if (status === null || status.pid !== running)
      return fail("Another Orca process holds this conversation. Wait for it to finish starting or exit, then try again.");
    if (retiring !== status.run) {
      if (status.state === "stopped") return fail("This chat is stopping. Try again in a moment.");
      if (selecting && status.state === "turn") return fail("Wait for this chat’s current turn to finish before switching to Gemini.");
      if (status.antigravity && status.antigravityRevision >= ANTIGRAVITY_REVISION) return ok(null);
      if (status.state === "turn") return fail("This chat is finishing a turn in an older Orca process. Send your message again when it finishes.");
      await request(conversation, "stop", status.run);
      retiring = status.run;
    }
    await Bun.sleep(100);
  }
  return fail("The older Orca process is still finishing. Try again after it exits.");
}

export async function ensureDaemon(conversation: string, model: string | null): Promise<Result<number>> {
  if (await deleting(conversation)) return fail(`conversation ${conversation} is being deleted`);
  const running = await daemonPid(conversation);
  if (running !== null) return ok(running);
  const meta = await readConversation(conversation);
  if (meta === null) return fail(`no conversation ${conversation}`);
  return startOnce(conversation, meta.directory, model, DAEMON_START_MS);
}

export async function startOnce(conversation: string, directory: string, model: string | null, startMs: number): Promise<Result<number>> {
  const release = await claimStart(conversation);
  if (release === null) return joinStart(conversation, startMs + 2 * DAEMON_BOOT_MS);
  try { return await startDaemon(conversation, directory, model, startMs); } finally { await release(); }
}

async function startDaemon(conversation: string, directory: string, model: string | null, startMs: number): Promise<Result<number>> {
  const running = await daemonPid(conversation);
  if (running !== null) return ok(running);
  const record = newRun({ conversation, agent: "orchestrator", role: "orchestrator", bundle: "orchestrator", branch: "", runner: (await selectedRunner(conversation)).name });
  await writeRun(record);
  const launched = await within(launch(record, directory, model === null ? [] : ["--model", model], "daemon"), startMs);
  if (launched === null) return fail(`the ${record.runner} runner did not start the daemon within ${Math.round(startMs / 1000)} s; see ${record.log}`);
  if (!launched.ok) return launched;
  for (let i = 0; i < DAEMON_BOOT_MS / 100; i++) {
    const pid = await daemonPid(conversation);
    if (pid !== null) return ok(pid);
    const run = await readRun(conversation, "orchestrator");
    if (run !== null && run.pid !== null && !pidAlive(run.pid) && i > 5) break;
    await Bun.sleep(100);
  }
  return fail(`the daemon did not start; see ${record.log}`);
}

async function joinStart(conversation: string, waitMs: number): Promise<Result<number>> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const pid = await daemonPid(conversation);
    if (pid !== null) return ok(pid);
    if (!await startInFlight(conversation)) {
      const late = await daemonPid(conversation);
      return late !== null ? ok(late) : fail(`another start of this chat's daemon ended without a daemon; see ${(await readRun(conversation, "orchestrator"))?.log ?? "the orchestrator log"}`);
    }
    if (Date.now() >= deadline) return fail(`another process is still starting this chat's daemon after ${Math.round(waitMs / 1000)} s`);
    await Bun.sleep(100);
  }
}

function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { resolve(null); }, ms);
    work.then(value => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))); });
  });
}

export async function say(conversation: string, text: string, images: string[], delivery: Delivery): Promise<Message> {
  const meta = await readConversation(conversation);
  if (meta === null) throw new Error(`no conversation ${conversation}`);
  if (await deleting(conversation)) throw new Error(`${meta.name} is being deleted and takes no messages`);
  if (meta.antigravity !== null) {
    const ready = await checkAntigravityDaemon(conversation, false);
    if (!ready.ok) throw new Error(ready.error);
  }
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

export async function reloadDaemon(conversation: string, start: (conversation: string) => Promise<Result<number>>, waitMs = RELOAD_WAIT_MS): Promise<Result<string>> {
  if (await deleting(conversation)) return fail(`conversation ${conversation} is being deleted`);
  const pid = await daemonPid(conversation);
  const old = await readStatus(conversation);
  if (pid === null || old === null || old.state === "stopped") {
    const started = await start(conversation);
    if (!started.ok) return fail(`daemon: ${started.error}`);
    return ok("no daemon was running; started one with the installed plugins");
  }
  await request(conversation, "reload", old.run);
  if (old.state === "turn") return ok("reloading after this turn");
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const now = await readStatus(conversation);
    if (now !== null && now.run !== old.run && now.state !== "stopped" && now.pid !== pid) return ok(reloadSummary(old.plugins, now.plugins));
    if (now !== null && now.run === old.run && now.state === "turn") return ok("reloading after this turn");
    await Bun.sleep(100);
  }
  return fail("the daemon did not come back after the reload; see the orchestrator log");
}
