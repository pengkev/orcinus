import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, parseJson, paths, type Result } from "../config";
import { blockFields, EVENT_PAYLOAD_BYTES } from "./blocks";
import { writeAtomic } from "./conversations";
import { deliverEvent, resolveContract } from "./plugins/context";
import { CORE_EVENTS, type CoreEventMap, type CoreEventName } from "./plugins/core-events";
import type { AnyContract } from "./plugins/contracts";
import type { Transcript } from "./transcript";

let sequence = 0;

const Queued = z.object({ id: z.string(), name: z.string(), from: z.string(), payload: z.json() });

export async function queueEvent(conversation: string, from: string, contract: AnyContract, payload: unknown): Promise<Result<null>> {
  const checked = contract.check(payload);
  if (!checked.ok) return checked;
  const json = z.json().safeParse(checked.data);
  if (!json.success) return fail(`${contract.name} payload is not JSON`);
  const bytes = Buffer.byteLength(JSON.stringify(json.data));
  if (bytes > EVENT_PAYLOAD_BYTES) return fail(`${contract.name} payload is ${bytes} bytes; at most ${EVENT_PAYLOAD_BYTES}`);
  try {
    const dir = paths.events(conversation);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = `${Date.now().toString().padStart(15, "0")}-${process.pid.toString().padStart(8, "0")}-${(sequence++).toString().padStart(6, "0")}.json`;
    await writeAtomic(join(dir, file), JSON.stringify({ id: crypto.randomUUID(), name: contract.name, from, payload: json.data }));
    return ok(null);
  } catch (error) { return fail(`${contract.name}: ${errorMessage(error)}`); }
}

const coreContract = (name: string): AnyContract | null => CORE_EVENTS.find(c => c.name === name) ?? null;

export async function emitCore<N extends CoreEventName>(conversation: string, name: N, payload: CoreEventMap[N]): Promise<Result<null>> {
  const contract = coreContract(name);
  return contract === null ? fail(`no core event ${name}`) : queueEvent(conversation, "core", contract, payload);
}

export function announce<N extends CoreEventName>(conversation: string, name: N, payload: CoreEventMap[N]): void {
  void emitCore(conversation, name, payload).catch(() => undefined);
}

export type Delivered = { event: string; listeners: number; boxed: boolean };

let draining: Promise<Delivered[]> = Promise.resolve([]);

export function drainEvents(conversation: string, transcript: Transcript | null): Promise<Delivered[]> {
  const next = draining.catch((): Delivered[] => []).then(() => drainOnce(conversation, transcript));
  draining = next;
  return next;
}

async function drainOnce(conversation: string, transcript: Transcript | null): Promise<Delivered[]> {
  const dir = paths.events(conversation);
  const names = (await readdir(dir).catch((): string[] => [])).filter(name => name.endsWith(".json")).sort();
  const out: Delivered[] = [];
  for (const file of names) {
    const path = join(dir, file);
    const raw = parseJson(await Bun.file(path).text().catch(() => ""));
    await rm(path, { force: true });
    const queued = raw.ok ? Queued.safeParse(raw.data) : null;
    if (queued === null || !queued.success) continue;
    const { id, name, from, payload } = queued.data;
    const found = await resolveContract(conversation, name);
    if (found === null || found.owner !== from) continue;
    const checked = found.contract.check(payload);
    if (!checked.ok) continue;
    const delivered = await deliverEvent(conversation, name, checked.data, from);
    const display = found.contract.display;
    if (display !== null && transcript !== null) await transcript.append({ type: "block", id, plugin: found.owner, kind: name, data: payload, ...blockFields(display, checked.data) });
    out.push({ event: name, listeners: delivered.ok ? delivered.data : 0, boxed: display !== null && transcript !== null });
  }
  return out;
}
