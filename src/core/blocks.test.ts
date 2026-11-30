import { describe, expect, test } from "bun:test";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { paths } from "../config";
import { tempHome } from "../test/home";
import { z } from "zod";
import { BLOCK_DATA_BYTES, BLOCK_ROWS, blockPoster, drainBlocks, layoutLines, plainBox, postBlock, renderBlock } from "./blocks";
import { createConversation } from "./conversations";
import { runDaemon } from "./daemon/daemon";
import { span, type BlockLine, type BlockSlot } from "./plugins/types";
import { contextMessages, openTranscript } from "./transcript";
import type { BlockEntry, Entry } from "./types";

const home = tempHome("blocks");

const block = (over: Partial<BlockEntry>): BlockEntry => ({ type: "block", uuid: "u", parent: null, ts: "", id: "b", plugin: "cards", kind: "card", title: null, data: null, model: null, ...over });
const message = (role: "user" | "assistant", content: MessageParam["content"]): Entry => ({ type: "message", uuid: crypto.randomUUID(), parent: null, ts: "", inbox: [], message: { role, content } });
const textOf = (lines: BlockLine[]): string[] => lines.map(line => line.map(s => s.text).join(""));

describe("a plugin block in the conversation", () => {
  test("posted for an agent, it is appended to that agent's transcript once, persisted and restored on reopen", async () => {
    const conversation = await createConversation(home.path(), "t");
    const path = paths.transcript(conversation.id, "orchestrator");
    const transcript = openTranscript(path);
    await transcript.append({ type: "message", inbox: [], message: { role: "user", content: "[user] hi" } });
    const post = blockPoster(conversation.id, "cards", "orchestrator");
    const first = await post({ kind: "card", data: { n: 1 }, title: "status", model: "all green" });
    const second = await post({ kind: "card", data: [1, 2], title: null, model: null });
    expect(first.ok && second.ok).toBe(true);
    const drained = await drainBlocks(conversation.id, "orchestrator", transcript);
    expect(drained.map(b => [b.plugin, b.kind, b.title, b.data, b.model])).toEqual([["cards", "card", "status", { n: 1 }, "all green"], ["cards", "card", null, [1, 2], null]]);
    expect(await drainBlocks(conversation.id, "orchestrator", transcript)).toEqual([]);
    const reopened = openTranscript(path).all();
    expect(reopened.map(e => e.type)).toEqual(["message", "block", "block"]);
    expect(reopened.filter(e => e.type === "block")).toEqual(drained);
  });

  test("the conversation's daemon appends a block posted for the orchestrator between turns", async () => {
    const conversation = await createConversation(home.path(), "t");
    expect((await blockPoster(conversation.id, "cards", "orchestrator")({ kind: "card", data: null, title: "from a watcher", model: null })).ok).toBe(true);
    expect(await runDaemon({ conversation: conversation.id, run: "r", exitWhenIdle: true, model: null, log: () => {} })).toBe(0);
    const entries = openTranscript(paths.transcript(conversation.id, "orchestrator")).all();
    expect(entries.flatMap(e => e.type === "block" ? [e.title] : [])).toEqual(["from a watcher"]);
  });

  test("a post that is not a valid block is refused and never queued", async () => {
    const conversation = await createConversation(home.path(), "t");
    const cases: [unknown, string][] = [
      [{ kind: "Card!", data: null, title: null, model: null }, "kind"],
      [{ kind: "card", data: "x".repeat(BLOCK_DATA_BYTES), title: null, model: null }, "bytes"],
      [{ kind: "card", data: () => 1, title: null, model: null }, "data"],
      [{ kind: "card", data: null, title: "t".repeat(121), model: null }, "title"],
    ];
    for (const [input, why] of cases) {
      const posted = await postBlock(conversation.id, "orchestrator", "cards", input);
      expect(posted.ok ? "" : posted.error).toContain(why);
    }
    expect(await drainBlocks(conversation.id, "orchestrator", openTranscript(paths.transcript(conversation.id, "orchestrator")))).toEqual([]);
  });

  test("the model sees a block's model text in the nearest user turn, and never a display-only block", () => {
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
    const slot = (render: BlockSlot["render"]): BlockSlot => ({ render });
    const cases: { name: string; slot: BlockSlot | null; model: string | null; want: string[]; fallback: boolean }[] = [
      { name: "renders", slot: slot(() => [[span("ok", "good")]]), model: "m", want: ["ok"], fallback: false },
      { name: "throws", slot: slot(() => { throw new Error("boom"); }), model: "all green", want: ["all green"], fallback: true },
      { name: "wrong shape", slot: slot(() => z.custom<BlockLine[]>(() => true).parse(["not spans"])), model: null, want: ["(no renderer)"], fallback: true },
      { name: "plugin off", slot: null, model: null, want: ["(no renderer)"], fallback: true },
    ];
    for (const c of cases) {
      const out = renderBlock(block({ model: c.model }), c.slot, 40);
      expect({ name: c.name, rows: textOf(out.lines), fallback: out.fallback }).toEqual({ name: c.name, rows: c.want, fallback: c.fallback });
    }
  });

  test("render output is sanitized, wrapped to the width and capped in height", () => {
    const hostile: BlockSlot = { render: () => [[{ text: "\x1b[31mred\x1b[0m\x07 \u202eok\tgo", tone: "bad", bold: true, link: "javascript:alert(1)" }, { text: " docs", tone: "normal", bold: false, link: "https://example.com" }]] };
    const out = renderBlock(block({}), hostile, 40).lines;
    expect(textOf(out)).toEqual(["red ok  go docs"]);
    expect(out[0]?.map(s => s.link)).toEqual([null, "https://example.com"]);
    expect(textOf(layoutLines([[span("one two three four five")]], 9))).toEqual(["one two", "three", "four five"]);
    expect(textOf(layoutLines([[span("abcdefghij")]], 4))).toEqual(["abcd", "efgh", "ij"]);
    const tall = layoutLines(Array.from({ length: 50 }, (_, i) => [span(`row ${i}`)]), 20);
    expect(tall.length).toBe(BLOCK_ROWS);
    expect(textOf(tall).at(-1)).toBe(`… ${50 - (BLOCK_ROWS - 1)} more`);
  });

  test("an agent's log shows the block as a plain box with its header", () => {
    expect(plainBox(block({ title: "status", model: "all green" }), null, 34)).toEqual([
      "┌─ from plugin cards · status ───┐",
      "│ all green                      │",
      "└────────────────────────────────┘",
    ]);
    expect(plainBox(block({ title: "a much longer title" }), null, 24)[0]).toBe("┌─ from plugin cards … ┐");
  });
});
