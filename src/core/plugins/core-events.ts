import { z } from "zod";
import { RoleRecord } from "../roles";

const AgentState = z.enum(["starting", "running", "reported", "exited", "failed", "stopped"]);
const AgentPayload = z.object({ agent: z.string(), role: RoleRecord, branch: z.string(), state: AgentState });
const TurnPayload = z.object({ agent: z.string(), turns: z.number().int().nonnegative() });

export const CORE_EVENTS = {
  "agent.started": AgentPayload,
  "agent.reported": AgentPayload,
  "agent.stopped": AgentPayload,
  "turn.started": TurnPayload,
  "turn.ended": TurnPayload.extend({ status: z.enum(["done", "cancelled", "failed"]), error: z.string().nullable() }),
  "compaction": z.object({ agent: z.string(), before: z.number().int().nonnegative(), after: z.number().int().nonnegative() }),
  "plugin.enabled": z.object({ plugin: z.string() }),
  "plugin.disabled": z.object({ plugin: z.string() }),
} as const;

export type CoreEvents = typeof CORE_EVENTS;
export type CoreEventName = keyof CoreEvents;
export type CorePayload<N extends CoreEventName> = z.infer<CoreEvents[N]>;

export const CORE_EVENT_NAMES: readonly CoreEventName[] = ["agent.started", "agent.reported", "agent.stopped", "turn.started", "turn.ended", "compaction", "plugin.enabled", "plugin.disabled"];

export const isCoreEvent = (name: string): name is CoreEventName => CORE_EVENT_NAMES.some(n => n === name);

export const LISTENED_EVENT = new RegExp(`^(?:[a-z][a-z0-9-]{0,39}/[a-z][a-z0-9-]{0,39}|core/(?:${CORE_EVENT_NAMES.map(n => n.replace(".", "\\.")).join("|")}))$`);
