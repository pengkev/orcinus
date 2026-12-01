import { plain, textLines } from "../api";
import type { ToolCall, ToolOutcome } from "./types";
import { asRecord } from "../config";
import { firstTemplate } from "./host/manifest";
import type { StoredView } from "./host/protocol";

export type ToolView = { tool: string; summary: string; failed: boolean };

type Input = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" ? plain(v) : "");
export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const words = (s: string, n: number) => {
  const all = oneLine(s).split(" ").filter(word => word !== "");
  return all.slice(0, n).join(" ") + (all.length > n ? "…" : "");
};
export const firstLine = (s: string) => (s.split("\n").find((l) => l.trim() !== "") ?? "").trim();
const or = (text: string, fallback: string) => text !== "" ? text : fallback;

const display = (name: string) => name === "web_search" ? "websearch" : name;

const firstString = (input: Input) => oneLine(str(Object.values(input).find((v) => typeof v === "string")));

const ARGS: Record<string, (input: Input) => string> = {
  bash: (i) => oneLine(str(i.command)),
  inbox: (i) => `${oneLine(str(i.to))}: ${words(str(i.text), 8)}`,
  subagent: (i) => i.action === "spawn" ? `${oneLine(str(i.branch))}, ${or(oneLine(str(i.bundle)), "worker")}` : oneLine(`${str(i.action)} ${str(i.agent)}`),
  web_search: (i) => oneLine(str(i.query)),
  memory: (i) => oneLine(`${str(i.action)} ${Array.isArray(i.queries) ? i.queries.map(str).join(" | ") : Array.isArray(i.ids) ? i.ids.map(str).join(", ") : or(str(i.node), str(i.branch))}`),
};

const pluginLabels = new Map<string, (input: Input) => string>();
const pluginSummaries = new Map<string, (outcome: { ok: boolean; text: string }) => { summary: string; failed: boolean }>();
export function registerToolLine(name: string, label: (input: Input) => string, summary: (outcome: { ok: boolean; text: string }) => { summary: string; failed: boolean }): void {
  pluginLabels.set(name, label);
  pluginSummaries.set(name, summary);
}

export type ViewLookup = (id: string) => StoredView | undefined;
let storedViews: ViewLookup = () => undefined;
let labelTemplates = new Map<string, string[]>();
export function setToolViews(lookup: ViewLookup, templates: Map<string, string[]>): void {
  storedViews = lookup;
  labelTemplates = templates;
}
export const storedView = (id: string | null): StoredView | undefined => id === null ? undefined : storedViews(id);

const asInput = (input: unknown): Input => asRecord(input) ?? {};

const templated = (name: string, input: Input): string | null => {
  const templates = labelTemplates.get(name);
  return templates === undefined ? null : firstTemplate(templates, input);
};

export const toolArgs = (name: string, input: unknown, id: string | null = null): string => {
  const stored = storedView(id)?.label ?? templated(name, asInput(input));
  return oneLine(plain(stored ?? (pluginLabels.get(name) ?? ARGS[name] ?? firstString)(asInput(input))));
};

export function toolLabel(name: string, input: unknown, id: string | null = null): string {
  return oneLine(plain(`${display(name)}(${toolArgs(name, input, id)})`));
}

const EXIT = /\n?\[exit (\d+)\]$/;
const TIMEOUT = /\[timed out after ([^\];]+)(?:; saved output is incomplete)?\](?:\n\[exit \d+\])?$/;
const TRUNCATED = /\n\.\.\.\[truncated \d+ bytes\]\.\.\.\n/;
const ERRORISH = /error|fail|fatal|denied|not found/i;
const NO_ERRORS = /\b(?:0|no|zero)\s+(?:errors?|failures?|failed|fail|fatal)\b|\b(?:errors?|failures?|failed|fail):?\s+0\b/i;

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

function lineCount(output: string): number {
  const t = output.replace(/\n$/, "");
  return t !== "" ? t.split("\n").length : 0;
}

function errorLine(output: string): string {
  const lines = textLines(output).replace(TRUNCATED, "\n").split("\n").map((l) => oneLine(l)).filter((l) => l !== "");
  const candidates = lines.filter((l) => !NO_ERRORS.test(l));
  const line = candidates.findLast((l) => ERRORISH.test(l)) ?? candidates[0];
  return line !== undefined && line !== "" ? `: ${line}` : "";
}

function lines(output: string): string {
  const cut = TRUNCATED.exec(output);
  if (cut === null) { const n = lineCount(output); return n > 0 ? plural(n, "line") : "no output"; }
  const n = lineCount(output.slice(0, cut.index)) + lineCount(output.slice(cut.index + cut[0].length));
  return `${n}+ lines (truncated)`;
}

function bashSummary(text: string): { summary: string; failed: boolean } {
  text = text.replace(/\n\[(?:full|partial) output: [^\n]+\]$/, "");
  const timeout = TIMEOUT.exec(text);
  if (timeout !== null) return { summary: `timed out after ${oneLine(timeout[1] ?? "")}`, failed: true };
  const exit = EXIT.exec(text);
  if (exit !== null) return { summary: `exit ${exit[1]}${errorLine(text.slice(0, exit.index))}`, failed: true };
  return { summary: lines(text), failed: false };
}

const SUMMARIES: Record<string, (text: string) => { summary: string; failed: boolean }> = {
  bash: bashSummary,
};

const REFUSING = new Set(["subagent", "inbox", "memory", "behavior"]);
const refused = (name: string, text: string) => REFUSING.has(name) && /^refused\b/.test(text.trim());

export function toolSummary(name: string, outcome: Pick<ToolOutcome, "ok" | "text">, id: string | null = null): { summary: string; failed: boolean } {
  const stored = storedView(id);
  if (stored !== undefined && stored.summary !== null) return { summary: stored.summary, failed: stored.failed || !outcome.ok };
  const own = pluginSummaries.get(name);
  if (own !== undefined) return own(outcome);
  const ok = outcome.ok;
  const text = textLines(outcome.text);
  if (!ok || refused(name, text)) return { summary: or(oneLine(firstLine(text)), "error"), failed: true };
  return SUMMARIES[name]?.(text) ?? { summary: or(oneLine(firstLine(text)), "done"), failed: false };
}

export const INTERRUPTED = "interrupted";

export const interruptedView = (name: string, input: unknown, id: string | null = null): ToolView => ({ tool: toolLabel(name, input, id), summary: INTERRUPTED, failed: true });

export function toolView(name: string, input: unknown, outcome: Pick<ToolOutcome, "ok" | "text">, id: string | null = null): ToolView {
  return { tool: toolLabel(name, input, id), ...toolSummary(name, outcome, id) };
}

export const TOOL_MARK = "⏺";
export const RESULT_MARK = "  ⎿  ";

export function capped(s: string, max = 200): string {
  const text = oneLine(plain(s));
  if (Bun.stringWidth(text) <= max) return text;
  let out = "";
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    if (Bun.stringWidth(out + segment) > max - 1) break;
    out += segment;
  }
  return `${out}…`;
}

export const callText = (call: Pick<ToolCall, "name" | "input" | "id">): string => `${TOOL_MARK} ${capped(toolLabel(call.name, call.input, call.id))}`;
export const resultText = (name: string, outcome: Pick<ToolOutcome, "ok" | "text">): string => `${RESULT_MARK}${capped(toolSummary(name, outcome).summary)}`;
