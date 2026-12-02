// A compile fixture for row-and-call.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no
// other line may. The comment above a marked line says why it must fail.
import { DisposableBox, defineFlow, defineSignal, defineState, ok, passedByCaller, StateResult } from "../..";

const tick = defineSignal("tick");

type Pick = { kind: "a"; x: number } | { kind: "b"; y: string };

class Reverb {}

/** What mix takes, each argument a shape of its own: an array, a nested object, a function, a class, anything. */
type Mix = {
  levels?: number[];
  band?: { pitch: "low" | "high" };
  done?: (level: number) => void;
  effect?: new () => Reverb;
  note?: unknown;
};

/** What sing takes: an interface, passed whole. */
interface Tune {
  pitch: "low" | "high";
  bars: number;
}

/** An instance of a class with private members. */
type Speaker = DisposableBox<Disposable>;

/** What hush and toot take (the one call of their variant), and blast with levels. */
type Hush = { speaker: Speaker; pitch: "low" | "high" };

// The calls of bell's variants, which each defineFlow of a variant below declares: live several, muted one, broken one.
export const bell = defineState<{ id: string }>()
  .name("bell")
  .signals({ tick })
  .variant("live", { initial: true })
  .variant("muted")
  .variant("broken")
  .build();
const live = {
  ring: { on: "call", args: passedByCaller<{ id: string; tone?: string }>(), outcomes: { rang: ok() } },
  chime: { on: "call", args: passedByCaller<{ pitch: "low" | "high" }>(), outcomes: { chimed: ok() } },
  pick: { on: "call", args: passedByCaller<Pick>(), outcomes: { picked: ok() } },
  mix: { on: "call", args: passedByCaller<Mix>(), outcomes: { mixed: ok() } },
  play: { on: "call", args: passedByCaller<{ speaker: Speaker }>(), outcomes: { played: ok() } },
  sing: { on: "call", args: passedByCaller<Tune>(), outcomes: { sung: ok() } },
  glow: { on: "enter", args: () => ({}), outcomes: { glowing: ok() } },
} as const;
const muted = { hush: { on: "call", args: passedByCaller<Hush>(), outcomes: { hushed: ok() } } } as const;
const broken = { mend: { on: "call", args: passedByCaller<{ id: string }>(), outcomes: { mended: ok() } } } as const;
defineFlow(bell.broken, { handlers: broken });

// A state whose flows write their calls in place: loud several, soft one.
const horn = defineState<{ id: string }>()
  .name("horn")
  .signals({ tick })
  .variant("loud", { initial: true })
  .variant("soft")
  .build();

const ringArgs: { id: string; tone?: string } = { id: "b1" };
const levels: number[] = [1, 2];
const speaker: Speaker = DisposableBox.of({ [Symbol.dispose]: () => {} });
const tune: Tune = { pitch: "low", bars: 4 };

// A row calls its variant's call by name with the declared arguments as written, with no `as const`: all of them, an
// optional one left out, a value of the declared type, a literal of a declared union, one member of a union of
// arguments, an array literal, an array built with a spread, a nested literal, a function written in place, a class,
// any value (null among them) for an argument declared unknown, an instance of a class, and a value typed by an
// interface passed whole.
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: (b) => StateResult.call("ring", { id: b.id, tone: "low" }) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: (b) => StateResult.call("ring", { id: b.id }) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("ring", ringArgs) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("chime", { pitch: "low" }) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("pick", { kind: "a", x: 1 }) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("mix", { levels: [1, 2] }) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("mix", { levels: [...levels, 3] }) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("mix", { band: { pitch: "high" } }) },
});
defineFlow(bell.live, {
  handlers: live,
  // The row names its state: a row with no parameter leaves `level` untyped (TS7006) where the flow declares the call.
  signals: { tick: (_b) => StateResult.call("mix", { done: (level) => void level }) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("mix", { effect: Reverb }) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("mix", { note: null }) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("play", { speaker }) },
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("sing", tune) },
});
// The same where the flow declares one call,
defineFlow(bell.muted, {
  handlers: muted,
  signals: { tick: () => StateResult.call("hush", { speaker, pitch: "low" }) },
});
// and where the flow declares its calls in place, several and one.
defineFlow(horn.loud, {
  signals: { tick: () => StateResult.call("blast", { speaker, pitch: "high", levels: [1, ...levels] }) },
  handlers: {
    blast: { on: "call", args: passedByCaller<Hush & { levels: number[] }>(), outcomes: { blasted: ok() } },
    ring: { on: "call", args: passedByCaller<{ id: string }>(), outcomes: { rang: ok() } },
  },
});
defineFlow(horn.soft, {
  signals: { tick: () => StateResult.call("toot", { speaker, pitch: "low" }) },
  handlers: { toot: { on: "call", args: passedByCaller<Hush>(), outcomes: { tooted: ok() } } },
});

// An argument of the wrong type does not compile, a number in place of a class among them,
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("ring", { id: 1 }) }, // EXPECT ERROR
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("mix", { effect: 42 }) }, // EXPECT ERROR
});
// nor a literal the call does not declare, at any depth,
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("chime", { pitch: "mid" }) }, // EXPECT ERROR
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("mix", { band: { pitch: "mid" } }) }, // EXPECT ERROR
});
defineFlow(bell.muted, {
  handlers: muted,
  signals: { tick: () => StateResult.call("hush", { speaker, pitch: "mid" }) }, // EXPECT ERROR
});
defineFlow(horn.soft, {
  signals: { tick: () => StateResult.call("toot", { speaker, pitch: "mid" }) }, // EXPECT ERROR
  handlers: { toot: { on: "call", args: passedByCaller<Hush>(), outcomes: { tooted: ok() } } },
});
// nor a wrong element in an array,
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("mix", { levels: [1, "2"] }) }, // EXPECT ERROR
});
// nor a misspelled required one,
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: (b) => StateResult.call("ring", { idd: b.id }) }, // EXPECT ERROR
});
// nor one the call does not declare, a misspelled optional one among them,
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: (b) => StateResult.call("ring", { id: b.id, volume: 1 }) }, // EXPECT ERROR
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: (b) => StateResult.call("ring", { id: b.id, tne: "low" }) }, // EXPECT ERROR
});
defineFlow(horn.soft, {
  signals: { tick: () => StateResult.call("toot", { speaker, pitch: "low", loud: true }) }, // EXPECT ERROR
  handlers: { toot: { on: "call", args: passedByCaller<Hush>(), outcomes: { tooted: ok() } } },
});
// nor a name that is no call of the row's variant: a misspelled one, another variant's call, an enter handler, or the
// ref's id written as a string.
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: (b) => StateResult.call("rnig", { id: b.id }) }, // EXPECT ERROR
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: (b) => StateResult.call("mend", { id: b.id }) }, // EXPECT ERROR
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: () => StateResult.call("glow", {}) }, // EXPECT ERROR
});
defineFlow(bell.live, {
  handlers: live,
  signals: { tick: (b) => StateResult.call("bell.live.ring", { id: b.id }) }, // EXPECT ERROR
});
