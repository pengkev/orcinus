import { z } from "zod";
import type { BlockLine, BlockSpan } from "../plugins/contracts";
import type { Tone } from "../plugins/types";
import type { Part } from "./api";

const ToneRecord = z.enum(["normal", "good", "warn", "bad", "dim"]);
const SpanRecord = z.object({ text: z.string(), tone: ToneRecord.catch("normal"), bold: z.boolean().catch(false), link: z.string().nullable().catch(null) });

export const PartRecord = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), spans: z.array(SpanRecord).max(200) }),
  z.object({ kind: z.literal("fields"), rows: z.array(z.object({ key: z.string(), value: z.string(), tone: ToneRecord.catch("normal") })).max(200) }),
  z.object({ kind: z.literal("table"), columns: z.array(z.string()).max(20), rows: z.array(z.array(z.string()).max(20)).max(200) }),
  z.object({ kind: z.literal("status"), label: z.string(), tone: ToneRecord.catch("normal") }),
  z.object({ kind: z.literal("progress"), label: z.string(), done: z.number().nonnegative(), total: z.number().nonnegative() }),
  z.object({ kind: z.literal("buttons"), buttons: z.array(z.object({ label: z.string(), command: z.string(), args: z.array(z.string()) })).max(20) }),
]);
export const PartsRecord = z.array(PartRecord).max(200);

const OPENABLE = /^(?:https?:\/\/|mailto:)[^\s\x00-\x1f\x7f]+$/i;
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const clean = (text: string): string => Bun.stripANSI(text).replace(/\t/g, "  ").replace(UNSAFE, "");
const span = (text: string, tone: Tone = "normal", bold = false): BlockSpan => ({ text: clean(text), tone, bold, link: null });

export function cleanParts(raw: unknown): Part[] {
  const parsed = PartsRecord.safeParse(raw);
  if (!parsed.success) return [];
  return parsed.data.map((part): Part => {
    switch (part.kind) {
      case "text": return { kind: "text", spans: part.spans.map(s => ({ text: clean(s.text), tone: s.tone, bold: s.bold, link: s.link !== null && OPENABLE.test(s.link) ? s.link : null })) };
      case "fields": return { kind: "fields", rows: part.rows.map(r => ({ key: clean(r.key), value: clean(r.value), tone: r.tone })) };
      case "table": return { kind: "table", columns: part.columns.map(clean), rows: part.rows.map(row => row.map(clean)) };
      case "status": return { kind: "status", label: clean(part.label), tone: part.tone };
      case "progress": return { kind: "progress", label: clean(part.label), done: part.done, total: part.total };
      case "buttons": return { kind: "buttons", buttons: part.buttons.map(b => ({ label: clean(b.label), command: b.command, args: b.args })) };
    }
  });
}

export const linesPart = (lines: BlockLine[]): Part[] => cleanParts(lines.map(line => ({ kind: "text", spans: line })));

const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - Bun.stringWidth(text)));
const DOT: Record<Tone, string> = { normal: "●", good: "●", warn: "▲", bad: "✕", dim: "○" };

export function partLines(parts: Part[], width: number): BlockLine[] {
  const out: BlockLine[] = [];
  for (const part of parts) {
    switch (part.kind) {
      case "text": out.push(part.spans); break;
      case "fields": {
        const key = Math.min(24, Math.max(0, ...part.rows.map(r => Bun.stringWidth(r.key))));
        for (const row of part.rows) out.push([span(pad(row.key, key), "dim"), span("  "), span(row.value, row.tone)]);
        break;
      }
      case "table": {
        const all = [part.columns, ...part.rows];
        const widths = part.columns.map((_, i) => Math.max(...all.map(row => Bun.stringWidth(row[i] ?? ""))));
        out.push([span(part.columns.map((c, i) => pad(c, widths[i] ?? 0)).join("  ").trimEnd(), "normal", true)]);
        for (const row of part.rows) out.push([span(row.map((c, i) => pad(c, widths[i] ?? 0)).join("  ").trimEnd())]);
        break;
      }
      case "status": out.push([span(`${DOT[part.tone]} `, part.tone), span(part.label, part.tone, true)]); break;
      case "progress": {
        const bar = Math.max(4, Math.min(30, width - Bun.stringWidth(part.label) - 12));
        const filled = part.total <= 0 ? 0 : Math.round(Math.min(1, part.done / part.total) * bar);
        out.push([span(`${part.label} `), span("█".repeat(filled), "good"), span("░".repeat(bar - filled), "dim"), span(` ${String(part.done)}/${String(part.total)}`, "dim")]);
        break;
      }
      case "buttons": out.push(part.buttons.flatMap((b, i) => [...(i > 0 ? [span("  ")] : []), span(`[${b.label}]`, "normal", true)])); break;
    }
  }
  return out;
}
