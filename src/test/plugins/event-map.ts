import type { CORE_EVENTS } from "../../core/plugins/core-events";
import type { EventMapOf } from "../../core/plugins/contracts";
import type exampleEvents from "./example/events";

export type EventMap = EventMapOf<typeof CORE_EVENTS> & EventMapOf<typeof exampleEvents>;
