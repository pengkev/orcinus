import type { Result } from "../../config";
import type { Role } from "../types";
import type { Row, Section, StorageScope, Tone } from "../plugins/types";
import type { AgentInfo, ToolResult } from "../tools/registry";

export type { Result, Role, Row, Section, StorageScope, Tone };

export type Disposable = { dispose: () => void };

export type Caller = { agent: string; role: Role; branch: string | null; cwd: string; data: string; signal: AbortSignal };

export type ToolView = { summary: string; failed: boolean; fold: string | null };
export type ToolReply = { ok: boolean; text: string | ToolResult; view: ToolView | null };

export type Span = { text: string; tone: Tone; bold: boolean; link: string | null };
export type Part =
  | { kind: "text"; spans: Span[] }
  | { kind: "fields"; rows: { key: string; value: string; tone: Tone }[] }
  | { kind: "table"; columns: string[]; rows: string[][] }
  | { kind: "status"; label: string; tone: Tone }
  | { kind: "progress"; label: string; done: number; total: number }
  | { kind: "buttons"; buttons: { label: string; command: string; args: string[] }[] };
export type Box = { title: string | null; parts: Part[]; model: string | null };

export type ToolCall = { tool: string; input: Record<string, unknown>; caller: Caller };

export type BeforeAnswer = { action: "allow" } | { action: "block"; reason: string } | { action: "rewrite"; input: Record<string, unknown> } | { action: "ask"; question: string };
export type AfterAnswer = { action: "keep" } | { action: "append"; text: string } | { action: "replace"; ok: boolean; text: string };
export type RetentionItem = { id: string; at: string; path: string | null };
export type LaunchPayload = { conversation: string; agent: string; argv: string[]; cwd: string; env: Record<string, string>; log: string };
export type AttachAnswer = { kind: "shown"; note: string } | { kind: "terminal"; argv: string[] };
type AgentState = "starting" | "running" | "reported" | "exited" | "failed" | "stopped";
type AgentPayload = { agent: string; role: Role; branch: string; state: AgentState };
type TurnPayload = { agent: string; turns: number };

export type CoreEvents = {
  "core/tool.before": { payload: ToolCall; answer: BeforeAnswer };
  "core/tool.after": { payload: ToolCall & { ok: boolean; text: string }; answer: AfterAnswer };
  "core/memory.collect": { payload: { agent: string }; answer: { title: string; text: string } };
  "core/retention.settled": { payload: { tab: string }; answer: { items: RetentionItem[] } };
  "core/retention.purge": { payload: { tab: string; ids: string[] }; answer: null };
  "core/agent.launch": { payload: LaunchPayload; answer: { handle: string; pid: number | null } };
  "core/agent.alive": { payload: { conversation: string }; answer: { agents: string[] | null } };
  "core/agent.stop": { payload: { conversation: string; agent: string }; answer: null };
  "core/agent.attach": { payload: { conversation: string; label: string }; answer: AttachAnswer | { kind: "failed"; error: string } };
  "core/conversation.removing": { payload: { conversation: string }; answer: null };
  "core/host.stopping": { payload: { conversation: string }; answer: null };
  "core/tick": { payload: { at: string }; answer: null };
  "core/agent.started": { payload: AgentPayload; answer: null };
  "core/agent.reported": { payload: AgentPayload; answer: null };
  "core/agent.stopped": { payload: AgentPayload; answer: null };
  "core/turn.started": { payload: TurnPayload; answer: null };
  "core/turn.ended": { payload: TurnPayload & { status: "done" | "cancelled" | "failed"; error: string | null }; answer: null };
  "core/compaction": { payload: { agent: string; before: number; after: number }; answer: null };
  "core/plugin.enabled": { payload: { plugin: string }; answer: null };
  "core/plugin.disabled": { payload: { plugin: string }; answer: null };
};

export type CoreEventName = keyof CoreEvents;

export type Event = { payload: unknown; answer: unknown };

export type Contract = {
  tools: Record<string, unknown>;
  commands: Record<string, null>;
  tabs: Record<string, null>;
  status: Record<string, null>;
  sends: Record<string, Event>;
  hears: Record<string, Event>;
};

export type Ui = {
  confirm: (question: string) => Promise<boolean>;
  pick: (title: string, options: string[]) => Promise<number | null>;
  input: (prompt: string, initial: string) => Promise<string | null>;
};

export type TabProvider = { rows: () => Promise<Row[]>; details: (row: string) => Promise<Section[]> };

export type Host<C extends Contract> = {
  plugin: string;
  conversation: string;
  directory: string;
  data: (scope: StorageScope) => Promise<Result<string>>;
  tool: <N extends keyof C["tools"] & string>(name: N, run: (input: C["tools"][N], caller: Caller) => Promise<ToolReply>) => Disposable;
  on: <N extends keyof C["hears"] & string>(event: N, run: (payload: C["hears"][N]["payload"], from: string) => Promise<C["hears"][N]["answer"]>) => Disposable;
  send: <N extends keyof C["sends"] & string>(event: N, payload: C["sends"][N]["payload"]) => Promise<Result<C["sends"][N]["answer"][]>>;
  box: <N extends keyof C["sends"] & string>(event: N, show: (payload: C["sends"][N]["payload"]) => Box) => Disposable;
  command: <N extends keyof C["commands"] & string>(name: N, run: (args: string[], ui: Ui) => Promise<Result<string>>) => Disposable;
  tab: <N extends keyof C["tabs"] & string>(id: N, provider: TabProvider) => Disposable;
  status: <N extends keyof C["status"] & string>(id: N, count: () => Promise<number | null>) => Disposable;
  every: (ms: number, run: () => Promise<void>) => Disposable;
  notify: (text: string) => Promise<void>;
  tell: (agent: string, text: string) => Promise<void>;
  agents: () => Promise<AgentInfo[]>;
};

export type Activate<C extends Contract> = (host: Host<C>) => Promise<void>;
