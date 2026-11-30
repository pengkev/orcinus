import { defineEvent, defineEvents, span, z, type BlockLine } from "orca/plugin";

const Pin = z.object({ id: z.string(), text: z.string(), by: z.string(), total: z.number().int().positive() });

const card = (pin: z.infer<typeof Pin>): BlockLine[] => [
  [{ ...span(`◆ ${pin.id}`, "good"), bold: true }, span(`  ${pin.text}`)],
  [span(`by ${pin.by} · ${pin.total} pin${pin.total === 1 ? "" : "s"} in this conversation`, "dim")],
];

export default defineEvents(
  defineEvent("example/pinned", "a pin was added: { id, text, by, total }", Pin, { title: () => "pinned", model: () => null, render: card }),
  defineEvent("example/shown", "the user showed a pin in the chat: { id, text, by, total }", Pin,
    { title: () => "shown by the user", model: pin => `The user showed pin ${pin.id}: ${pin.text}`, render: card }),
  defineEvent("example/reported", "a worker reported, seen through core/agent.reported: { agent, branch }", z.object({ agent: z.string(), branch: z.string() }), {
    title: () => null,
    model: () => null,
    render: report => [[span("● ", "good"), { ...span(report.agent), bold: true }, span(" reported")], [span(`branch ${report.branch}`, "dim")]],
  }),
);
