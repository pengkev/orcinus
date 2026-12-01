import { describe, expect, test } from "bun:test";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { BLOCK_ROWS, blockFields, layoutLines, renderBlock } from "./blocks";
import { span, type BlockLine, type EventDisplay } from "./plugins/contracts";
import { contextMessages } from "./transcript";
import type { BlockEntry, Entry } from "./types";

const block = (over: Partial<BlockEntry>): BlockEntry => ({ type: "block", uuid: "u", parent: null, ts: "", id: "b", plugin: "cards", kind: "cards/status", title: null, data: null, model: null, parts: null, ...over });
const message = (role: "user" | "assistant", content: MessageParam["content"]): Entry => ({ type: "message", uuid: crypto.randomUUID(), parent: null, ts: "", inbox: [], message: { role, content } });
const textOf = (lines: BlockLine[]): string[] => lines.map(line => line.map(s => s.text).join(""));
const display = (render: EventDisplay<unknown>["render"], over: Partial<EventDisplay<unknown>> = {}): EventDisplay<unknown> => ({ title: () => null, model: () => null, render, ...over });

describe("a box in the conversation", () => {
  test("the model sees a box's model text in the nearest user turn, and never a display-only box", () => {
    const shown = block({ id: "1", title: "status", model: "all green" });
    const quiet = block({ id: "2", model: null, data: { secret: "display only" } });
    const results: MessageParam["content"] = [{ type: "tool_result", tool_use_id: "t1", content: "ok" }];
    const cases: { name: string; entries: Entry[]; want: MessageParam[] }[] = [
      { name: "after a user turn it joins it", entries: [message("user", "[user] hi"), shown, quiet],
        want: [{ role: "user", content: [{ type: "text", text: "[user] hi" }, { type: "text", text: "[block from plugin cards: status] all green" }] }] },
      { name: "between a tool call and its result it follows the result", entries: [message("assistant", [{ type: "tool_use", id: "t1", name: "x", input: {} }]), shown, message("user", results)],
        want: [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "x", input: {} }] }, { role: "user", content: [...results, { type: "text", text: "[block from plugin cards: status] all green" }] }] },
      { name: "after the reply it is its own user turn", entries: [message("user", "q"), message("assistant", "a"), shown],
        want: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }, { role: "user", content: [{ type: "text", text: "[block from plugin cards: status] all green" }] }] },
      { name: "display only adds nothing", entries: [message("user", "q"), message("assistant", "a"), quiet], want: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }] },
    ];
    for (const c of cases) expect({ name: c.name, got: contextMessages(c.entries) }).toEqual({ name: c.name, got: c.want });
  });

  test("a renderer that fails, returns the wrong shape or is missing falls back to the model text or (no renderer)", () => {
    const cases: { name: string; display: EventDisplay<unknown> | null; model: string | null; want: string[]; fallback: boolean }[] = [
      { name: "renders", display: display(() => [[span("ok", "good")]]), model: "m", want: ["ok"], fallback: false },
      { name: "throws (e.g. a stored payload its schema no longer accepts)", display: display(() => { throw new Error("boom"); }), model: "all green", want: ["all green"], fallback: true },
      { name: "wrong shape", display: display(() => z.custom<BlockLine[]>(() => true).parse(["not spans"])), model: null, want: ["(no renderer)"], fallback: true },
      { name: "plugin off", display: null, model: null, want: ["(no renderer)"], fallback: true },
    ];
    for (const c of cases) {
      const out = renderBlock(block({ model: c.model }), c.display, 40);
      expect({ name: c.name, rows: textOf(out.lines), fallback: out.fallback }).toEqual({ name: c.name, rows: c.want, fallback: c.fallback });
    }
  });

  test("render output is sanitized, wrapped to the width and capped in height; title and model text are capped and a throwing display gives none", () => {
    const hostile = display(() => [[{ text: "\x1b[31mred\x1b[0m\x07 \u202eok\tgo", tone: "bad", bold: true, link: "javascript:alert(1)" }, { text: " docs", tone: "normal", bold: false, link: "https://example.com" }]]);
    const out = renderBlock(block({}), hostile, 40).lines;
    expect(textOf(out)).toEqual(["red ok  go docs"]);
    expect(out[0]?.map(s => s.link)).toEqual([null, "https://example.com"]);
    expect(textOf(layoutLines([[span("one two three four five")]], 9))).toEqual(["one two", "three", "four five"]);
    expect(textOf(layoutLines([[span("abcdefghij")]], 4))).toEqual(["abcd", "efgh", "ij"]);
    const tall = layoutLines(Array.from({ length: 50 }, (_, i) => [span(`row ${i}`)]), 20);
    expect(tall.length).toBe(BLOCK_ROWS);
    expect(textOf(tall).at(-1)).toBe(`… ${50 - (BLOCK_ROWS - 1)} more`);
    const fields = blockFields(display(() => [], { title: () => "t".repeat(500), model: () => { throw new Error("bug"); } }), null);
    expect([fields.title?.length, fields.model]).toEqual([120, null]);
  });
});
