import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseJson, paths } from "../../config";
import { writeAtomic } from "../conversations";
import { z } from "zod";
import { lockHeld, lockOwner, pidAlive, tryStorageLock } from "../lock";
import { OpenSpanRecord } from "../spans";
import type { OpenSpan } from "../types";

export const ANTIGRAVITY_REVISION = 2;
export type DaemonStatus = { pid: number; run: string; build: string; antigravity: boolean; antigravityRevision: number; state: "idle" | "turn" | "stopped"; since: string; turns: number; error: string | null; contextTokens: number | null; phase: OpenSpan | null; plugins: Record<string, string> };
export type Command = { id: string; kind: "cancel" | "compact" | "stop" | "reload"; at: string; run: string | null };
const StatusRecord = z.object({ pid: z.number(), run: z.string(), build: z.string().default("unknown"), antigravity: z.boolean().default(false), antigravityRevision: z.number().int().nonnegative().default(0), state: z.enum(["idle", "turn", "stopped"]), since: z.string(), turns: z.number(),
  error: z.string().nullable(), contextTokens: z.number().nullable(), phase: OpenSpanRecord.nullable().default(null),
  plugins: z.record(z.string(), z.string()).default({}) });
const CommandRecord = z.object({ id: z.string(), kind: z.enum(["cancel", "compact", "stop", "reload"]), at: z.string(), run: z.string().nullable().default(null) });

async function readRecord<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  let text: string;
  try { text = await Bun.file(path).text(); } catch { return null; }
  const json = parseJson(text);
  if (!json.ok) return null;
  const parsed = schema.safeParse(json.data);
  return parsed.success ? parsed.data : null;
}

const dir = (conversation: string): string => paths.daemon(conversation);
export const lockPath = (conversation: string): string => join(dir(conversation), "lock");

export async function writeStatus(conversation: string, status: DaemonStatus): Promise<void> {
  await mkdir(dir(conversation), { recursive: true, mode: 0o700 });
  await writeAtomic(join(dir(conversation), "status.json"), JSON.stringify(status));
}

export async function readStatus(conversation: string): Promise<DaemonStatus | null> {
  const path = join(dir(conversation), "status.json");
  if (!(await Bun.file(path).exists())) return null;
  return readRecord(path, StatusRecord);
}

export async function daemonPid(conversation: string): Promise<number | null> {
  const owner = await lockOwner(lockPath(conversation));
  return owner !== null && pidAlive(owner.pid) ? owner.pid : null;
}

const startPath = (conversation: string): string => join(dir(conversation), "starting");

export async function claimStart(conversation: string): Promise<(() => Promise<void>) | null> {
  await mkdir(dir(conversation), { recursive: true, mode: 0o700 });
  return tryStorageLock(startPath(conversation), conversation);
}

export const startInFlight = (conversation: string): Promise<boolean> => lockHeld(startPath(conversation));

let sequence = 0;
export async function request(conversation: string, kind: Command["kind"], run: string | null = null): Promise<Command> {
  const commands = join(dir(conversation), "commands");
  await mkdir(commands, { recursive: true, mode: 0o700 });
  const command: Command = { id: crypto.randomUUID(), kind, at: new Date().toISOString(), run };
  await writeAtomic(join(commands, `${Date.now().toString().padStart(15, "0")}-${process.pid}-${sequence++}.json`), JSON.stringify(command));
  return command;
}

export async function takeCommands(conversation: string, run: string): Promise<Command[]> {
  const commands = join(dir(conversation), "commands");
  const names = (await readdir(commands).catch((): string[] => [])).filter(name => name.endsWith(".json")).sort();
  const out: Command[] = [];
  for (const name of names) {
    const file = join(commands, name);
    const command = await readRecord(file, CommandRecord);
    if (command !== null && (command.run === null || command.run === run)) out.push(command);
    await rm(file, { force: true });
  }
  return out;
}

const ReloadRecord = z.object({ plugins: z.record(z.string(), z.string()) });
const reloadFile = (conversation: string): string => join(dir(conversation), "reload.json");

export async function markReload(conversation: string, plugins: Record<string, string>): Promise<void> {
  await writeAtomic(reloadFile(conversation), JSON.stringify({ plugins }));
}

export async function takeReload(conversation: string): Promise<Record<string, string> | null> {
  const record = await readRecord(reloadFile(conversation), ReloadRecord);
  await rm(reloadFile(conversation), { force: true });
  return record === null ? null : record.plugins;
}

export function reloadSummary(before: Record<string, string>, after: Record<string, string>): string {
  const changed = Object.keys(after).sort().flatMap(name => {
    const was = before[name];
    if (was === undefined) return [`${name} (new)`];
    return was === after[name] ? [] : [name];
  });
  const gone = Object.keys(before).filter(name => after[name] === undefined).sort().map(name => `${name} (off)`);
  const count = Object.keys(after).length;
  const listed = [...changed, ...gone];
  return `reloaded: ${count} plugin${count === 1 ? "" : "s"} (changed: ${listed.length === 0 ? "none" : listed.join(", ")})`;
}
