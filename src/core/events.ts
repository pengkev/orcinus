import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, parseJson, paths, type Result } from "../config";
import { writeAtomic } from "./conversations";
import { deliverEvent } from "./plugins/context";
import { CORE_EVENTS, isCoreEvent, type CoreEventName, type CorePayload } from "./plugins/core-events";

let sequence = 0;

const Queued = z.object({ name: z.string(), payload: z.unknown() });

export function emitCore<N extends CoreEventName>(conversation: string, name: N, payload: CorePayload<N>): Promise<Result<null>> {
  return queueCore(conversation, name, payload);
}

export async function queueCore(conversation: string, name: CoreEventName, payload: unknown): Promise<Result<null>> {
  const checked = CORE_EVENTS[name].safeParse(payload);
  if (!checked.success) return fail(`core/${name}: ${checked.error.message}`);
  try {
    const dir = paths.events(conversation);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = `${Date.now().toString().padStart(15, "0")}-${process.pid}-${(sequence++).toString().padStart(6, "0")}.json`;
    await writeAtomic(join(dir, file), JSON.stringify({ name, payload: checked.data }));
    return ok(null);
  } catch (error) { return fail(`core/${name}: ${errorMessage(error)}`); }
}

export function announce<N extends CoreEventName>(conversation: string, name: N, payload: CorePayload<N>): void {
  void emitCore(conversation, name, payload).catch(() => undefined);
}

export type Delivered = { event: string; listeners: number };

let draining: Promise<Delivered[]> = Promise.resolve([]);

export function drainEvents(conversation: string): Promise<Delivered[]> {
  const next = draining.catch((): Delivered[] => []).then(() => drainOnce(conversation));
  draining = next;
  return next;
}

async function drainOnce(conversation: string): Promise<Delivered[]> {
  const dir = paths.events(conversation);
  const names = (await readdir(dir).catch((): string[] => [])).filter(name => name.endsWith(".json")).sort();
  const out: Delivered[] = [];
  for (const file of names) {
    const path = join(dir, file);
    const raw = parseJson(await Bun.file(path).text().catch(() => ""));
    await rm(path, { force: true });
    const queued = raw.ok ? Queued.safeParse(raw.data) : null;
    if (queued === null || !queued.success || !isCoreEvent(queued.data.name)) continue;
    const payload = CORE_EVENTS[queued.data.name].safeParse(queued.data.payload);
    if (!payload.success) continue;
    const event = `core/${queued.data.name}`;
    const delivered = await deliverEvent(conversation, event, payload.data, "core");
    out.push({ event, listeners: delivered.ok ? delivered.data : 0 });
  }
  return out;
}
