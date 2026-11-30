import { plainBox } from "../blocks";
import { announce, emitCore } from "../events";
import { put } from "../inbox";
import { blockSlots, slotFor, type BlockSlots } from "../plugins/uis";
import { callText, resultText } from "../toolview";
import { fileConfirm, runtimeFor } from "../runner/runtime";
import { readRun, updateRun } from "../runner/runs";
import { openSession } from "../session";
import { flushSpans, spanRecorder } from "../spans";
import type { AgentEvent, Role } from "../types";
import { asRecord, errorMessage } from "../../config";

export type AgentArgs = { conversation: string; agent: string; run: string; bundle: string; branch: string; cwd: string; fresh: boolean };

export async function agentProcess(args: AgentArgs, out: (text: string) => void = text => { process.stdout.write(text); }): Promise<number> {
  const abort = new AbortController();
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP", "SIGINT"];
  for (const signal of signals) process.on(signal, () => { abort.abort(new Error(`killed by ${signal}`)); });
  const progress: { reported: boolean; lastTool: string | null } = { reported: false, lastTool: null };
  let who: { agent: string; role: Role; branch: string } | null = null;
  const slots = await blockSlots(args.conversation).catch((): BlockSlots => new Map());
  const emit = (event: AgentEvent): void => {
    if (event.kind === "text") out(event.text);
    else if (event.kind === "block") out(`\n${plainBox(event.block, slotFor(slots, event.block.plugin, event.block.kind), Math.min(100, process.stdout.columns > 0 ? process.stdout.columns : 80)).join("\n")}\n`);
    else if (event.kind === "notice") out(`\n${event.text}\n`);
    else if (event.kind === "tool_start") { out(`\n${callText(event.call)}\n`); progress.lastTool = event.call.name; void updateRun(args.conversation, args.agent, { lastTool: progress.lastTool, state: "running" }).catch(() => {}); }
    else if (event.kind === "tool_end") {
      out(`${resultText(event.call.name, event.outcome)}\n`);
      const input = asRecord(event.call.input);
      if (event.call.name === "inbox" && event.outcome.ok && input?.to === "orchestrator") {
        progress.reported = true;
        void updateRun(args.conversation, args.agent, { reported: true, state: "reported" }).catch(() => {});
        if (who !== null) announce(args.conversation, "agent.reported", { ...who, state: "reported" });
      }
    } else if (event.kind === "input") { progress.reported = false; void updateRun(args.conversation, args.agent, { reported: false, state: "running" }).catch(() => {}); }
  };
  const record = await readRun(args.conversation, args.agent);
  if (record === null || record.run !== args.run) { out(`no run record ${args.run} for ${args.agent}\n`); return 70; }
  const launched = Date.parse(record.startedAt);
  spanRecorder(args.conversation, args.agent, emit).begin("spawn", args.agent, Number.isFinite(launched) ? launched : null, null).end({ runner: record.runner, bundle: record.bundle });
  await updateRun(args.conversation, args.agent, { state: "running", pid: process.pid });
  who = { agent: args.agent, role: record.role, branch: record.branch };
  await emitCore(args.conversation, "agent.started", { ...who, state: "running" });
  await emitCore(args.conversation, "turn.started", { agent: args.agent, turns: 1 });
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
  await updateRun(args.conversation, args.agent, { state, endedAt, error, lastTool: progress.lastTool });
  await emitCore(args.conversation, "turn.ended", { agent: args.agent, turns: 1, status, error });
  await emitCore(args.conversation, "agent.stopped", { ...who, state });
  if (status === "failed") out(`\n${args.agent} failed: ${error ?? "unknown error"}\n`);
  await flushSpans();
  if (!progress.reported && status !== "cancelled") {
    const why = status === "failed" ? `failed: ${error ?? "unknown error"}` : "finished without reporting";
    await put(args.conversation, "orchestrator", args.agent, `[agent-exit] ${args.agent} ${why} (last tool: ${progress.lastTool ?? "none"}; log: ${record.log})`, { images: [], delivery: "steer" });
  }
  return status === "failed" ? 1 : 0;
}
