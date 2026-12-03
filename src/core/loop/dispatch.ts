import { asRecord, errorMessage, usageEvent } from "../../config";
import { linksFor } from "../plugins/context";
import { cut, type Spans } from "../spans";
import { ToolRefusal, type Tool, type ToolContext, type ToolResult } from "../tools/registry";
import { toolArgs } from "../toolview";
import type { AgentEvent, ToolCall } from "../types";
import { afterTool, beforeTool, type LoopHooks } from "./hooks";

type ToolModel = Pick<ToolContext, "model" | "provider" | "settings">;
type Outcome = { ok: boolean; content: ToolResult };

export type ToolDispatchSetup = Omit<ToolContext, keyof ToolModel | "callId" | "links"> & {
  tools: Tool[];
  hooks: LoopHooks;
  emit: (event: AgentEvent) => void;
  spans: Spans;
};

export function createToolDispatch(setup: ToolDispatchSetup): {
  parallel: (call: ToolCall) => boolean;
  run: (call: ToolCall, model: ToolModel, signal?: AbortSignal) => Promise<Outcome>;
} {
  const byName = new Map(setup.tools.map(tool => [tool.spec.name, tool]));
  return {
    parallel: call => byName.get(call.name)?.parallel(asRecord(call.input) ?? {}) ?? false,
    async run({ id, name, input }, { model, provider, settings }, signal = setup.signal) {
      signal.throwIfAborted();
      const call = { id, name, input };
      setup.emit({ kind: "tool_start", call });
      const args = toolArgs(name, input);
      const timing = setup.spans.begin("tool", args.length > 0 ? `${name}: ${cut(args, 80)}` : name, null, id);
      const started = performance.now();
      try {
        let result: Outcome;
        let refused: string | null = null;
        const tool = byName.get(name);
        if (tool === undefined) result = { ok: false, content: `unknown tool: ${name}` };
        else {
          const decision = await beforeTool(setup.hooks, name, asRecord(input) ?? {}, question =>
            setup.spans.time("wait-inbox", "user confirmation", () => setup.runtime.confirm(question), yes => ({ answer: yes ? "yes" : "no" })));
          if (decision.action === "block") result = { ok: false, content: decision.reason };
          else {
            signal.throwIfAborted();
            const ctx: ToolContext = { conversation: setup.conversation, agent: setup.agent, role: setup.role, branch: setup.branch,
              cwd: setup.cwd, data: setup.data, trusted: setup.trusted, pluginSkills: setup.pluginSkills, guard: setup.guard,
              signal, runtime: setup.runtime, callId: id, model, provider, settings, links: linksFor(setup.conversation, "core") };
            try {
              const content = await tool.run(decision.input, ctx);
              result = { ok: !(typeof content === "string" && content.startsWith("refused:")), content };
            } catch (error) {
              if (signal.aborted) throw error;
              result = { ok: false, content: errorMessage(error) };
              if (error instanceof ToolRefusal) refused = error.rule;
            }
            if (refused === null) result = await afterTool(setup.hooks, name, decision.input, result);
          }
        }
        timing.end({ tool: name, ok: result.ok ? "yes" : "no", ...(refused === null ? {} : { refused }) });
        await usageEvent({ kind: "tool", project: setup.conversation, agent: setup.agent, tool: name, call: id, ok: result.ok, durationMs: Math.round(performance.now() - started) });
        const text = typeof result.content === "string" ? result.content : result.content.map(block => block.type === "text" ? block.text : "[image]").join("\n");
        setup.emit({ kind: "tool_end", call, outcome: { id, ok: result.ok, text } });
        return result;
      } finally { timing.end({ tool: name, ok: "interrupted" }); }
    },
  };
}
