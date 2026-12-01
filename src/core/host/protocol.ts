import { z } from "zod";
import { RoleRecord } from "../roles";
import type { ToolResult } from "../tools/registry";

export const CallerRecord = z.object({
  conversation: z.string(), agent: z.string(), role: RoleRecord, branch: z.string().nullable(), cwd: z.string(), data: z.string(),
  trusted: z.boolean(), pluginSkills: z.array(z.string()), callId: z.string(), model: z.string(),
});
export type CallerInfo = z.infer<typeof CallerRecord>;

const PickOptionsRecord = z.object({ current: z.number().nullable(), digits: z.boolean() });
export const AttachRecord = z.union([z.object({ kind: z.literal("shown"), note: z.string() }), z.object({ kind: z.literal("terminal"), argv: z.array(z.string()) })]);

export const UiAskRecord = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("note"), text: z.string() }),
  z.object({ kind: z.literal("confirm"), question: z.string() }),
  z.object({ kind: z.literal("input"), prompt: z.string(), initial: z.string() }),
  z.object({ kind: z.literal("pick"), title: z.string(), options: z.array(z.string()), opts: PickOptionsRecord }),
  z.object({ kind: z.literal("say"), text: z.string() }),
  z.object({ kind: z.literal("open"), path: z.string() }),
  z.object({ kind: z.literal("attach"), attach: AttachRecord }),
]);
export type UiAsk = z.infer<typeof UiAskRecord>;

export const ClientMessage = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("call"), id: z.number().int(), method: z.string(), params: z.json() }),
  z.object({ kind: z.literal("cancel"), of: z.number().int() }),
  z.object({ kind: z.literal("ui-answer"), id: z.string(), data: z.json() }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export const HostMessage = z.union([
  z.object({ kind: z.literal("answer"), id: z.number().int(), ok: z.literal(true), data: z.json() }),
  z.object({ kind: z.literal("answer"), id: z.number().int(), ok: z.literal(false), error: z.string() }),
  z.object({ kind: z.literal("ui"), id: z.string(), of: z.number().int(), ask: UiAskRecord }),
]);
export type HostMessage = z.infer<typeof HostMessage>;

const BlockShape = z.looseObject({ type: z.string() });
const isBlocks = (value: unknown): boolean => z.array(BlockShape).safeParse(value).success;
export const ToolResultRecord = z.union([z.string(), z.custom<Exclude<ToolResult, string>>(isBlocks)]);

export const ToolAnswerRecord = z.object({ content: ToolResultRecord, ok: z.boolean().nullable() });
export type ToolAnswer = z.infer<typeof ToolAnswerRecord>;

export const StoredViewRecord = z.object({ id: z.string(), agent: z.string(), tool: z.string(), label: z.string().nullable(), whole: z.boolean().default(false), summary: z.string().nullable(), failed: z.boolean(), fold: z.array(z.string()) });
export type StoredView = z.infer<typeof StoredViewRecord>;

export function lines(onLine: (line: string) => void): (chunk: string) => void {
  let buffer = "";
  return chunk => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line.length > 0) onLine(line);
    }
  };
}
