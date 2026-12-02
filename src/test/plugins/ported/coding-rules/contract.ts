import type { CoreEvents } from "orca/host";

export type CodingRulesContract = {
  tools: Record<never, never>;
  commands: Record<never, null>;
  tabs: Record<never, null>;
  status: Record<never, null>;
  sends: Record<never, never>;
  hears: Pick<CoreEvents, "core/conversation.removing" | "core/host.stopping" | "core/tool.after" | "core/tool.before">;
};
