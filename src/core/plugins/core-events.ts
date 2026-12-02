import { z } from "zod";
import { RoleRecord } from "../roles";
import { defineEvent, defineEvents, type EventMapOf } from "./contracts";

const AgentState = z.enum(["starting", "running", "reported", "exited", "failed", "stopped"]);
const AgentPayload = z.object({ agent: z.string(), role: RoleRecord, branch: z.string(), state: AgentState });
const TurnPayload = z.object({ agent: z.string(), turns: z.number().int().nonnegative() });
const PluginPayload = z.object({ plugin: z.string() });

export const CORE_EVENTS = defineEvents(
  defineEvent("core/agent.started", "an agent's process started running: { agent, role, branch, state }", AgentPayload, null),
  defineEvent("core/agent.reported", "an agent's message to the orchestrator was sent: { agent, role, branch, state }", AgentPayload, null),
  defineEvent("core/agent.stopped", "an agent ended (reported, exited, failed or stopped): { agent, role, branch, state }", AgentPayload, null),
  defineEvent("core/turn.started", "an agent's turn started: { agent, turns }", TurnPayload, null),
  defineEvent("core/turn.ended", "an agent's turn ended: { agent, turns, status, error }", TurnPayload.extend({ status: z.enum(["done", "cancelled", "failed"]), error: z.string().nullable() }), null),
  defineEvent("core/compaction", "compaction shrank an agent's context: { agent, before, after } (estimated tokens)", z.object({ agent: z.string(), before: z.number().int().nonnegative(), after: z.number().int().nonnegative() }), null),
  defineEvent("core/plugin.enabled", "a plugin was switched on for this chat: { plugin }", PluginPayload, null),
  defineEvent("core/plugin.disabled", "a plugin was switched off for this chat: { plugin }", PluginPayload, null),
);

export type CoreEventMap = EventMapOf<typeof CORE_EVENTS>;
export type CoreEventName = keyof CoreEventMap;
