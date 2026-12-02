import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseJson, writeAtomic, z, type Result } from "orca/plugin";
import type { Activate, ToolReply } from "orca/host";
import type { ExampleHostContract } from "./contract";

const MAX = 200;
const Notes = z.array(z.object({ id: z.string(), text: z.string(), by: z.string(), at: z.string() }));
type Note = z.infer<typeof Notes>[number];

const reply = (text: string, fold: string | null = null): ToolReply => ({ ok: true, text, view: { summary: text.split("\n")[0] ?? "", failed: text.startsWith("refused"), fold } });

export const activate: Activate<ExampleHostContract> = async host => {
  const folder = await host.data("conversation");
  if (!folder.ok) throw new Error(folder.error);
  const dir = folder.data;
  const file = join(dir, "notes.json");
  const read = async (): Promise<Note[]> => {
    const json = parseJson(await Bun.file(file).text().catch(() => "[]"));
    const notes = json.ok ? Notes.safeParse(json.data) : null;
    return notes?.success === true ? notes.data : [];
  };
  const write = async (notes: Note[]): Promise<void> => { await mkdir(dir, { recursive: true }); await writeAtomic(file, JSON.stringify(notes)); };
  const add = async (text: string, by: string): Promise<Note> => {
    const notes = await read();
    const note = { id: `n${String(notes.length + 1)}`, text, by, at: new Date().toISOString() };
    await write([...notes, note]);
    await host.send("example-host/noted", { id: note.id, text, by, total: notes.length + 1 });
    return note;
  };
  const drop = async (id: string): Promise<Result<string>> => {
    const notes = await read();
    const left = notes.filter(note => note.id !== id);
    if (left.length === notes.length) return { ok: false, error: `no note ${id}` };
    await write(left);
    return { ok: true, data: `dropped ${id}` };
  };

  host.tool("note", async (input, caller) => {
    if (input.action === "list") { const notes = await read(); return reply(notes.length === 0 ? "no notes" : notes.map(n => `${n.id}: ${n.text}`).join("\n")); }
    if (input.action === "drop") { const dropped = await drop(input.id ?? ""); return reply(dropped.ok ? dropped.data : `refused: ${dropped.error}`); }
    const text = input.text?.trim() ?? "";
    if (text.length === 0) return reply("refused: a note needs text");
    const note = await add(text, caller.agent);
    return reply(`noted ${note.id}`, text);
  });
  host.on("core/tool.before", async ({ input }) => typeof input.text === "string" && input.text.length > MAX ? { action: "block", reason: `a note is at most ${String(MAX)} characters` } : { action: "allow" });
  host.on("core/agent.reported", async report => { await add(`${report.agent} reported`, "core"); return null; });
  host.box("example-host/noted", note => ({
    title: `noted by ${note.by}`,
    model: `${note.by} noted ${note.id}: ${note.text}`,
    parts: [{ kind: "text", spans: [{ text: `◆ ${note.id}  ${note.text}`, tone: "normal", bold: true, link: null }] }, { kind: "fields", rows: [{ key: "notes", value: String(note.total), tone: "dim" }] }],
  }));
  host.command("drop", async ([id]) => drop(id ?? ""));
  host.command("add", async ([text], ui) => {
    const body = text !== undefined && text.length > 0 ? text : await ui.input("note", "");
    if (body === null || body.length === 0) return { ok: false, error: "nothing to note" };
    return { ok: true, data: `noted ${(await add(body, "user")).id}` };
  });
  host.tab("notes", {
    rows: async () => (await read()).map(n => ({ id: n.id, name: n.text, status: n.by, info: n.at.slice(0, 16), tone: "normal" })),
    details: async id => { const note = (await read()).find(n => n.id === id); return note === undefined ? [] : [{ title: "Note", lines: [note.text, `by ${note.by} at ${note.at}`] }]; },
  });
  host.status("notes", async () => (await read()).length);
  host.on("core/memory.collect", async () => ({ title: "Notes", text: (await read()).map(n => `- ${n.id}: ${n.text}`).join("\n") }));
  host.on("core/retention.settled", async () => ({ items: [] }));
  host.on("core/retention.purge", async ({ ids }) => { await write((await read()).filter(n => !ids.includes(n.id))); return null; });
  host.every(200, async () => { await mkdir(dir, { recursive: true }); await Bun.write(join(dir, "beat"), `${String(process.pid)} ${new Date().toISOString()}`); });
};
