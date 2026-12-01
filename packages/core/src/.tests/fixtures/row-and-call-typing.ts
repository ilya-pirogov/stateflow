// A compile fixture for row-and-call.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no
// other line may. The comment above a marked line says why it must fail.
import { defineFlow, defineSignal, defineState, ok, passedByCaller, StateResult } from "../..";

const tick = defineSignal("tick");

type Pick = { kind: "a"; x: number } | { kind: "b"; y: string };

export const bell = defineState<{ id: string }>()
  .name("bell")
  .signals({ tick })
  .variant("live", {
    initial: true,
    handlers: {
      ring: { on: "call", args: passedByCaller<{ id: string; tone?: string }>(), outcomes: { rang: ok() } },
      chime: { on: "call", args: passedByCaller<{ pitch: "low" | "high" }>(), outcomes: { chimed: ok() } },
      pick: { on: "call", args: passedByCaller<Pick>(), outcomes: { picked: ok() } },
      glow: { on: "enter", args: () => ({}), outcomes: { glowing: ok() } },
    },
  })
  .variant("broken", {
    handlers: { mend: { on: "call", args: passedByCaller<{ id: string }>(), outcomes: { mended: ok() } } },
  })
  .build();

const ringArgs: { id: string; tone?: string } = { id: "b1" };

// A row calls its variant's call by name with the declared arguments: all of them, an optional one left out, a value
// of the declared type, a literal-typed argument, and one member of a union of arguments; and by its ref. The last two
// by name are written `as const`: where the variant declares several calls, nothing gives the literal its declared
// type, so TypeScript widens "low" to string.
defineFlow(bell.live, { signals: { tick: (b) => StateResult.call("ring", { id: b.id, tone: "low" }) } });
defineFlow(bell.live, { signals: { tick: (b) => StateResult.call("ring", { id: b.id }) } });
defineFlow(bell.live, { signals: { tick: () => StateResult.call("ring", ringArgs) } });
defineFlow(bell.live, { signals: { tick: () => StateResult.call("chime", { pitch: "low" } as const) } });
defineFlow(bell.live, { signals: { tick: () => StateResult.call("pick", { kind: "a", x: 1 } as const) } });
defineFlow(bell.live, { signals: { tick: (b) => StateResult.call(bell.live.handlers.ring, { id: b.id }) } });
// An argument of the wrong type does not compile,
defineFlow(bell.live, { signals: { tick: () => StateResult.call("ring", { id: 1 }) } }); // EXPECT ERROR
// nor a misspelled required one,
defineFlow(bell.live, { signals: { tick: (b) => StateResult.call("ring", { idd: b.id }) } }); // EXPECT ERROR
// nor one the call does not declare, a misspelled optional one among them,
defineFlow(bell.live, { signals: { tick: (b) => StateResult.call("ring", { id: b.id, volume: 1 }) } }); // EXPECT ERROR
defineFlow(bell.live, { signals: { tick: (b) => StateResult.call("ring", { id: b.id, tne: "low" }) } }); // EXPECT ERROR
// nor a name that is no call of the row's variant: a misspelled one, another variant's call, an enter handler, or the
// ref's id written as a string.
defineFlow(bell.live, { signals: { tick: (b) => StateResult.call("rnig", { id: b.id }) } }); // EXPECT ERROR
defineFlow(bell.live, { signals: { tick: (b) => StateResult.call("mend", { id: b.id }) } }); // EXPECT ERROR
defineFlow(bell.live, { signals: { tick: () => StateResult.call("glow", {}) } }); // EXPECT ERROR
defineFlow(bell.live, { signals: { tick: (b) => StateResult.call("bell.live.ring", { id: b.id }) } }); // EXPECT ERROR
