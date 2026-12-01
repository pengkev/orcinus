import type { CoreEvents } from "orca/host";

export type NoteInput = {
  action: "add" | "list" | "drop";
  text: string | null;
  id: string | null;
};

export type ExampleHostContract = {
  tools: { note: NoteInput };
  commands: { drop: null; add: null };
  tabs: { notes: null };
  status: { notes: null };
  sends: {
    "example-host/noted": { payload: {
      id: string;
      text: string;
      by: string;
      total: number;
    }; answer: null };
  };
  hears: Pick<CoreEvents, "core/agent.reported" | "core/conversation.removing" | "core/host.stopping" | "core/memory.collect" | "core/retention.purge" | "core/retention.settled" | "core/tool.before">;
};
