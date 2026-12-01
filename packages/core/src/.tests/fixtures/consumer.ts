// A compile fixture for consumer-declarations.spec.ts, never run: what a product's state file exports, with every
// kind of handler, events, facts and a nested state.
import { defineFact, defineState, type InstanceOf, ignored, isIn, ok, passedByCaller, rejected, timedOut } from "../..";

export const bulb = defineState<{ watts: number }>().name("bulb").variant("cold", { initial: true }).build();

type LampProps = { level: number; spare: InstanceOf<typeof bulb> | null };

export const lamp = defineState<LampProps>()
  .name("lamp")
  .facts({ burnt: defineFact<{ at: number }>("burnt") })
  .holds({ spare: bulb })
  .variant("off", { initial: true })
  .variant("warming", {
    async: true,
    handlers: {
      heat: {
        on: "transition",
        args: (l) => ({ level: l.level }),
        outcomes: { heated: ok(), cold: rejected<{ why: string }>("no power") },
      },
    },
  })
  .variant("on", {
    handlers: {
      shine: { on: "enter", args: (l) => ({ level: l.level }), outcomes: { lit: ok() } },
      adjust: { on: "update", args: (l, ctx) => ({ level: l.level, key: ctx.key }), outcomes: { adjusted: ok() } },
      cool: { on: "exit", args: (l) => ({ level: l.level }), outcomes: { cooled: ok() } },
      blink: { on: "call", args: passedByCaller<{ times: number }>(), outcomes: { blinked: ok() } },
      settle: { on: "commit", args: (l) => ({ level: l.level }), outcomes: { settled: ok(), skipped: ignored() } },
      hum: {
        on: "background",
        args: (l) => ({ level: l.level }),
        outcomes: { hummed: ok<{ pitch: number }>(), late: timedOut(50) },
      },
    },
  })
  .events({
    moved: (_before, _after, ctx) => (ctx.key === undefined ? undefined : { key: ctx.key }),
    // The payload is the instance as isIn narrowed it.
    lit: (_before, after) => (isIn(after, "on") ? after : undefined),
  })
  .build();

// What a product derives from its states: a handler's ref, an event's ref and an instance.
export const { blink } = lamp.on.handlers;
export const { moved } = lamp.events;
// An instance with more members. Its type is an intersection written out, in which the instance's own type has no
// name left: its members are written one by one.
export const labelled = Object.assign(bulb.cold({ watts: 40 }), { label: "spare" });
