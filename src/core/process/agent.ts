import { announce, emitCore } from "../events";
import { put } from "../inbox";
import { callText, resultText } from "../toolview";
import { fileConfirm, runtimeFor } from "../runner/runtime";
import { describeOwner, tryStorageLock } from "../lock";
import { holder, holderPath, readRun, updateOwnRun } from "../runner/runs";
import { openSession } from "../session";
import { flushSpans, spanRecorder } from "../spans";
import type { AgentEvent, Role } from "../types";
import { asRecord, errorMessage } from "../../config";

export type AgentArgs = { conversation: string; agent: string; run: string; bundle: string; branch: string; cwd: string; fresh: boolean };

export const HOLDER_WAIT_MS = 5000;

async function hold(conversation: string, agent: string): Promise<(() => Promise<void>) | null> {
  const deadline = Date.now() + HOLDER_WAIT_MS;
  for (;;) {
    const release = await tryStorageLock(holderPath(conversation, agent), conversation);
    if (release !== null || Date.now() >= deadline) return release;
    await Bun.sleep(100);
  }
}

export async function agentProcess(args: AgentArgs, out: (text: string) => void = text => { process.stdout.write(text); }): Promise<number> {
  const abort = new AbortController();
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP", "SIGINT"];
  for (const signal of signals) process.on(signal, () => { abort.abort(new Error(`killed by ${signal}`)); });
  const progress: { reported: boolean; lastTool: string | null } = { reported: false, lastTool: null };
  let who: { agent: string; role: Role; branch: string } | null = null;
  const emit = (event: AgentEvent): void => {
    if (event.kind === "text") out(event.text);
    else if (event.kind === "notice") out(`\n${event.text}\n`);
    else if (event.kind === "tool_start") { out(`\n${callText(event.call)}\n`); progress.lastTool = event.call.name; void updateOwnRun(args, { lastTool: progress.lastTool, state: "running" }).catch(() => {}); }
    else if (event.kind === "tool_end") {
      out(`${resultText(event.call.name, event.outcome)}\n`);
      const input = asRecord(event.call.input);
      if (event.call.name === "inbox" && event.outcome.ok && input?.to === "orchestrator") {
        progress.reported = true;
        void updateOwnRun(args, { reported: true, state: "reported" }).catch(() => {});
        if (who !== null) announce(args.conversation, "core/agent.reported", { ...who, state: "reported" });
      }
    } else if (event.kind === "input") { progress.reported = false; void updateOwnRun(args, { reported: false, state: "running" }).catch(() => {}); }
  };
  const record = await readRun(args.conversation, args.agent);
  if (record === null || record.run !== args.run) { out(`no run record ${args.run} for ${args.agent}\n`); return 70; }
  const release = await hold(args.conversation, args.agent);
  if (release === null) { out(`${args.agent} already runs in another process (${describeOwner(await holder(args.conversation, args.agent))}); this start is refused\n`); return 70; }
  if (await updateOwnRun(args, { state: "running", pid: process.pid }) === null) { await release(); out(`run ${args.run} of ${args.agent} was replaced before it started\n`); return 70; }
  const launched = Date.parse(record.startedAt);
  spanRecorder(args.conversation, args.agent, emit).begin("spawn", args.agent, Number.isFinite(launched) ? launched : null, null).end({ runner: record.runner, bundle: record.bundle });
  who = { agent: args.agent, role: record.role, branch: record.branch };
  await emitCore(args.conversation, "core/agent.started", { ...who, state: "running" });
  await emitCore(args.conversation, "core/turn.started", { agent: args.agent, turns: 1 });
  let status: "done" | "cancelled" | "failed" = "failed", error: string | null = null;
  try {
    const opened = await openSession({ conversation: args.conversation, agent: args.agent, bundle: args.bundle, branch: args.branch, cwd: args.cwd,
      fresh: args.fresh, requireInput: false, emit, signal: abort.signal, runtime: runtimeFor(args.conversation, args.agent, fileConfirm(args.conversation, args.agent, abort.signal)),
      compactRequested: () => false, model: null, keep: null, resolve: null });
    if (!opened.ok) error = opened.error;
    else {
      const result = await opened.data.run();
      status = result.status;
      error = result.error;
    }
  } catch (cause) { error = errorMessage(cause); }
  const endedAt = new Date().toISOString();
  const state = status === "cancelled" ? "stopped" : status === "failed" ? "failed" : progress.reported ? "reported" : "exited";
  await release();
  await updateOwnRun(args, { state, endedAt, error, lastTool: progress.lastTool });
  await emitCore(args.conversation, "core/turn.ended", { agent: args.agent, turns: 1, status, error });
  if (status !== "cancelled") await emitCore(args.conversation, "core/agent.stopped", { ...who, state });
  if (status === "failed") out(`\n${args.agent} failed: ${error ?? "unknown error"}\n`);
  await flushSpans();
  if (!progress.reported && status !== "cancelled") {
    const why = status === "failed" ? `failed: ${error ?? "unknown error"}` : "finished without reporting";
    await put(args.conversation, "orchestrator", args.agent, `[agent-exit] ${args.agent} ${why} (last tool: ${progress.lastTool ?? "none"}; log: ${record.log})`, { images: [], delivery: "steer" });
  }
  return status === "failed" ? 1 : 0;
}
