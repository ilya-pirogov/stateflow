/**
 * The door draw-states.spec.ts draws. Its rows live outside the spec because drawStates' checker reads them from a
 * program, which leaves spec files out.
 *
 * Opening is a declared transition: shut takes open to the temporary opening, and the swing ends it in open, or in
 * jammed when it fails. Jammed listens in the background until it hears the door give, or gives up after 500 ms.
 *
 * `shopDoor` is another product's state of the same name, in the same program: its shut takes open by staying.
 */
import {
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  type InstanceOf,
  isIn,
  ok,
  rejected,
  StateResult,
  timedOut,
} from "@state-flow/core";

export const latch = defineState<{ turns: number }>().name("latch").variant("free", { initial: true }).build();

export const doorSignals = { open: defineSignal("open"), close: defineSignal("close"), kick: defineSignal("kick") };

export const door = defineState<{ bolt: InstanceOf<typeof latch>; kicks: number }>()
  .name("door")
  .signals(doorSignals)
  .facts({ knocked: defineFact("knocked") })
  .holds({ bolt: latch })
  .variant("shut", { initial: true })
  .variant("opening", { transitional: true })
  .variant("open", {
    async: true,
    handlers: { swing: { on: "transition", args: () => ({}), outcomes: { swung: ok(), stuck: rejected() } } },
  })
  .variant("jammed", {
    handlers: { listen: { on: "background", args: () => ({}), outcomes: { heard: ok(), late: timedOut(500) } } },
  })
  .events({ opened: (before, after) => (isIn(after, "open") && !isIn(before, "open") ? {} : undefined) })
  .build();

defineFlow(door.shut, {
  signals: { open: (d) => StateResult.transition(door.open(d), door.opening(d), door.jammed(d)) },
  facts: { knocked: (d) => ({ ...d }) },
});

defineFlow(door.open, { signals: { close: (d) => door.shut(d) } });

defineFlow(door.jammed, {
  signals: { kick: (d) => (d.kicks > 2 ? door.shut(d) : { ...d, kicks: d.kicks + 1 }) },
  outcomes: { heard: (d) => door.shut(d), late: (d) => ({ ...d }) },
});

const shopDoor = defineState<{ opened: number }>()
  .name("door")
  .signals({ open: doorSignals.open })
  .variant("shut", { initial: true })
  .build();

defineFlow(shopDoor.shut, { signals: { open: (d) => ({ ...d, opened: d.opened + 1 }) } });
