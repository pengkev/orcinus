import { z } from "zod";
import type { Result } from "../../config";
import type { Message } from "../types";
import type { ToolContext, ToolResult } from "../tools/registry";
import type { BackgroundContext, BeforeToolResult, LinkContext, PluginContext, RequestShape, Row, Runner, Section, SettledItem, ToolCallInfo, UiHost } from "../plugins/types";
import type { PluginSource } from "../plugins/loader";
import { ManifestRecord, type Manifest } from "./manifest";
import type { Part } from "./api";

export type ToolOutcomeView = { label: string | null; summary: string | null; failed: boolean; fold: string[] };
export type ToolRun = { content: ToolResult; ok: boolean | null; view: ToolOutcomeView | null };
export type BoxData = { title: string | null; model: string | null; parts: Part[] };
export type Count = { id: string; n: number | null; text: string | null };
export type InputAnswer = { action: "keep"; text: string } | { action: "drop"; reason: string };
export type HostRetention = { settled: () => Promise<SettledItem[]>; locate: (id: string) => Promise<string | null>; purge: (ids: string[]) => Promise<void> };

export type HostPlugin = {
  name: string;
  dir: string;
  source: PluginSource;
  hash: string;
  shape: "manifest" | "legacy";
  manifest: Manifest;
  problems: () => string[];
  active: () => boolean;
  label: (tool: string, input: Record<string, unknown>) => string | null;
  tool: (tool: string, input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolRun>;
  before: (call: ToolCallInfo, ctx: PluginContext) => Promise<BeforeToolResult>;
  after: (call: ToolCallInfo, result: { ok: boolean; content: ToolResult }, ctx: PluginContext) => Promise<{ ok: boolean; content: ToolResult }>;
  request: (shape: RequestShape, ctx: PluginContext) => Promise<RequestShape>;
  input: (message: Message, ctx: PluginContext) => Promise<InputAnswer>;
  rows: (tab: string, ctx: PluginContext) => Promise<Row[]>;
  details: (tab: string, row: Row, ctx: PluginContext) => Promise<Section[]>;
  action: (tab: string, key: string, row: Row | null, host: UiHost) => Promise<void>;
  count: (id: string, ctx: PluginContext) => Promise<Count>;
  command: (name: string, args: string, host: UiHost) => Promise<void>;
  memory: (ctx: BackgroundContext) => Promise<string | null>;
  runner: () => Promise<Runner | null>;
  retention: (tab: string, ctx: BackgroundContext) => HostRetention | null;
  listen: (event: string, payload: unknown, ctx: LinkContext) => Promise<{ delivered: number; answers: unknown[] }>;
  check: (event: string, payload: unknown) => Result<unknown> | null;
  box: (event: string, payload: unknown) => BoxData | null;
  service: (name: string, input: unknown, ctx: LinkContext) => Promise<Result<unknown>>;
  start: (ctx: BackgroundContext, log: (text: string) => void, on: () => boolean) => Promise<void>;
  lifecycle: (which: "stop" | "remove", ctx: BackgroundContext) => Promise<void>;
  dispose: () => Promise<void>;
};

export const RegistryPluginRecord = z.object({
  name: z.string(), dir: z.string(), source: z.enum(["builtin", "user", "repo"]), hash: z.string(), shape: z.enum(["manifest", "legacy"]),
  manifest: ManifestRecord, problems: z.array(z.string()), active: z.boolean(),
});
export type RegistryPlugin = z.infer<typeof RegistryPluginRecord>;
export const RegistryRecord = z.object({
  pid: z.number(), build: z.string(), plugins: z.array(RegistryPluginRecord),
  problems: z.array(z.object({ name: z.string(), dir: z.string(), problem: z.string() })), enabled: z.array(z.string()),
});
export type Registry = z.infer<typeof RegistryRecord>;

export const registryPlugin = (plugin: HostPlugin): RegistryPlugin => ({
  name: plugin.name, dir: plugin.dir, source: plugin.source, hash: plugin.hash, shape: plugin.shape, manifest: plugin.manifest, problems: plugin.problems(), active: plugin.active(),
});
