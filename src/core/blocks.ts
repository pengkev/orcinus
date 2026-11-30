import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, parseJson, paths, type Result } from "../config";
import { writeAtomic } from "./conversations";
import type { BlockLine, BlockSlot, BlockSpan, PostBlock, Tone } from "./plugins/types";
import type { Transcript } from "./transcript";
import type { BlockEntry } from "./types";

export const BLOCK_ROWS = 20;
export const BLOCK_DATA_BYTES = 16_384;
export const BLOCK_MODEL_CHARS = 4_000;
export const BLOCK_TITLE_CHARS = 120;

const KIND = /^[a-z][a-z0-9-]{0,39}$/;

const PostRecord = z.object({
  kind: z.string().regex(KIND, "must be lowercase letters, digits and dashes"),
  data: z.json(),
  title: z.string().max(BLOCK_TITLE_CHARS).nullable(),
  model: z.string().max(BLOCK_MODEL_CHARS).nullable(),
});
const QueuedRecord = PostRecord.extend({ id: z.string(), plugin: z.string() });
export const BlockEntryRecord = z.object({ uuid: z.string(), parent: z.string().nullable(), ts: z.string(), type: z.literal("block"), id: z.string(), plugin: z.string(),
  kind: z.string(), title: z.string().nullable(), data: z.json(), model: z.string().nullable() });

let sequence = 0;

export async function postBlock(conversation: string, agent: string, plugin: string, post: unknown): Promise<Result<string>> {
  const parsed = PostRecord.safeParse(post);
  if (!parsed.success) return fail(`block from ${plugin}: ${parsed.error.issues.map(i => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const bytes = Buffer.byteLength(JSON.stringify(parsed.data.data));
  if (bytes > BLOCK_DATA_BYTES) return fail(`block from ${plugin}: data is ${bytes} bytes; at most ${BLOCK_DATA_BYTES}`);
  const id = crypto.randomUUID();
  const dir = paths.blocks(conversation, agent);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const name = `${Date.now().toString().padStart(15, "0")}-${process.pid}-${(sequence++).toString().padStart(6, "0")}.json`;
    await writeAtomic(join(dir, name), JSON.stringify({ ...parsed.data, id, plugin }));
  } catch (error) { return fail(`block from ${plugin}: ${errorMessage(error)}`); }
  return ok(id);
}

export function blockPoster(conversation: string, plugin: string, agent: string): PostBlock {
  return post => postBlock(conversation, agent, plugin, post);
}

export const noBlocks: PostBlock = async () => fail("core tools post no blocks");

const draining = new Map<string, Promise<BlockEntry[]>>();

export async function drainBlocks(conversation: string, agent: string, transcript: Transcript): Promise<BlockEntry[]> {
  const dir = paths.blocks(conversation, agent);
  const before = draining.get(dir) ?? Promise.resolve([]);
  const next = before.catch((): BlockEntry[] => []).then(() => drainOnce(dir, transcript));
  draining.set(dir, next);
  try { return await next; } finally { if (draining.get(dir) === next) draining.delete(dir); }
}

async function drainOnce(dir: string, transcript: Transcript): Promise<BlockEntry[]> {
  const names = (await readdir(dir).catch((): string[] => [])).filter(name => name.endsWith(".json")).sort();
  if (names.length === 0) return [];
  const seen = new Set(transcript.all().flatMap(entry => entry.type === "block" ? [entry.id] : []));
  const out: BlockEntry[] = [];
  for (const name of names) {
    const file = join(dir, name);
    const raw = parseJson(await Bun.file(file).text().catch(() => ""));
    const queued = raw.ok ? QueuedRecord.safeParse(raw.data) : null;
    if (queued !== null && queued.success && !seen.has(queued.data.id)) {
      const { id, plugin, kind, title, data, model } = queued.data;
      const entry = await transcript.append({ type: "block", id, plugin, kind, title, data, model });
      if (entry.type === "block") out.push(entry);
      seen.add(id);
    }
    await rm(file, { force: true });
  }
  return out;
}

export function blockModelText(block: BlockEntry): string | null {
  if (block.model === null) return null;
  return `[block from plugin ${block.plugin}${block.title === null ? "" : `: ${block.title}`}] ${block.model}`;
}

const ToneRecord = z.enum(["normal", "good", "warn", "bad", "dim"]);
const SpanRecord = z.object({ text: z.string(), tone: ToneRecord.catch("normal"), bold: z.boolean().catch(false), link: z.string().nullable().catch(null) });
const LinesRecord = z.array(z.array(SpanRecord)).max(1000);
const OPENABLE = /^(?:https?:\/\/|mailto:)[^\s\x00-\x1f\x7f]+$/i;
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function cleanText(text: string): string {
  return Bun.stripANSI(text).replace(/\t/g, "  ").replace(UNSAFE, "");
}

const cleanSpan = (s: z.infer<typeof SpanRecord>): BlockSpan => ({ text: cleanText(s.text), tone: s.tone, bold: s.bold, link: s.link !== null && OPENABLE.test(s.link) ? s.link : null });

type Piece = { span: BlockSpan; space: boolean };

function wrapLine(line: BlockLine, width: number): BlockLine[] {
  const pieces: Piece[] = line.flatMap(s => (s.text.match(/\s+|\S+/g) ?? []).map(text => ({ span: { ...s, text }, space: /^\s/.test(text) })));
  const rows: BlockLine[] = [];
  let row: BlockSpan[] = [], used = 0;
  const push = (s: BlockSpan): void => {
    const last = row.at(-1);
    if (last !== undefined && last.tone === s.tone && last.bold === s.bold && last.link === s.link) row[row.length - 1] = { ...last, text: last.text + s.text };
    else row.push(s);
    used += Bun.stringWidth(s.text);
  };
  const flush = (): void => {
    const last = row.at(-1);
    if (last !== undefined && /\s$/.test(last.text)) row[row.length - 1] = { ...last, text: last.text.trimEnd() };
    rows.push(row.filter(s => s.text.length > 0));
    row = []; used = 0;
  };
  for (const piece of pieces) {
    const w = Bun.stringWidth(piece.span.text);
    if (piece.space) { if (used > 0 && used + w <= width) push(piece.span); else if (used > 0) flush(); continue; }
    if (used + w <= width) { push(piece.span); continue; }
    if (w <= width) { flush(); push(piece.span); continue; }
    for (const { segment } of segmenter.segment(piece.span.text)) {
      const cw = Bun.stringWidth(segment);
      if (used + cw > width && used > 0) flush();
      push({ ...piece.span, text: segment });
    }
  }
  if (row.length > 0 || rows.length === 0) flush();
  return rows;
}

export function layoutLines(lines: BlockLine[], width: number, maxRows = BLOCK_ROWS): BlockLine[] {
  const w = Math.max(1, width);
  const rows = lines.flatMap(line => wrapLine(line, w));
  if (rows.length <= maxRows) return rows;
  const kept = rows.slice(0, Math.max(0, maxRows - 1));
  return [...kept, [{ text: `… ${rows.length - kept.length} more`, tone: "dim", bold: false, link: null }]];
}

export type RenderedBlock = { lines: BlockLine[]; fallback: boolean };

const plainLines = (text: string, tone: Tone): BlockLine[] => text.split(/\r\n?|\n/).map(line => [{ text: cleanText(line), tone, bold: false, link: null }]);

export function renderBlock(block: BlockEntry, slot: BlockSlot | null, width: number, maxRows = BLOCK_ROWS): RenderedBlock {
  const w = Math.max(1, width);
  const fallback = (): RenderedBlock => ({ lines: layoutLines(block.model === null ? [[{ text: "(no renderer)", tone: "dim", bold: false, link: null }]] : plainLines(block.model, "normal"), w, maxRows), fallback: true });
  if (slot === null) return fallback();
  let raw: unknown;
  try { raw = slot.render(block.data, w); } catch { return fallback(); }
  const parsed = LinesRecord.safeParse(raw);
  if (!parsed.success) return fallback();
  return { lines: layoutLines(parsed.data.map(line => line.map(cleanSpan)), w, maxRows), fallback: false };
}

export function blockHeader(block: BlockEntry): string {
  return `from plugin ${cleanText(block.plugin)}${block.title === null ? "" : ` · ${cleanText(block.title)}`}`;
}

const lineText = (line: BlockLine): string => line.map(s => s.text).join("");

function clip(text: string, width: number): string {
  if (Bun.stringWidth(text) <= width) return text;
  let out = "";
  for (const { segment } of segmenter.segment(text)) { if (Bun.stringWidth(out + segment) > width - 1) break; out += segment; }
  return `${out}…`;
}

export function plainBox(block: BlockEntry, slot: BlockSlot | null, cols: number): string[] {
  const inner = Math.max(4, cols - 4);
  const header = blockHeader(block);
  const head = ` ${clip(header, inner - 1)} `;
  const top = `┌─${head}${"─".repeat(Math.max(0, inner + 1 - Bun.stringWidth(head)))}┐`;
  const body = renderBlock(block, slot, inner).lines.map(line => { const text = lineText(line); return `│ ${text}${" ".repeat(Math.max(0, inner - Bun.stringWidth(text)))} │`; });
  return [top, ...body, `└${"─".repeat(inner + 2)}┘`];
}
