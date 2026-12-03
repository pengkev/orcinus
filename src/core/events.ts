import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, paths, type Result } from "../config";
import { EVENT_PAYLOAD_BYTES } from "./blocks";
import { hostCall } from "./host/client";
import { cleanParts } from "./host/parts";
import { writeAtomic } from "./conversations";
import { CORE_EVENTS, type CoreEventMap, type CoreEventName } from "./plugins/core-events";
import type { AnyContract } from "./plugins/contracts";
import type { Transcript } from "./transcript";

let sequence = 0;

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

const BoxRecord = z.object({ id: z.string(), plugin: z.string(), kind: z.string(), title: z.string().nullable(), model: z.string().nullable(), data: z.json(), parts: z.array(z.unknown()) });
const Drained = z.object({ delivered: z.array(z.object({ event: z.string(), listeners: z.number(), boxed: z.boolean() })), boxes: z.array(BoxRecord) });

export async function drainEvents(conversation: string, transcript: Transcript | null): Promise<Delivered[]> {
  const drained = await hostCall(conversation, "drain", {}, Drained);
  if (!drained.ok) throw new Error(drained.error);
  for (const box of drained.data.boxes) {
    if (transcript === null) continue;
    await transcript.append({ type: "block", id: box.id, plugin: box.plugin, kind: box.kind, data: box.data, title: box.title, model: box.model, parts: cleanParts(box.parts) });
  }
  return drained.data.delivered.map(d => ({ ...d, boxed: d.boxed && transcript !== null }));
}
