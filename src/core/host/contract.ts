import { asRecord } from "../../config";
import type { Manifest } from "./manifest";

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const key = (name: string): string => IDENT.test(name) ? name : JSON.stringify(name);
const pascal = (name: string): string => name.split(/[^A-Za-z0-9]+/).filter(part => part.length > 0).map(part => part[0]?.toUpperCase() + part.slice(1)).join("");

const listOf = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const stringsOf = (value: unknown): string[] => listOf(value).filter((item): item is string => typeof item === "string");

function primitive(type: string, schema: Record<string, unknown>, depth: number, nullable: boolean): string {
  switch (type) {
    case "string": case "number": case "boolean": case "null": return type;
    case "integer": return "number";
    case "array": return `${wrap(typeOf(schema.items, depth + 1, nullable))}[]`;
    case "object": return objectOf(schema, depth, nullable);
    default: return "unknown";
  }
}

const wrap = (type: string): string => /^[A-Za-z0-9_"]+$/.test(type) ? type : `(${type})`;

function objectOf(schema: Record<string, unknown>, depth: number, nullable: boolean): string {
  const properties = asRecord(schema.properties);
  const extra = schema.additionalProperties;
  if (properties === null || Object.keys(properties).length === 0) {
    const value = asRecord(extra) === null ? "unknown" : typeOf(extra, depth + 1, nullable);
    return `Record<string, ${value}>`;
  }
  const required = new Set(stringsOf(schema.required));
  const pad = "  ".repeat(depth + 1);
  const fields = Object.entries(properties).map(([name, value]) => {
    const type = typeOf(value, depth + 1, false);
    const missing = nullable ? "null" : "undefined";
    return `${pad}${key(name)}: ${required.has(name) ? type : `${type} | ${missing}`};`;
  });
  return `{\n${fields.join("\n")}\n${"  ".repeat(depth)}}`;
}

export function typeOf(raw: unknown, depth = 0, nullable = false): string {
  const schema = asRecord(raw);
  if (schema === null) return "unknown";
  if ("const" in schema) return JSON.stringify(schema.const);
  const choices = listOf(schema.enum);
  if (choices.length > 0) return choices.map(choice => JSON.stringify(choice)).join(" | ");
  const union = [...listOf(schema.anyOf), ...listOf(schema.oneOf)];
  if (union.length > 0) return union.map(part => typeOf(part, depth, nullable)).join(" | ");
  const type = schema.type;
  if (Array.isArray(type)) return stringsOf(type).map(t => primitive(t, schema, depth, nullable)).join(" | ");
  if (typeof type === "string") return primitive(type, schema, depth, nullable);
  if (schema.properties !== undefined) return objectOf(schema, depth, nullable);
  return "unknown";
}

const IMPLIED = (manifest: Manifest): string[] => {
  const c = manifest.contributes;
  return [
    ...c.hooks.map(h => h.event), ...c.hears.filter(name => name.startsWith("core/")),
    ...(c.memory === null ? [] : ["core/memory.collect"]),
    ...(c.retention.length === 0 ? [] : ["core/retention.settled", "core/retention.purge"]),
    ...(c.runner === null ? [] : ["core/agent.launch", "core/agent.alive", "core/agent.stop", "core/agent.attach"]),
    "core/host.stopping", "core/conversation.removing",
  ].filter(name => name !== "core/request.before" && name !== "core/input");
};

export function contractSource(manifest: Manifest, others: Manifest[]): string {
  const c = manifest.contributes;
  const name = pascal(manifest.name);
  const lines: string[] = ["import type { CoreEvents } from \"orca/host\";", ""];
  for (const tool of c.tools) lines.push(`export type ${pascal(tool.name)}Input = ${typeOf(tool.input, 0, true)};`, "");
  const event = (entry: { payload: Record<string, unknown>; answer: Record<string, unknown> | null }): string => `{ payload: ${typeOf(entry.payload, 2)}; answer: ${entry.answer === null ? "null" : typeOf(entry.answer, 2)} }`;
  const sends = Object.entries(c.events).map(([event_, entry]) => `    ${JSON.stringify(event_)}: ${event(entry)};`);
  const peers = c.hears.filter(heard => !heard.startsWith("core/")).map(heard => {
    const owner = others.find(other => heard.startsWith(`${other.name}/`))?.contributes.events[heard];
    return `    ${JSON.stringify(heard)}: ${owner === undefined ? "{ payload: unknown; answer: unknown }" : event(owner)};`;
  });
  const core = [...new Set(IMPLIED(manifest))].sort().map(n => JSON.stringify(n));
  const record = (names: string[], value: string): string => names.length === 0 ? `Record<never, ${value}>` : `{ ${names.map(n => `${key(n)}: ${value}`).join("; ")} }`;
  lines.push(`export type ${name}Contract = {`,
    `  tools: ${c.tools.length === 0 ? "Record<never, never>" : `{ ${c.tools.map(t => `${key(t.name)}: ${pascal(t.name)}Input`).join("; ")} }`};`,
    `  commands: ${record(c.commands.map(x => x.name), "null")};`,
    `  tabs: ${record(c.tabs.map(t => t.id), "null")};`,
    `  status: ${record(c.status.map(s => s.id), "null")};`,
    `  sends: ${sends.length === 0 ? "Record<never, never>" : `{\n${sends.join("\n")}\n  }`};`,
    `  hears: Pick<CoreEvents, ${core.length === 0 ? "never" : core.join(" | ")}>${peers.length === 0 ? "" : ` & {\n${peers.join("\n")}\n  }`};`,
    "};", "");
  return lines.join("\n");
}
