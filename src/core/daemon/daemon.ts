import { watch, type FSWatcher } from "node:fs";
import { archiveDue } from "../retention";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { BUILD_ID, errorMessage, parseJson, paths } from "../../config";
import { deleting, readConversation, writeAtomic } from "../conversations";
import { drainEvents, emitCore } from "../events";
import { consume, pending, put } from "../inbox";
import { tryStorageLock } from "../lock";
import type { RollingCompactor } from "../loop/rolling";
import { enabledNames } from "../plugins/enable";
import { hostCall } from "../host/client";
import { fileConfirm, runtimeFor, stopAgent } from "../runner/runtime";
import { listRuns, live, updateRun } from "../runner/runs";
import { openSession } from "../session";
import { openTranscript, type Transcript } from "../transcript";
import { ANTIGRAVITY_REVISION, lockPath, reloadSummary, takeCommands, takeReload, writeStatus, type DaemonStatus } from "./channel";
import { liveWriter } from "./live";
import { runBackgroundHooks } from "../lifecycle";
import { flushSpans, phaseTracker, spanRecorder } from "../spans";

export const POLL_MS = 1000;
const WATCH_MS = 2000;
const ARCHIVE_MS = 3_600_000;
const RESTART_NOTE_MS = 60_000;

export type DaemonOptions = { conversation: string; run: string; exitWhenIdle: boolean; model: string | null; log: (text: string) => void };

const HostHello = z.object({ pid: z.number(), build: z.string(), plugins: z.record(z.string(), z.string()) });

async function pluginHashes(conversation: string, log: (text: string) => void): Promise<{ pid: number | null; hashes: Record<string, string> }> {
  const hello = await hostCall(conversation, "hello", { build: BUILD_ID, pid: process.pid }, HostHello);
  if (!hello.ok) { log(`plugin host: ${hello.error}\n`); return { pid: null, hashes: {} }; }
  return { pid: hello.data.pid, hashes: hello.data.plugins };
}

async function exitWatchdog(conversation: string): Promise<void> {
  for (const run of await listRuns(conversation)) {
    if (run.agent === "orchestrator" || (run.state !== "running" && run.state !== "starting") || run.pid === null || live(run)) continue;
    if (run.state === "starting" && Date.now() - Date.parse(run.startedAt) < 30_000) continue;
    await updateRun(conversation, run.agent, { state: "exited", endedAt: new Date().toISOString() });
    await emitCore(conversation, "core/agent.stopped", { agent: run.agent, role: run.role, branch: run.branch, state: "exited" });
    await put(conversation, "orchestrator", run.agent, `[agent-exit] ${run.agent} stopped unexpectedly (last tool: ${run.lastTool ?? "none"}; log: ${run.log})`, { images: [], delivery: "steer" });
  }
}

const PluginsSeen = z.array(z.string());

async function pluginSwitches(conversation: string): Promise<void> {
  const file = join(paths.daemon(conversation), "plugins-seen.json");
  const now = await enabledNames(conversation);
  const raw = parseJson(await Bun.file(file).text().catch(() => ""));
  const seen = raw.ok ? PluginsSeen.safeParse(raw.data) : null;
  if (seen !== null && seen.success) {
    for (const plugin of seen.data.filter(name => !now.includes(name))) await emitCore(conversation, "core/plugin.disabled", { plugin });
    for (const plugin of now.filter(name => !seen.data.includes(name))) await emitCore(conversation, "core/plugin.enabled", { plugin });
    if (seen.data.length === now.length && seen.data.every(name => now.includes(name))) return;
  }
  await writeAtomic(file, JSON.stringify(now));
}

async function drainUser(conversation: string, transcript: Transcript, seen: Set<string>): Promise<void> {
  await consume(conversation, "user", seen, () => true, async messages => {
    await transcript.append({ type: "replies", messages: messages.map(m => ({ from: m.from, text: m.text })) });
  });
}

export async function runDaemon(options: DaemonOptions): Promise<number> {
  const { conversation } = options;
  const meta = await readConversation(conversation);
  if (meta === null) { options.log(`no conversation ${conversation}\n`); return 1; }
  if (await deleting(conversation)) { options.log(`conversation ${conversation} is being deleted\n`); return 1; }
  await mkdir(paths.daemon(conversation), { recursive: true, mode: 0o700 });
  const release = await tryStorageLock(lockPath(conversation), conversation);
  if (release === null) { options.log("another daemon holds this conversation\n"); return 70; }
  const transcript = openTranscript(paths.transcript(conversation, "orchestrator"));
  const userSeen = new Set<string>();
  let rolling: RollingCompactor | null = null;
  let status: DaemonStatus = { pid: process.pid, run: options.run, build: BUILD_ID, antigravity: true, antigravityRevision: ANTIGRAVITY_REVISION, state: "idle", since: new Date().toISOString(), turns: 0, error: null, contextTokens: null, phase: null, plugins: {} };
  const setStatus = async (patch: Partial<DaemonStatus>): Promise<void> => { status = { ...status, ...patch, since: new Date().toISOString() }; await writeStatus(conversation, status); };
  const started = await pluginHashes(conversation, options.log);
  let hostPid = started.pid;
  await setStatus({ plugins: started.hashes });
  await updateRun(conversation, "orchestrator", { state: "running", pid: process.pid });
  const before = await takeReload(conversation);
  if (before !== null) await transcript.append({ type: "replies", messages: [{ from: "orca", text: reloadSummary(before, started.hashes) }] });
  const idle = phaseTracker(spanRecorder(conversation, "orchestrator", event => { if (event.kind === "notice") options.log(`${event.text}\n`); }));
  let compactRequested = false, stopping = false;
  const stopRequested = (): boolean => stopping;
  const compactPending = (): boolean => compactRequested;
  let turnAbort: AbortController | null = null;
  const stopSignals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP", "SIGINT"];
  for (const signal of stopSignals) process.on(signal, () => { stopping = true; turnAbort?.abort(new Error(`daemon ${signal}`)); });

  const handleCommands = async (): Promise<void> => {
    for (const command of await takeCommands(conversation, options.run)) {
      if (command.kind === "stop") stopping = true;
      if (command.kind === "reload" && await deleting(conversation)) { options.log(`reload: conversation ${conversation} is being deleted; stopping\n`); stopping = true; continue; }
      if (command.kind === "reload") {
        const reloaded = await takeReload(conversation);
        const now = await pluginHashes(conversation, options.log);
        hostPid = now.pid;
        await setStatus({ plugins: now.hashes });
        if (reloaded !== null) await transcript.append({ type: "replies", messages: [{ from: "orca", text: reloadSummary(reloaded, now.hashes) }] });
      }
      if (command.kind === "compact") compactRequested = true;
      if (command.kind === "cancel") {
        turnAbort?.abort(new Error("cancelled by user"));
        for (const run of await listRuns(conversation)) if (run.agent !== "orchestrator" && live(run)) await stopAgent(conversation, run.agent);
      }
    }
  };
  let lastWatch = 0, lastArchive = 0, archiving = false, restartNoted = 0;
  let draining: Promise<void> | null = null;
  const events = (): Promise<void> => {
    draining ??= drainEvents(conversation, transcript).then(() => undefined, (error: unknown) => { options.log(`events: ${String(error)}\n`); }).finally(() => { draining = null; });
    return draining;
  };
  const lastEvents = async (): Promise<void> => { await draining; await events(); };
  const maintenance = async (): Promise<void> => {
    await events();
    if (Date.now() - lastWatch < WATCH_MS) return;
    lastWatch = Date.now();
    if (!archiving && Date.now() - lastArchive >= ARCHIVE_MS) {
      archiving = true;
      lastArchive = Date.now();
      void archiveDue(conversation, Date.now(), true).catch((error: unknown) => { options.log(`archive: ${String(error)}\n`); }).finally(() => { archiving = false; });
    }
    if (await readConversation(conversation) === null) { stopping = true; return; }
    await exitWatchdog(conversation).catch((error: unknown) => { options.log(`watchdog: ${String(error)}\n`); });
    await pluginSwitches(conversation).catch((error: unknown) => { options.log(`plugins: ${String(error)}\n`); });
    await drainUser(conversation, transcript, userSeen).catch(() => {});
    const host = await pluginHashes(conversation, options.log);
    if (host.pid !== null && hostPid !== null && host.pid !== hostPid && Date.now() - restartNoted > RESTART_NOTE_MS) {
      restartNoted = Date.now();
      await transcript.append({ type: "replies", messages: [{ from: "orca", text: `plugin host restarted (pid ${String(host.pid)}); plugin calls in flight were answered with a retry` }] });
    }
    if (host.pid !== null) hostPid = host.pid;
  };

  let wake: (() => void) | null = null;
  const watchers_: FSWatcher[] = [];
  for (const dir of [paths.inbox(conversation, "orchestrator"), `${paths.daemon(conversation)}/commands`, paths.events(conversation)]) {
    await mkdir(dir, { recursive: true });
    try { watchers_.push(watch(dir, () => { wake?.(); })); } catch {}
  }

  try {
    while (!stopRequested()) {
      await handleCommands();
      if (stopRequested()) break;
      await maintenance();
      if ((await pending(conversation, "orchestrator", true)).length > 0 || compactPending()) {
        const turn = status.turns + 1;
        const writer = liveWriter(conversation, turn);
        turnAbort = new AbortController();
        const poll = setInterval(() => { void handleCommands().catch((error: unknown) => { options.log(`commands: ${String(error)}\n`); }).then(events); }, 100);
        idle.close();
        await setStatus({ state: "turn", turns: turn, error: null, phase: null });
        await emitCore(conversation, "core/turn.started", { agent: "orchestrator", turns: turn });
        let ended: { status: "done" | "cancelled" | "failed"; error: string | null } = { status: "failed", error: null };
        try {
          const manual = compactRequested;
          compactRequested = false;
          const opened = await openSession({ conversation, agent: "orchestrator", bundle: "orchestrator", branch: null, cwd: null, fresh: false, requireInput: !manual,
            emit: event => {
              writer.emit(event);
              if (event.kind === "text") options.log(event.text);
              if (event.kind === "usage") { status = { ...status, contextTokens: event.input + event.output }; void writeStatus(conversation, status).catch(() => undefined); }
            }, signal: turnAbort.signal,
            runtime: runtimeFor(conversation, "orchestrator", fileConfirm(conversation, "orchestrator", turnAbort.signal)),
            compactRequested: () => manual, model: options.model, keep: { transcript, rolling }, resolve: null });
          if (!opened.ok) { await setStatus({ error: opened.error }); ended = { status: "failed", error: opened.error }; }
          else {
            rolling = opened.data.rolling;
            const result = await opened.data.run();
            ended = { status: result.status, error: result.error };
            await setStatus({ error: result.error });
            if (result.error !== null) options.log(`\nturn failed: ${result.error}\n`);
          }
        } catch (error) {
          ended = { status: "failed", error: errorMessage(error) };
          await setStatus({ error: errorMessage(error) });
        } finally {
          clearInterval(poll);
          turnAbort = null;
          await emitCore(conversation, "core/turn.ended", { agent: "orchestrator", turns: turn, ...ended });
          await drainUser(conversation, transcript, userSeen).catch(() => {});
          await writer.end();
          await setStatus({ state: "idle" });
        }
        continue;
      }
      const runs = await listRuns(conversation);
      if (options.exitWhenIdle && runs.every(run => run.agent === "orchestrator" || !live(run))) break;
      const waiting = runs.filter(run => run.agent !== "orchestrator" && live(run)).map(run => run.agent);
      const before = idle.current();
      const phase = idle.observe(waiting.length > 0 ? "wait-worker" : "wait-inbox", waiting.length > 0 ? waiting.join(", ") : "input");
      if (before !== phase) { status = { ...status, phase }; await writeStatus(conversation, status); }
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, POLL_MS); wake = () => { clearTimeout(timer); resolve(); }; });
      wake = null;
    }
  } finally {
    for (const w of watchers_) w.close();
    idle.close();
    await flushSpans();
    rolling?.dispose();
    await lastEvents();
    await runBackgroundHooks(conversation, "stop", options.log);
    await setStatus({ state: "stopped", phase: null });
    await updateRun(conversation, "orchestrator", { state: "stopped", endedAt: new Date().toISOString() });
    await release();
  }
  return 0;
}
