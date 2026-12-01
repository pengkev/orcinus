import { z } from "zod";
import type { BlockLine, BlockSpan, EventDisplay } from "./plugins/contracts";
import type { Tone } from "./plugins/types";
import type { BlockEntry } from "./types";
import { partLines, PartsRecord } from "./host/parts";

export const BLOCK_ROWS = 20;
export const EVENT_PAYLOAD_BYTES = 16_384;
export const BLOCK_MODEL_CHARS = 4_000;
export const BLOCK_TITLE_CHARS = 120;

export const BlockEntryRecord = z.object({ uuid: z.string(), parent: z.string().nullable(), ts: z.string(), type: z.literal("block"), id: z.string(), plugin: z.string(),
  kind: z.string(), title: z.string().nullable(), data: z.json(), model: z.string().nullable(), parts: PartsRecord.nullable().default(null) });

export type BlockFields = Pick<BlockEntry, "title" | "model">;

const clipText = (text: string | null, max: number): string | null => text === null ? null : text.length > max ? `${text.slice(0, max - 1)}…` : text;

export function blockFields(display: EventDisplay<unknown>, payload: unknown): BlockFields {
  const pick = (get: (payload: unknown) => string | null): string | null => { try { return get(payload); } catch { return null; } };
  return { title: clipText(pick(display.title), BLOCK_TITLE_CHARS), model: clipText(pick(display.model), BLOCK_MODEL_CHARS) };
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

export function renderBlock(block: BlockEntry, display: EventDisplay<unknown> | null, width: number, maxRows = BLOCK_ROWS): RenderedBlock {
  const w = Math.max(1, width);
  const fallback = (): RenderedBlock => ({ lines: layoutLines(block.model === null ? [[{ text: "(no renderer)", tone: "dim", bold: false, link: null }]] : plainLines(block.model, "normal"), w, maxRows), fallback: true });
  if (display === null) return fallback();
  let raw: unknown;
  try { raw = display.render(block.data, w); } catch { return fallback(); }
  const parsed = LinesRecord.safeParse(raw);
  if (!parsed.success) return fallback();
  return { lines: layoutLines(parsed.data.map(line => line.map(cleanSpan)), w, maxRows), fallback: false };
}

export function renderParts(block: BlockEntry, width: number, maxRows = BLOCK_ROWS): RenderedBlock {
  if (block.parts === null || block.parts.length === 0) return renderBlock(block, null, width, maxRows);
  return { lines: layoutLines(partLines(block.parts, Math.max(1, width)).map(line => line.map(cleanSpan)), Math.max(1, width), maxRows), fallback: false };
}

export function blockHeader(block: BlockEntry): string {
  return `from plugin ${cleanText(block.plugin)}${block.title === null ? "" : ` · ${cleanText(block.title)}`}`;
}
