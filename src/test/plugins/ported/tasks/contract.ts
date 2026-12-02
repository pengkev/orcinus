import type { CoreEvents } from "orca/host";

export type TaskInput = {
  action: "create" | "list" | "update" | "pr" | "close";
  task: number | null;
  name: string | null;
  summary: string | null;
  branch: string | null;
  status: "queued" | "working" | "waiting" | "pr open" | "merged" | "closed" | null;
  notes: string | null;
  depends_on: number[] | null;
  repository: string | null;
  number: number | null;
};

export type TasksContract = {
  tools: { task: TaskInput };
  commands: { close: null };
  tabs: { tasks: null };
  status: { tasks: null };
  sends: Record<never, never>;
  hears: Pick<CoreEvents, "core/conversation.removing" | "core/host.stopping" | "core/memory.collect" | "core/retention.purge" | "core/retention.settled" | "core/tool.after">;
};
