import { z } from "zod";
import type { EventMap } from "orca/events";
import { fail, ok, type Result } from "../../config";
import type { LinkContext, Tone } from "./types";

export type BlockSpan = { text: string; tone: Tone; bold: boolean; link: string | null };
export type BlockLine = BlockSpan[];

export const span = (text: string, tone: Tone = "normal"): BlockSpan => ({ text, tone, bold: false, link: null });

export type EventDisplay<T> = {
  title: (payload: T) => string | null;
  model: (payload: T) => string | null;
  render: (payload: T, width: number) => BlockLine[];
};

export type EventContract<N extends string, T> = { name: N; about: string; check: (payload: unknown) => Result<T>; display: EventDisplay<unknown> | null };
export type AnyContract = EventContract<string, unknown>;

export type PayloadOf<C> = C extends { check: (payload: unknown) => Result<infer T> } ? T : never;
export type EventMapOf<C extends readonly AnyContract[]> = { [K in C[number] as K["name"]]: PayloadOf<K> };

export type EventName = keyof EventMap & string;
export type Emit = <N extends EventName>(event: N, payload: EventMap[N]) => Promise<Result<null>>;

export const EVENT_NAME = /^[a-z][a-z0-9-]{0,39}\/[a-z][a-z0-9.-]{0,39}$/;

const issues = (error: z.ZodError): string => error.issues.map(i => `${i.path.join(".")} ${i.message}`.trim()).join("; ");

export function defineEvent<const N extends string, T>(name: N, about: string, payload: z.ZodType<T>, display: EventDisplay<T> | null): EventContract<N, T> {
  const check = (raw: unknown): Result<T> => {
    const parsed = payload.safeParse(raw);
    return parsed.success ? ok(parsed.data) : fail(`${name} payload: ${issues(parsed.error)}`);
  };
  const shown = (pick: (value: T) => string | null) => (raw: unknown): string | null => {
    const parsed = payload.safeParse(raw);
    return parsed.success ? pick(parsed.data) : null;
  };
  return {
    name, about, check,
    display: display === null ? null : {
      title: shown(display.title),
      model: shown(display.model),
      render: (raw, width) => display.render(payload.parse(raw), width),
    },
  };
}

export function defineEvents<const C extends readonly AnyContract[]>(...contracts: C): C {
  return contracts;
}

const delivered = <T>(payload: unknown): T => z.custom<T>(() => true).parse(payload);

export type Listener = { event: string; run: (payload: unknown, ctx: LinkContext) => Promise<void> };

export function on<N extends EventName>(event: N, run: (payload: EventMap[N], ctx: LinkContext) => Promise<void>): Listener {
  return { event, run: (payload, ctx) => run(delivered<EventMap[N]>(payload), ctx) };
}
